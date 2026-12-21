// Trading Bot loop. One copy, always on. Modes: watch (log only), ask (propose in Slack, apply on approval), trade (act).
import { CFG } from '../config.js';
import * as be from '../backend.js';
import * as slack from '../slack.js';
import * as store from '../store.js';
import * as approvals from '../approvals.js';
import { decide, applied, clearEv, newEv, marketKey, leagueKey, leagueN, label, compsMoved, ssExposure, ssLimit, shutOffByProjection } from './rules.js';

const T = CFG.trader;
const NAMES = { nhl: 'NHL', nba: 'NBA', nfl: 'NFL', ncaafb: 'NCAAF', ncaamb: 'NCAAB', ebl: 'EURO', wnba: 'WNBA', mlb: 'MLB', nbl: 'NBL', cba: 'CBA', acb: 'ACB' };
const nm = (l) => NAMES[l] || String(l).toUpperCase();
const usd = (x) => '$' + Math.round(x).toLocaleString('en-US');

export const bot = {
  running: false,
  mode: 'watch',
  off: {}, // sports that are watch-only even in trade mode
  only: null, // when set, every league not in this list is watch-only
  until: 0, // an assignment's end time (ms); after it the bot drops back to watch
  state: {}, // per market _id
  ev: {}, // sharp / winning tallies per market key
  rush: {}, // bet times per market key
  seen: new Map(), // bet ids already counted
  win: null,
  winAt: 0,
  startedAt: 0,
  lastBetPoll: 0,
  lastOU: 0,
  moves: [], // times of live moves, for the hourly cap
  errors: 0,
  busy: false,
  counts: { bets: 0, flagged: 0, watching: 0, per: {} },
  cd: {}, // comps-moved baselines
  compAlerts: {},
  ss: { at: 0, state: {}, bets: 0, top: [] },
  log: [], // recent entries, newest last
  today: { moved: 0, would: 0, flags: 0, asked: 0 },
  timer: null,
};

function persist() {
  store.set('trader', { mode: bot.mode, off: bot.off, cd: bot.cd, only: bot.only, until: bot.until });
}

function entry(kind, text, post) {
  const e = { t: new Date().toISOString(), mode: bot.mode, kind, text };
  bot.log.push(e);
  if (bot.log.length > 500) bot.log.shift();
  console.log(`[${kind}] ${text}`);
  if (post) slack.toChannel(post === true ? text : post);
  return e;
}

const ICON = { MOVED: ':red_circle: *MOVED*', would: ':eyes: Would move', held: ':pause_button: Held', flag: ':warning: *Needs a trader*', comp: ':left_right_arrow: *Trader should review line*', ss: ':moneybag: *Trader should review SS Exposure*', error: ':x: Error', stopped: ':octagonal_sign: *Stopped*' };

function describe(x, a) {
  const side = a.side === 'U' ? 'under' : 'over';
  return a.type === 'match'
    ? `${label(x)}: line ${a.fromLine} -> ${a.line} with the ${side} at ${a.to} (comp price). ${a.why}`
    : `${label(x)}: ${side} ${a.from} -> ${a.to}${a.comp ? ` (comp ${a.comp})` : ''}${a.step ? `, step ${a.step}` : ''}. ${a.why}`;
}

// A market is tradable only before its game starts.
export function pregame(x, now) {
  const g = x.game || {};
  if (g.status && String(g.status).toLowerCase() !== 'pregame') return false;
  if (g.date && new Date(g.date).getTime() <= now) return false;
  return true;
}

