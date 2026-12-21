// Trading rules, ported from the Trading Bot bookmark v1.15. Pure functions: no network, no clock of their own.
import { CFG } from '../config.js';

const T = CFG.trader;

export const r2 = (x) => Math.round(100 * x) / 100;
export const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// Bet Activity and the O/U report word some statistics differently, so word order is ignored.
export const marketKey = (league, player, stat) => `${slug(league)}|${slug(player)}|${slug(stat).split('-').sort().join('-')}`;
export const newEv = () => ({ wU: {}, wO: {}, sU: 0, sO: 0, amtU: 0, amtO: 0, n: 0 });
export const clearEv = (e) => Object.assign(e, newEv());
const count = (o) => Object.keys(o).length;
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

export function leagueKey(ba) {
  const n = String(ba || '');
  for (const k in T.leagues) if (T.leagues[k].ba === n) return k;
  return n.toLowerCase();
}

export function leagueN(name) {
  if (!T.leagues[name]) T.leagues[name] = { n: T.defaultN, ba: String(name).toUpperCase(), auto: true };
  return T.leagues[name].n;
}

export const label = (x) => `${x.league.name.toUpperCase()} ${x.game.shortTitle} ${x.title} ${x.statistic.title} ${x.line}`;

// Effective single (SS) projection: the manual value when set, else the calculated one.
export function singleProjection(x) {
  const p = x.projection;
  if (!p) return null;
  if (p.manualSS != null) return +p.manualSS;
  return p.calculated != null ? +p.calculated : null;
}
// A single projection of 0 shuts the market off: the bot must not adjust it, only tell a trader.
export const shutOffByProjection = (x) => singleProjection(x) === 0;

// A book's usable comp: enabled, both sides priced, on a half line. The last one listed is used.
function lastComp(arr) {
  if (!Array.isArray(arr)) return null;
  const ok = arr.filter((c) => c && c.isEnabled && c.line != null && c.under && c.over && Math.abs(2 * +c.line) % 2 === 1);
  return ok.length ? ok[ok.length - 1] : null;
}

export function comps(x) {
  const by = {};
  let n = 0;
  for (const book in x.comps || {}) {
    const c = lastComp(x.comps[book]);
    if (!c) continue;
    const k = String(+c.line);
    if (!by[k]) by[k] = { line: +c.line, U: [], O: [] };
    by[k].U.push(+c.under);
    by[k].O.push(+c.over);
    n++;
  }
  if (!n) return { none: true };
  const d = (g) => (g ? { line: g.line, U: mean(g.U), O: mean(g.O), bestU: Math.max(...g.U), bestO: Math.max(...g.O), n: g.U.length } : null);
  const groups = Object.values(by).sort((a, b) => b.U.length - a.U.length);
  const mine = by[String(+x.line)];
  const tie = groups.length > 1 && groups[1].U.length === groups[0].U.length;
  return { at: d(mine), main: d(tie ? mine : groups[0]), lines: groups.map((g) => `${g.line} (${g.U.length})`).join(', ') };
}

// The line most books are on when it is not ours and at least 2 comps sit there on the bet side.
export function splitLine(x, side) {
  const by = {};
  for (const book in x.comps || {}) {
    const c = lastComp(x.comps[book]);
    if (!c) continue;
    const k = String(+c.line);
    (by[k] || (by[k] = { line: +c.line, p: [] })).p.push(side === 'U' ? +c.under : +c.over);
  }
  const mine = by[String(+x.line)];
  const nMine = mine ? mine.p.length : 0;
  let best = null;
  for (const g of Object.values(by)) {
    const onSide = side === 'U' ? g.line < +x.line : g.line > +x.line;
    if (!onSide || g.p.length < 2 || g.p.length < nMine) continue;
    if (!best || g.p.length > best.p.length || (g.p.length === best.p.length && Math.abs(g.line - x.line) < Math.abs(best.line - x.line))) best = g;
  }
  return best ? { line: best.line, n: best.p.length, nMine, px: r2(mean(best.p)) } : null;
}

