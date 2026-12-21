// DST backend client. Signs in with the agent's own account and signs in again when the token runs out.
import { CFG } from './config.js';

let token = null;
let exp = 0; // ms
let loggingIn = null;
// Whether the trading tool can be used right now, for the Slack front door to report honestly.
export const state = { ok: false, why: 'not signed in yet' };

function tokenExp(t) {
  try {
    const p = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
    return p.exp ? p.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export async function login() {
  if (loggingIn) return loggingIn;
  loggingIn = (async () => {
    const email = CFG.backend.email.trim();
    const password = CFG.backend.password.trim();
    const tried = [];
    // 1. The trading tool shell, where trader accounts sign in.
    try {
      const r = await fetch(CFG.backend.shellLogin, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
      const j = await r.json().catch(() => null);
      if (j && typeof j.token === 'string' && j.token) {
        token = j.token;
        exp = tokenExp(token) || Date.now() + 47 * 3600_000;
        return token;
      }
      tried.push(`trading tool: ${(j && (j.message || j.error)) || `HTTP ${r.status}`}`);
    } catch (e) {
      tried.push(`trading tool: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
    }
    // 2. The v2 app's own sign-in, for accounts that live there.
    try {
      const r = await fetch(CFG.backend.graphql, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'mutation login($email: String!, $password: String!) { login(email: $email, password: $password) }', variables: { email, password } }),
      });
      const j = await r.json().catch(() => null);
      const t = j && j.data && j.data.login;
      if (t && typeof t === 'string') {
        token = t;
        exp = tokenExp(t) || Date.now() + 47 * 3600_000;
        return t;
      }
      tried.push(`v2: ${(j && j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${r.status}`}`);
    } catch (e) {
      tried.push(`v2: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
    }
    // Describe what was sent without showing it, to spot an empty or mangled .env value.
    const raw = CFG.backend.password;
    const shape = `email ${email.length} characters${email.includes('@') ? '' : ', no @'}${/\s/.test(email) ? ', contains a space' : ''}; password ${password.length} characters${/^['"\u2018\u2019\u201c\u201d]|['"\u2018\u2019\u201c\u201d]$/.test(raw) ? ', starts or ends with a quote mark' : ''}${/\s/.test(password) ? ', contains a space' : ''}`;
    throw new Error(`Backend sign-in failed (${tried.join('; ')}). Sent: ${shape}.`);
  })();
  try {
    const t = await loggingIn;
    state.ok = true;
    state.why = '';
    return t;
  } catch (e) {
    state.ok = false;
    state.why = e.message;
    throw e;
  } finally {
    loggingIn = null;
  }
}

async function ensure() {
  if (!token || Date.now() > exp - CFG.backend.reloginBeforeMs) await login();
  return token;
}

const unauth = (status, j) =>
  status === 401 ||
  (j && Array.isArray(j.errors) && j.errors.some((e) => e && e.extensions && e.extensions.code === 'UNAUTHENTICATED'));

async function post(url, body, retried = false) {
  const t = await ensure();
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` },
    body: JSON.stringify(body),
  });
  let j = null;
  try {
    j = await r.json();
  } catch {
    /* not JSON */
  }
  if (unauth(r.status, j) && !retried) {
    token = null;
    return post(url, body, true);
  }
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url === CFG.backend.graphql ? 'graphql' : 'bet activity'}`);
  return j;
}

export const gql = (query, variables) => post(CFG.backend.graphql, variables ? { query, variables } : { query });
export const betActivity = (body) => post(CFG.backend.betActivity, body);

// ---- O/U Trading Report ----
const SEL = '{ _id stackId autoLine line prices { over under } }';

export function ouListQuery() {
  const comps = CFG.trader.comps.map((c) => `${c} { line over under isEnabled }`).join(' ');
  return `query q($page: Int!, $limit: Int!, $filter: ouActivityInput, $sort: listOUActivitySortInput) { queryOUActivities(page: $page, limit: $limit, filter: $filter, sort: $sort) { pagination { total } data { _id stackId title type autoLine active playerActive line prices { over under } league { name } game { shortTitle date status } statistic { title } projection { calculated manualSS } winningUsers { under over } sharpUsers { under over } wager { under over } comps { ${comps} } } } }`;
}

export async function fetchOUList() {
  const query = ouListQuery();
  let rows = [];
  for (let page = 1; page <= 8; page++) {
    const j = await gql(query, { page, limit: 500, sort: { wagerTotal: 'desc' } });
    if (!j || !j.data) throw new Error('market list failed: ' + JSON.stringify((j && j.errors) || j).slice(0, 200));
    const d = j.data.queryOUActivities.data;
    rows = rows.concat(d);
    if (d.length < 500) break;
  }
  return rows;
}

export async function fetchWinningUsers() {
  const j = await gql('{ queryUsersReport(filter:{range:"thirtyDays", winning:true}, limit:10000, page:1){ data { user { id isWinning } } } }');
  if (!j || !j.data) throw new Error('winning users query failed: ' + JSON.stringify((j && j.errors) || j).slice(0, 200));
  const win = {};
  let n = 0;
  for (const r of j.data.queryUsersReport.data) {
    if (r.user && r.user.isWinning) {
      win[r.user.id] = 1;
      n++;
    }
  }
  if (!n) throw new Error('winning users list came back empty');
  return win;
}

export const setAutoLine = (stackId, autoLine) =>
  gql(`mutation a($stackId: String!, $autoLine: Boolean!) { setAutoLine(stackId: $stackId, autoLine: $autoLine) ${SEL} }`, { stackId, autoLine });

export const setLine = (id, value) =>
  gql(`mutation l($id: String!, $value: Float, $type: String!) { setProjections(id: $id, value: $value, type: $type) ${SEL} }`, { id, value, type: 'over-under' });

export const setSingleProjection = (id, value) =>
  gql('mutation s($id: String!, $value: Float, $type: String!) { setProjections(id: $id, value: $value, type: $type) { _id line projection { manualSS } } }', { id, value, type: 'single' });

export const setPrice = (id, side, value) =>
  gql(`mutation p($id: String!, $value: Float, $type: String!) { setPrices(id: $id, value: $value, type: $type) ${SEL} }`, { id, value, type: side === 'U' ? 'first' : 'second' });