async function applyLive(x, st, ev, a) {
  const name = label(x);
  if (x.autoLine) {
    const r = await be.setAutoLine(x.stackId, false);
    if (!r.data) throw new Error('Auto Trade off failed');
  }
  if (a.type === 'match') {
    const p = x.projection;
    const single = p ? (p.manualSS != null ? +p.manualSS : +p.calculated) : null;
    if (single != null && +a.line > single) {
      // A line cannot sit above the single projection, so raise that first.
      const r = await be.setSingleProjection(x._id, +a.line);
      const got = r.data && r.data.setProjections;
      if (!got || !got.projection || +got.projection.manualSS < +a.line) {
        setMode('watch', 'the bot');
        throw new Error(`SINGLE PROJECTION RAISE FAILED on ${name}, switched to watch: ${JSON.stringify(r.errors || got || r).slice(0, 200)}`);
      }
      entry('note', `${name}: single projection raised ${single} -> ${a.line} so the line can move up.`);
    }
    const r = await be.setLine(x._id, a.line);
    const got = r.data && r.data.setProjections;
    if (!got || +got.line !== +a.line) {
      setMode('watch', 'the bot');
      throw new Error(`LINE MOVE FAILED on ${name}, switched to watch: ${JSON.stringify(r.errors || got || r).slice(0, 200)}`);
    }
  }
  const r = await be.setPrice(x._id, a.side, a.to);
  const got = r.data && r.data.setPrices;
  if (!got) throw new Error('set price failed: ' + JSON.stringify(r.errors || r).slice(0, 200));
  bot.moves.push(Date.now());
  st.ours = { pU: +got.prices.under, pO: +got.prices.over };
  st.last.pU = st.ours.pU;
  st.last.pO = st.ours.pO;
  if (a.type === 'match') {
    st.last.line = +a.line;
    st.steps = 0;
    st.side = null;
    clearEv(ev);
  }
  applied(st, ev, a);
  bot.today.moved++;
  const text = `${describe(x, a)} Now ${got.prices.under} / ${got.prices.over}.`;
  entry('MOVED', text, `${ICON.MOVED} ${text}`);
  return text;
}

async function act(x, st, ev, a) {
  if (a.type === 'note') return void entry('note', `${label(x)}: ${a.why}`);
  if (a.type === 'flag') {
    bot.today.flags++;
    return void entry('flag', `${label(x)}: ${a.why}`, `${ICON.flag} ${label(x)}: ${a.why}`);
  }
  const text = describe(x, a);
  const hourAgo = Date.now() - 3600_000;
  bot.moves = bot.moves.filter((t) => t > hourAgo);
  const sportOff = sportIsOff(x.league.name);

  if (bot.mode === 'trade' && !sportOff) {
    if (bot.moves.length >= T.maxMovesPerHour) return void entry('held', `Hourly cap reached, not moved. ${text}`, `${ICON.held}: hourly cap reached, not moved. ${text}`);
    await applyLive(x, st, ev, a);
    return;
  }

  // Watch, Ask, or a watch-only sport: record the step so the next trigger is the next step.
  if (a.type === 'follow') {
    // Propose a follow once per target price, not on every check.
    if (st.followSig === a.to) return;
    st.followSig = a.to;
  }
  applied(st, ev, a);
  if (a.type === 'match') clearEv(ev);
  bot.today.would++;
  if (bot.mode === 'ask' && !sportOff) {
    bot.today.asked++;
    entry('ask', text);
    await approvals.request({
      kind: 'trader-move',
      title: `Trading Bot: ${label(x)}`,
      detail: `${text}\n_Valid for ${Math.round(T.askTtlMs / 60000)} minutes. It is applied only if the market has not changed._`,
      payload: { id: x._id, action: a, seen: { pU: +x.prices.under, pO: +x.prices.over, line: +x.line } },
      ttlMs: T.askTtlMs,
      approveLabel: 'Apply move',
    });
    return;
  }
  entry('would', (sportOff && bot.mode !== 'watch' ? 'Watch-only sport. ' : '') + text, CFG.postWould ? `${ICON.would}: ${text}` : false);
}

// Ask mode: apply an approved move, but only if the market still looks as it did when proposed.
approvals.on('trader-move', async (p) => {
  const rows = await be.fetchOUList();
  const x = rows.find((r) => r._id === p.id);
  if (!x) return 'The market is no longer in the O/U report. Nothing was changed.';
  if (!x.active || !x.playerActive || !pregame(x, Date.now())) return 'The market is off or its game has started. Nothing was changed.';
  if (shutOffByProjection(x)) return 'The single projection is now 0, so the market has shut off. Nothing was changed.';
  const same = Math.abs(+x.prices.under - p.seen.pU) < 0.006 && Math.abs(+x.prices.over - p.seen.pO) < 0.006 && +x.line === p.seen.line;
  if (!same) return `The market has changed since this was proposed (now ${x.line}, ${x.prices.under} / ${x.prices.over}). Nothing was changed.`;
  const st = bot.state[x._id] || (bot.state[x._id] = {});
  if (!st.seen) Object.assign(st, { seen: true, steps: 0, side: null, last: { ...p.seen }, traderAt: 0, ours: null, sharpSteps: 0 });
  const ev = bot.ev[marketKey(x.league.name, x.title, x.statistic.title)] || newEv();
  return applyLive(x, st, ev, { ...p.action, bySharp: false, step: undefined, type: p.action.type === 'match' ? 'match' : 'follow' });
});