// Largest number of bets inside any window of `ms`, among bets after `after`.
export function rushWindow(times, after, ms) {
  const t = times.filter((x) => x > after).sort((a, b) => a - b);
  let n = 0;
  let last = 0;
  for (let i = 0; i < t.length; i++) {
    let j = i;
    while (j < t.length && t[j] - t[i] <= ms) j++;
    if (j - i > n) {
      n = j - i;
      last = t[j - 1];
    }
  }
  return { n, last };
}

function decideRaw(x, st, ev, now) {
  const need = leagueN(x.league.name);
  const cur = { pU: +x.prices.under, pO: +x.prices.over, line: +x.line };
  if (!st.seen) Object.assign(st, { seen: true, steps: 0, side: null, last: cur, traderAt: 0, ours: null, sharpSteps: 0 });
  const changed = Math.abs(cur.pU - st.last.pU) > 0.004 || Math.abs(cur.pO - st.last.pO) > 0.004 || cur.line !== st.last.line;
  const isOurs = st.ours && Math.abs(cur.pU - st.ours.pU) < 0.006 && Math.abs(cur.pO - st.ours.pO) < 0.006;
  // A change we did not make, with Auto Trade off, is a trader: stand down and restart the count.
  if (changed && !x.autoLine && !isOurs) {
    st.traderAt = now;
    clearEv(ev);
    st.ours = null;
  }
  if (cur.line !== st.last.line) {
    st.steps = 0;
    st.side = null;
    clearEv(ev);
  }
  st.last = cur;
  if (now - st.traderAt < T.traderCooldownMs) return null;

  const cp = comps(x);
  const at = cp.at || null;
  const wU = count(ev.wU);
  const wO = count(ev.wO);
  const net = wU - wO;
  const sharpNeed = st.sharpSteps > 0 ? 2 : 1;
  let side = null;
  let why = '';
  let bySharp = false;

  if (ev.sU > 0 && ev.sO > 0) {
    clearEv(ev);
    return { type: 'note', side: 'U', why: 'sharp bets on both sides; left alone (mixed)' };
  }
  if (ev.sU >= sharpNeed) {
    side = 'U'; bySharp = true; why = `${ev.sU} sharp bet${ev.sU > 1 ? 's' : ''} on the under`;
  } else if (ev.sO >= sharpNeed) {
    side = 'O'; bySharp = true; why = `${ev.sO} sharp bet${ev.sO > 1 ? 's' : ''} on the over`;
  } else if (net >= need && !ev.sO) {
    side = 'U'; why = `${wU} winning users on the under${wO ? `, ${wO} on the over` : ''}`;
  } else if (-net >= need && !ev.sU) {
    side = 'O'; why = `${wO} winning users on the over${wU ? `, ${wU} on the under` : ''}`;
  }
  if (bySharp && ((side === 'U' && -net >= need) || (side === 'O' && net >= need))) {
    clearEv(ev);
    return { type: 'note', side, why: `${why} but winning users on the other side; left alone (mixed)` };
  }
  // Nothing new, but comps have passed a price we cut: follow them down, never up.
  if (!side && st.ours && st.side && at) {
    const comp = st.side === 'U' ? at.U : at.O;
    const ours = st.side === 'U' ? cur.pU : cur.pO;
    return comp < ours - 0.02 && comp >= T.floor ? { type: 'follow', side: st.side, from: ours, to: r2(comp), why: 'comps moved past our price' } : null;
  }
  if (!side) return null;
  why += ` ($${Math.round(side === 'U' ? ev.amtU : ev.amtO)} staked)`;

  // Comps first: if our line is off the comps' main line.
  if (cp.main && cp.main.line !== cur.line) {
    if ((side === 'O' && cur.line < cp.main.line) || (side === 'U' && cur.line > cp.main.line)) {
      const px = r2(side === 'U' ? cp.main.U : cp.main.O);
      if (px < T.floor) {
        clearEv(ev);
        return { type: 'flag', side, why: `${why}; comps are at line ${cp.main.line} with this side below ${T.floor}: needs a trader` };
      }
      return { type: 'match', side, fromLine: cur.line, line: cp.main.line, to: px, why: `${why}; our line ${cur.line} is ${cur.line < cp.main.line ? 'below' : 'above'} the comps: ${cp.lines}` };
    }
    if (!at) {
      clearEv(ev);
      return { type: 'flag', side, why: `${why}; comps are at ${cp.lines} with none at our line ${cur.line}: needs a trader` };
    }
  }
  if (!cp.none && !at) {
    clearEv(ev);
    return { type: 'flag', side, why: `${why}; comps are split (${cp.lines}) with none at our line ${cur.line}: needs a trader` };
  }
  if (st.side && st.side !== side && st.steps > 0) {
    clearEv(ev);
    return { type: 'note', side, why: `${why}; market already stepped on the other side, so left alone (mixed)` };
  }
  if (st.steps >= 3) {
    clearEv(ev);
    return { type: 'flag', side, why: `${why}; already 3 steps, line step due: needs a trader` };
  }

  const ours = side === 'U' ? cur.pU : cur.pO;
  let to = at ? (side === 'U' ? at.U : at.O) - T.steps[st.steps] : ours - T.fallbackStep[st.steps];
  to = Math.min(to, ours); // never lengthen the bet side
  to = r2(Math.max(to, Math.min(T.floor, ours)));
  if (at) {
    // No arbitrage: the other side (set by the tool to keep the margin) against the best comp on the bet side.
    const best = side === 'U' ? at.bestU : at.bestO;
    for (let i = 0; i < 30; i++) {
      if (T.book - 1 / to + 1 / best >= 1.005 || to >= ours) break;
      to = r2(to + 0.01);
    }
  }
  if (ours - to < 0.015) {
    st.steps += 1;
    st.side = side;
    if (bySharp) st.sharpSteps++;
    clearEv(ev);
    return { type: 'note', side, why: `${why}; price is already at or below the rule (${ours})` };
  }
  return { type: 'step', side, from: ours, to, step: st.steps + 1, comp: at ? r2(side === 'U' ? at.U : at.O) : null, why, bySharp };
}