async function pollBets(now) {
  if (now - bot.lastBetPoll < T.betEveryMs) return;
  const from = new Date(Math.max(bot.startedAt, (bot.lastBetPoll || bot.startedAt) - T.betOverlapMs)).toISOString();
  const j = await be.betActivity({ created: { $gte: from, $lte: new Date(now + 60_000).toISOString() }, localCurrency: false, page: 1, limit: 2000, historic: false, type: 'O/U' });
  if (!j || !Array.isArray(j.documents)) throw new Error('bet activity gave no list');
  for (const b of j.documents) {
    if (bot.seen.has(b._id)) continue;
    bot.seen.set(b._id, now);
    if (b.isAcca || (b.type !== 'Over' && b.type !== 'Under')) continue;
    const at = new Date(b.created).getTime();
    if (at < bot.startedAt) continue;
    const lg = leagueKey(b.league);
    const key = marketKey(lg, b.keyPlayer, b.keyStatistic);
    const side = b.type === 'Under' ? 'U' : 'O';
    (bot.rush[key] || (bot.rush[key] = { U: [], O: [] }))[side].push(at);
    bot.counts.bets++;
    const sharp = !!(b.sharpUser || b.sharpBet);
    const winner = !!bot.win[b.userId];
    if (!sharp && !winner) continue;
    bot.counts.flagged++;
    const ev = bot.ev[key] || (bot.ev[key] = newEv());
    if (sharp) ev['s' + side]++;
    else ev['w' + side][b.userId] = 1; // a sharp user who is also a winning user counts as sharp only
    ev['amt' + side] += (b.exchanged && b.exchanged.USD && b.exchanged.USD.amount) || b.amount || 0;
    ev.n++;
  }
  bot.lastBetPoll = now;
  // Keep memory flat: forget old bet ids and old rush times.
  if (bot.seen.size > 30000) for (const [id, t] of bot.seen) if (now - t > 2 * T.betOverlapMs) bot.seen.delete(id);
  for (const k of Object.keys(bot.rush)) {
    const r = bot.rush[k];
    r.U = r.U.filter((t) => now - t < 600_000);
    r.O = r.O.filter((t) => now - t < 600_000);
    if (!r.U.length && !r.O.length) delete bot.rush[k];
  }
}

async function pollSS(now) {
  if (now - bot.ss.at < T.ss.everyMs) return;
  bot.ss.at = now;
  try {
    let docs = [];
    for (let page = 1; page <= 5; page++) {
      const j = await be.betActivity({ created: { $gte: new Date(now - 86400_000 * T.ss.days).toISOString(), $lte: new Date(now + 60_000).toISOString() }, localCurrency: false, page, limit: 2000, historic: false, type: 'SS', result: 'Pending' });
      if (!j || !Array.isArray(j.documents)) throw new Error('bet activity gave no SS list');
      docs = docs.concat(j.documents);
      if (j.documents.length < 2000) break;
    }
    const by = ssExposure(docs, bot.win);
    bot.ss.bets = docs.length;
    const top = [];
    for (const key of Object.keys(bot.ss.state)) if (!by[key]) delete bot.ss.state[key]; // settled
    for (const g of Object.values(by)) {
      const lim = ssLimit(g.lg, g.s);
      if (g.pay < lim) continue;
      const levels = Object.keys(g.lv).sort((a, b) => a - b).map((l) => `${l}+ ${usd(g.lv[l].pay)}`).join(', ');
      const text = `${g.lg} ${g.g} ${g.p} ${g.s}: ${usd(g.pay)} (alert level ${usd(lim)}). ${levels}. ${g.n} bets from ${Object.keys(g.users).length} users, ${usd(g.stake)} staked.${g.win >= 1 ? ` ${usd(g.win)} of it from winning or sharp users.` : ''}`;
      top.push({ pay: g.pay, text });
      const prev = bot.ss.state[g.key];
      if (!prev || g.pay >= prev.at * (1 + T.ss.regrow)) {
        bot.ss.state[g.key] = { at: g.pay };
        entry('ss', text, `${ICON.ss} ${text}`);
      }
    }
    bot.ss.top = top.sort((a, b) => b.pay - a.pay).slice(0, 10);
    bot.ss.warned = false;
  } catch (e) {
    if (!bot.ss.warned) {
      bot.ss.warned = true;
      entry('warn', `SS exposure check failed, will keep trying. ${e.message}`);
    }
  }
}

export async function tick() {
  if (!bot.running || bot.busy) return;
  bot.busy = true;
  const now = Date.now();
  expire(now);
  try {
    if (!bot.win || now - bot.winAt > T.winnersRefreshMs) {
      try {
        bot.win = await be.fetchWinningUsers();
        bot.winAt = now;
      } catch (e) {
        if (!bot.win) throw e;
        bot.winAt = now;
        entry('warn', `Winning users refresh failed, keeping the earlier list. ${e.message}`);
      }
    }
    const rows = await be.fetchOUList();
    bot.lastOU = now;
    await pollBets(now);
    await pollSS(now);

    let watching = 0;
    const per = {};
    const alive = {};
    for (const x of rows) {
      if (x.type !== 'o/u' || !x.prices || !x.league) continue;
      leagueN(x.league.name);
      // Comps-moved alerts: every sport, every mode. Alerts only.
      const cm = compsMoved(x, bot.cd, now);
      if (cm.held) entry('eval', `${label(x)} [${x.prices.under} / ${x.prices.over}]: ${cm.held}`);
      if (cm.alert && pregame(x, now)) {
        alive[x._id] = 1;
        if (cm.alert.fresh) {
          const text = `${label(x)}: comps have moved ${cm.alert.up ? 'above' : 'below'} us. ${cm.alert.text}`;
          entry('comp', text, `${ICON.comp} ${text}`);
        }
      }
      // Single projection set to 0: the market has shut off. Never adjust it; tell a trader once.
      if (shutOffByProjection(x)) {
        const z = bot.state[x._id] || (bot.state[x._id] = {});
        if (!z.zeroAlerted && pregame(x, now)) {
          z.zeroAlerted = true;
          bot.today.flags++;
          const text = `${label(x)}: single projection is 0, so the market has shut off. The bot will not adjust it. A trader needs to set the projection.`;
          entry('flag', text, `${ICON.flag} ${text}`);
        }
        continue;
      }
      if (bot.state[x._id] && bot.state[x._id].zeroAlerted) bot.state[x._id].zeroAlerted = false;
      if (!x.active || !x.playerActive || !pregame(x, now)) continue;
      watching++;
      per[x.league.name] = (per[x.league.name] || 0) + 1;
      const key = marketKey(x.league.name, x.title, x.statistic.title);
      const st = bot.state[x._id] || (bot.state[x._id] = {});
      const ev = bot.ev[key] || (bot.ev[key] = newEv());
      const { action, evals } = decide(x, st, ev, bot.rush[key], now);
      for (const t of evals) entry('eval', `${label(x)} [${x.prices.under} / ${x.prices.over}]: ${t}`);
      if (action) await act(x, st, ev, action);
    }
    bot.counts.watching = watching;
    bot.counts.per = per;
    bot.errors = 0;
    // Forget state for markets that have left the report.
    if (Object.keys(bot.state).length > rows.length + 500) {
      const ids = new Set(rows.map((r) => r._id));
      for (const id of Object.keys(bot.state)) if (!ids.has(id)) delete bot.state[id];
      for (const id of Object.keys(bot.cd)) if (!ids.has(id) && now - bot.cd[id].at > 36 * 3600_000) delete bot.cd[id];
    }
    persist();
  } catch (e) {
    bot.errors++;
    entry('error', e.message, `${ICON.error}: ${e.message}`);
    if (bot.errors >= T.maxErrors) stop(`Stopped after ${bot.errors} errors in a row. Use \`/tradingbot watch\` to start it again.`);
  } finally {
    bot.busy = false;
  }
}

export function start() {
  if (bot.running) return;
  const saved = store.get('trader', null);
  if (saved) {
    bot.mode = saved.mode || 'watch';
    bot.off = saved.off || {};
    bot.only = saved.only || null;
    bot.until = saved.until || 0;
    bot.cd = saved.cd || {};
  } else {
    bot.mode = CFG.startMode;
  }
  if (CFG.local) bot.mode = 'watch'; // no Slack buttons or kill switch on a local run
  bot.running = true;
  bot.errors = 0;
  bot.startedAt = Date.now();
  bot.lastBetPoll = 0;
  entry('started', `Trading Bot started in ${bot.mode} mode. Only bets placed from now count.`, `:white_check_mark: Trading Bot started in *${bot.mode}* mode${CFG.local ? ' on a local computer (Slack commands and buttons are off)' : ''}.`);
  clearInterval(bot.timer);
  bot.timer = setInterval(tick, T.listEveryMs);
  tick();
}