/**
 * Decide what to do on one market.
 * x: O/U report row. st: per-market state. ev: sharp / winning-user tally. rush: {U:[ms], O:[ms]} bet times.
 * Returns { action, evals } where evals are "no move" explanations for the log.
 */
export function decide(x, st, ev, rush, now) {
  const evals = [];
  const inCooldown = () => st.traderAt && now - st.traderAt < T.traderCooldownMs;
  let usedRush = null;

  if (rush) {
    const R = T.rush;
    const after = st.rushUsedAt || 0;
    const u = rushWindow(rush.U, after, R.ms);
    const o = rushWindow(rush.O, after, R.ms);
    let side = null;
    let g = null;
    if (u.n >= R.n && o.n < R.n) { side = 'U'; g = u; } else if (o.n >= R.n && u.n < R.n) { side = 'O'; g = o; }
    if (side && now - g.last < R.freshMs && !inCooldown()) {
      const need = st.sharpSteps > 0 ? 2 : 1;
      if (ev['s' + side] < need) {
        ev['s' + side] = need; // a rush counts like a sharp bet
        ev.n = Math.max(ev.n, 1);
      }
      usedRush = { side, n: g.n, last: g.last };
    } else {
      const m = Math.max(u.n, o.n);
      const sig = `r${u.n}/${o.n}/${inCooldown() ? 1 : 0}`;
      if (m >= 3 && st.rushSig !== sig && now - Math.max(u.last, o.last) < R.freshMs) {
        st.rushSig = sig;
        evals.push(`${u.n} under and ${o.n} over bets inside 30 seconds. ${inCooldown() ? 'A trader changed this market; left alone for now.' : u.n >= R.n && o.n >= R.n ? 'Rush on both sides: no move.' : `Rush needs ${R.n} on one side: no move.`}`);
      }
    }
  }

  const tally = { wU: count(ev.wU), wO: count(ev.wO), sU: ev.sU, sO: ev.sO, n: ev.n, aU: Math.round(ev.amtU), aO: Math.round(ev.amtO) };
  let action = decideRaw(x, st, ev, now);

  if (!action && tally.n > 0) {
    const cd = inCooldown();
    const sig = [tally.wU, tally.wO, tally.sU, tally.sO, cd ? 1 : 0].join('/');
    if (st.evalSig !== sig) {
      st.evalSig = sig;
      evals.push(
        `no move. ${tally.wU} winning users on the under ($${tally.aU}), ${tally.wO} on the over ($${tally.aO})` +
          (tally.sU || tally.sO ? `, sharp bets ${tally.sU} under / ${tally.sO} over` : '') +
          '. ' +
          (cd
            ? `A trader changed this market, so the count is cleared and it is left alone for ${Math.round((st.traderAt + T.traderCooldownMs - now) / 1000)}s more.`
            : `Needs ${leagueN(x.league.name)} net winning users on one side, or a sharp bet.`),
      );
    }
  }

  if (usedRush) {
    st.rushUsedAt = usedRush.last;
    if (action && action.why) action.why = action.why.replace(/^\d+ sharp bets? on the (under|over)/, (_, s) => `${usedRush.n} bets inside 30 seconds on the ${s} (rush)`);
  }

  // Split comps: a step becomes a line move when 2+ comps sit at a line on the bet side.
  if (action && action.type === 'step') {
    const sp = splitLine(x, action.side);
    if (sp && sp.px >= T.floor) {
      action = { type: 'match', side: action.side, fromLine: +x.line, line: sp.line, to: sp.px, why: `${action.why}; ${sp.n} comps are at ${sp.line} against ${sp.nMine} at our line ${x.line}, and the bets are on that side` };
    }
  }
  return { action, evals };
}

// Record that a step was taken (or would have been), so the next trigger is the next step.
export function applied(st, ev, a) {
  if (a.type === 'step') {
    st.steps = a.step;
    st.side = a.side;
    if (a.bySharp) st.sharpSteps++;
    clearEv(ev);
  }
}

// ---- Comps-moved alerts: Auto Trade is off and the comps' line has moved away from ours since we set it ----
export function compsLine(x) {
  const n = {};
  const books = [];
  let total = 0;
  for (const book in x.comps || {}) {
    const c = lastComp(x.comps[book]);
    if (!c) continue;
    const l = +c.line;
    n[l] = (n[l] || 0) + 1;
    total++;
    books.push(`${book.charAt(0).toUpperCase()}${book.slice(1).replace(/_au$/, '')} ${l}`);
  }
  if (!total) return null;
  const max = Math.max(...Object.values(n));
  const top = Object.keys(n).map(Number).filter((l) => n[l] === max);
  if (top.includes(+x.line)) return { line: +x.line, n: max, total, books };
  top.sort((a, b) => Math.abs(a - x.line) - Math.abs(b - x.line));
  if (max < 2 && max !== total) return null; // one book out of several does not count
  return { line: top[0], n: max, total, books };
}

// Which side the market's betting has been on, from the O/U row's own totals:
// sharp plus winning users first, then stake when one side has at least double the other.
export function activitySide(x) {
  const w = x.winningUsers || {};
  const sh = x.sharpUsers || {};
  const wg = x.wager || {};
  const U = (+w.under || 0) + (+sh.under || 0);
  const O = (+w.over || 0) + (+sh.over || 0);
  const wu = +wg.under || 0;
  const wo = +wg.over || 0;
  const side = U > O ? 'U' : O > U ? 'O' : wu > 0 && wu >= 2 * wo ? 'U' : wo > 0 && wo >= 2 * wu ? 'O' : null;
  return { side, users: side === 'U' ? U : O, stake: Math.round(side === 'U' ? wu : wo) };
}