export function stop(why) {
  bot.running = false;
  clearInterval(bot.timer);
  entry('stopped', why || 'Stopped.', `${ICON.stopped} ${why || 'Trading Bot stopped.'}`);
}

export function setMode(mode, who) {
  if (bot.mode === mode) return;
  bot.mode = mode;
  persist();
  const what = { watch: 'watching: it logs what it would do and changes nothing', ask: 'asking: each move goes to Slack for approval before it is made', trade: 'TRADING: it changes prices and lines itself' }[mode];
  entry('mode', `Mode set to ${mode} by ${who}.`, `:level_slider: Trading Bot is now *${what}* (set by ${who}).`);
}

export function setSport(league, on, who) {
  if (on) delete bot.off[league];
  else bot.off[league] = 1;
  persist();
  entry('mode', `${nm(league)} ${on ? 'traded' : 'watch only'} (set by ${who}).`, `:level_slider: ${nm(league)} is now *${on ? 'traded when the bot is on Trade or Ask' : 'watch only'}* (set by ${who}).`);
}

export const sportIsOff = (league) => !!bot.off[league] || (Array.isArray(bot.only) && !bot.only.includes(league));

/** An assignment has run out: back to watch, all sports ticked again. */
export function expire(now = Date.now()) {
  if (!bot.until || now < bot.until) return false;
  bot.until = 0;
  bot.only = null;
  bot.off = {};
  if (bot.mode !== 'watch') {
    bot.mode = 'watch';
    entry('mode', 'Assignment finished: back to watch.', ':checkered_flag: Trading Bot assignment finished. It is back to *watching* and changes nothing.');
  }
  persist();
  return true;
}

/**
 * Give the bot a job: which leagues, which mode, for how long.
 * `only` and `exclude` are league codes as in the O/U report (nba, nfl, nhl, ebl ...). Use one or neither.
 */
export function assign({ mode, only, exclude, hours, who }) {
  bot.only = only && only.length ? [...only] : null;
  bot.off = {};
  for (const l of exclude || []) bot.off[l] = 1;
  bot.until = hours > 0 ? Date.now() + hours * 3600_000 : 0;
  const prev = bot.mode;
  bot.mode = mode;
  persist();
  const scope = bot.only ? `only ${bot.only.map(nm).join(', ')}` : Object.keys(bot.off).length ? `every league except ${Object.keys(bot.off).map(nm).join(', ')}` : 'every league';
  const text = `Assignment from ${who}: ${mode} on ${scope}${hours > 0 ? ` for ${hours} hours` : ''}${prev !== mode ? ` (was ${prev})` : ''}.`;
  entry('mode', text, `:clipboard: ${text}`);
  if (!bot.running) start();
  return text;
}

export function status() {
  const hourAgo = Date.now() - 3600_000;
  const moves = bot.moves.filter((t) => t > hourAgo).length;
  const sports = Object.keys(bot.counts.per).map((l) => `${nm(l)} ${bot.counts.per[l]}${sportIsOff(l) ? ' (watch only)' : ''}`).join(', ') || 'none';
  return [
    `*Trading Bot:* ${bot.running ? bot.mode : 'stopped'}`,
    `Markets watched: ${bot.counts.watching} (${sports})`,
    `Bets seen since start: ${bot.counts.bets} (${bot.counts.flagged} sharp or winning)`,
    `Moves this hour: ${moves} of ${T.maxMovesPerHour}`,
    `Today: ${bot.today.moved} moved, ${bot.today.would} would-be moves, ${bot.today.flags} flags`,
    `Last market read: ${bot.lastOU ? Math.round((Date.now() - bot.lastOU) / 1000) + 's ago' : 'never'}`,
    bot.only ? `Leagues: only ${bot.only.map(nm).join(', ')}` : Object.keys(bot.off).length ? `Watch only: ${Object.keys(bot.off).map(nm).join(', ')}` : 'Leagues: all',
    bot.until ? `Assignment ends in ${Math.max(0, Math.round((bot.until - Date.now()) / 60_000))} minutes, then back to watch` : 'No timed assignment',
  ].join('\n');
}

export function resetDay() {
  const t = bot.today;
  bot.today = { moved: 0, would: 0, flags: 0, asked: 0 };
  return t;
}