/**
 * Are we off the comps' line on purpose? Yes when the betting has been on one side, our line has been
 * moved against that side (down for unders, up for overs), and we are still within the comps:
 * at least one enabled comp sits at our line or beyond it in that direction.
 * Returns the reason in words, or null.
 */
export function positionedOnPurpose(x, compLine) {
  const a = activitySide(x);
  if (!a.side) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const book in x.comps || {}) {
    const c = lastComp(x.comps[book]);
    if (!c) continue;
    min = Math.min(min, +c.line);
    max = Math.max(max, +c.line);
  }
  const ours = +x.line;
  if (a.side === 'U' && compLine > ours && min <= ours) return `the betting is on the under (${a.users} sharp or winning users, $${a.stake} staked) and a comp is at our line or lower, so we are below the comps on purpose`;
  if (a.side === 'O' && compLine < ours && max >= ours) return `the betting is on the over (${a.users} sharp or winning users, $${a.stake} staked) and a comp is at our line or higher, so we are above the comps on purpose`;
  return null;
}

/** cd: baseline store keyed by market _id. Returns {alert}, {clear:true}, {clear:true, held} or {}. */
export function compsMoved(x, cd, now) {
  const tracked = x.active && x.playerActive && x.autoLine === false;
  const a = cd[x._id];
  if (!tracked) {
    if (a) delete cd[x._id];
    return { clear: true };
  }
  const c = compsLine(x);
  const cl = c ? c.line : null;
  if (!a || a.line !== +x.line) {
    cd[x._id] = { line: +x.line, base: cl, at: now };
    return { clear: true };
  }
  if (cl == null) return {};
  if (cl === +x.line) {
    a.base = cl;
    a.alerted = null;
    return { clear: true };
  }
  if (cl === a.base) {
    a.alerted = null;
    return { clear: true };
  }
  // Below the comps after under money, or above after over money, and still inside the comps: not a problem.
  const why = positionedOnPurpose(x, cl);
  if (why) {
    a.alerted = null;
    const fresh = a.held !== cl;
    a.held = cl;
    return { clear: true, held: fresh ? `comps are at ${cl}, ours ${+x.line}. Left alone: ${why}.` : null };
  }
  a.held = null;
  const up = cl > +x.line;
  const text =
    `Comps are now at ${cl} (${c.n} of ${c.total} books): ${c.books.join(', ')}.` +
    (a.base != null ? ` They were at ${a.base} when our line was set.` : '') +
    ' Auto Trade is off, so our line has not followed.';
  const fresh = a.alerted !== cl;
  a.alerted = cl;
  return { alert: { fresh, up, compLine: cl, text } };
}

// ---- SS exposure: what we would pay on pending single SS bets per player and statistic ----
export function ssLimit(league, stat) {
  const l = T.ss.limits[league];
  if (!l) return T.ss.def;
  return /touchdown/i.test(stat) && l.touchdowns ? l.touchdowns : l.def;
}

export function ssExposure(docs, win) {
  const by = {};
  for (const b of docs) {
    if (b.isAcca || b.type !== 'SS' || b.result !== 'Pending') continue;
    const key = `ss|${b.league}|${b.game}|${b.keyPlayer}|${b.keyStatistic}`;
    const usd = (b.exchanged && b.exchanged.USD) || {};
    const g = by[key] || (by[key] = { key, lg: b.league, g: b.gameTitle, p: b.keyPlayer, s: b.keyStatistic, n: 0, stake: 0, pay: 0, win: 0, users: {}, lv: {} });
    const pay = +usd.exposure || (+usd.amount || 0) * ((+b.odds || 1) - 1);
    g.n++;
    g.stake += +usd.amount || 0;
    g.pay += pay;
    g.users[b.userId] = 1;
    if (b.sharpUser || b.sharpBet || (win && win[b.userId])) g.win += pay;
    const lv = g.lv[b.statisticValue] || (g.lv[b.statisticValue] = { n: 0, pay: 0 });
    lv.n++;
    lv.pay += pay;
  }
  return by;
}
