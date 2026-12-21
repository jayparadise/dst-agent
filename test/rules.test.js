import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
process.env.SLACK_SIGNING_SECRET = 'testsecret';
const { decide, newEv, compsMoved, positionedOnPurpose, activitySide, ssLimit, ssExposure, rushWindow, comps, shutOffByProjection, leagueN } = await import('../src/trader/rules.js');
const { summarise, etMidnight } = await import('../src/daily/brief.js');
const { pregame } = await import('../src/trader/bot.js');
const slack = await import('../src/slack.js');

const NOW = Date.UTC(2026, 11, 21, 18, 0, 0);
const c = (line, under, over, isEnabled = true) => [{ line, under, over, isEnabled }];
const mkt = (o = {}) => ({
  _id: 'm1', stackId: 's1', title: 'test player', type: 'o/u', autoLine: true, active: true, playerActive: true,
  line: 2.5, prices: { under: 1.88, over: 1.88 }, league: { name: 'nhl' }, game: { shortTitle: 'AAA @ BBB', date: new Date(NOW + 3600e3).toISOString(), status: 'pregame' },
  statistic: { title: 'shots-on-goal' }, projection: { calculated: 2.4, manualSS: null }, comps: {}, ...o,
});
const winners = (ev, side, n, amt = 50) => { for (let i = 0; i < n; i++) { ev['w' + side]['u' + i] = 1; ev['amt' + side] += amt; ev.n++; } return ev; };

test('3 winning users on the under at an NHL market: price step 7 cents under the comp', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86), draftkings: c(2.5, 1.9, 1.86) } });
  const { action } = decide(x, {}, winners(newEv(), 'U', 3), null, NOW);
  assert.equal(action.type, 'step');
  assert.equal(action.side, 'U');
  assert.equal(action.to, 1.83);
  assert.equal(action.step, 1);
});

test('2 winning users is not enough on NHL, and it says why', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86) } });
  const { action, evals } = decide(x, {}, winners(newEv(), 'U', 2), null, NOW);
  assert.equal(action, null);
  assert.match(evals[0], /Needs 3 net winning users/);
});

test('NBA and college football need 4 net winning users, NFL 5, others 3', () => {
  const x = mkt({ league: { name: 'nba' }, comps: { fanduel: c(2.5, 1.9, 1.86) } });
  assert.equal(decide(x, {}, winners(newEv(), 'O', 3), null, NOW).action, null);
  assert.equal(decide(x, {}, winners(newEv(), 'O', 4), null, NOW).action.type, 'step');
  assert.deepEqual(['nhl', 'ebl', 'ncaamb', 'wnba', 'mlb', 'nba', 'ncaafb', 'nfl', 'epl', 'acb', 'nbl', 'cba'].map(leagueN), [3, 3, 3, 3, 3, 4, 4, 5, 3, 3, 3, 3]);
});

test('second and third steps are 10 and 18 cents under the comp', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 2.1, 1.7), draftkings: c(2.5, 2.1, 1.7) }, prices: { under: 2.1, over: 1.7 } });
  const st = {};
  decide(x, st, newEv(), null, NOW);
  st.steps = 1; st.side = 'U';
  assert.equal(decide(x, st, winners(newEv(), 'U', 3), null, NOW).action.to, 2.0);
  st.steps = 2;
  assert.equal(decide(x, st, winners(newEv(), 'U', 3), null, NOW).action.to, 1.92);
});

test('a single projection of 0 marks the market as shut off', () => {
  assert.equal(shutOffByProjection(mkt({ projection: { calculated: 2.4, manualSS: 0 } })), true);
  assert.equal(shutOffByProjection(mkt({ projection: { calculated: 0, manualSS: null } })), true);
  assert.equal(shutOffByProjection(mkt({ projection: { calculated: 0, manualSS: 2.5 } })), false);
  assert.equal(shutOffByProjection(mkt({ projection: { calculated: 2.4, manualSS: null } })), false);
  assert.equal(shutOffByProjection(mkt({ projection: null })), false);
});

test('Woll: we are below the comps and winners bet the over, so match the comps line (disabled comp ignored)', () => {
  const x = mkt({ line: 22.5, prices: { under: 1.95, over: 1.77 }, statistic: { title: 'saves' }, comps: { pinnacle: c(23.5, 1.85, 1.9), fanatics: c(23.5, 1.83, 1.92), fanduel: c(22.5, 1.9, 1.8, false) } });
  const { action } = decide(x, {}, winners(newEv(), 'O', 3), null, NOW);
  assert.equal(action.type, 'match');
  assert.equal(action.line, 23.5);
  assert.equal(action.to, 1.91);
});

test('Beringer: split comps two and two, bets on the under, so a line move to the lower line at its comp price', () => {
  const x = mkt({ league: { name: 'nba' }, line: 5.5, prices: { under: 1.75, over: 2.0 }, statistic: { title: 'points' }, comps: { betmgm: c(5.5, 1.8, 1.95), fanduel: c(5.5, 1.78, 1.97), draftkings: c(4.5, 1.95, 1.8), fanatics: c(4.5, 1.99, 1.78) } });
  const { action } = decide(x, {}, winners(newEv(), 'U', 5), null, NOW);
  assert.equal(action.type, 'match');
  assert.equal(action.line, 4.5);
  assert.equal(action.to, 1.97);
});

test('a rush of 5 under bets inside 30 seconds counts as a step', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86) } });
  const rush = { U: [NOW - 20e3, NOW - 18e3, NOW - 15e3, NOW - 12e3, NOW - 5e3], O: [] };
  const { action } = decide(x, {}, newEv(), rush, NOW);
  assert.equal(action.type, 'step');
  assert.match(action.why, /5 bets inside 30 seconds on the under \(rush\)/);
});

test('4 bets is not a rush, and a rush on both sides is no move', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86) } });
  assert.equal(decide(x, {}, newEv(), { U: [NOW - 9e3, NOW - 8e3, NOW - 7e3, NOW - 6e3], O: [] }, NOW).action, null);
  const five = [NOW - 9e3, NOW - 8e3, NOW - 7e3, NOW - 6e3, NOW - 5e3];
  assert.equal(decide(x, {}, newEv(), { U: five, O: five }, NOW).action, null);
  assert.equal(rushWindow(five, 0, 30e3).n, 5);
});

test('price never goes under 1.60', () => {
  const x = mkt({ prices: { under: 1.66, over: 2.1 }, comps: { fanduel: c(2.5, 1.66, 2.1), draftkings: c(2.5, 1.66, 2.1) } });
  const { action } = decide(x, {}, winners(newEv(), 'U', 3), null, NOW);
  assert.ok(action.to >= 1.6, 'floor');
});

test('never steps into arbitrage against the best comp on the bet side', () => {
  const x = mkt({ prices: { under: 1.9, over: 1.86 }, comps: { fanduel: c(2.5, 1.9, 1.86), pinnacle: c(2.5, 1.74, 2.05) } });
  const { action } = decide(x, {}, winners(newEv(), 'U', 3), null, NOW);
  const otherSideProb = 1.064 - 1 / action.to; // the tool sets the over to keep the margin
  assert.ok(otherSideProb + 1 / 1.9 >= 1.005 || action.to >= 1.9);
});

test('a trader changing the market stands the bot down for 5 minutes and clears the count', () => {
  const st = {};
  const x = mkt({ autoLine: false, comps: { fanduel: c(2.5, 1.9, 1.86) } });
  decide(x, st, newEv(), null, NOW);
  const ev = winners(newEv(), 'U', 3);
  const moved = mkt({ autoLine: false, prices: { under: 1.86, over: 1.9 }, comps: x.comps });
  assert.equal(decide(moved, st, ev, null, NOW + 12e3).action, null);
  assert.equal(ev.n, 0);
  assert.equal(decide(moved, st, winners(newEv(), 'U', 3), null, NOW + 60e3).action, null);
  assert.equal(decide(moved, st, winners(newEv(), 'U', 3), null, NOW + 6 * 60e3).action.type, 'step');
});

test('after 3 steps it flags for a trader instead of stepping again', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86) } });
  const st = {};
  decide(x, st, newEv(), null, NOW);
  st.steps = 3; st.side = 'U';
  const { action } = decide(x, st, winners(newEv(), 'U', 3), null, NOW);
  assert.equal(action.type, 'flag');
});

test('sharp bets on both sides are left alone', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86) } });
  const ev = newEv(); ev.sU = 1; ev.sO = 1; ev.n = 2;
  assert.equal(decide(x, {}, ev, null, NOW).action.type, 'note');
});

test('comps ignore disabled books and non-half lines', () => {
  const x = mkt({ comps: { fanduel: c(2.5, 1.9, 1.86, false), draftkings: c(0.25, 1.9, 1.86), pinnacle: c(3, 1.9, 1.86) } });
  assert.equal(comps(x).none, true);
});

test('comps-moved: alerts when comps leave both our line and the baseline; not with Auto Trade on; not for one book of three', () => {
  const cd = {};
  const at = (l) => ({ fanduel: c(l, 1.9, 1.86), draftkings: c(l, 1.9, 1.86), betmgm: c(l, 1.9, 1.86) });
  const x = (compsObj, o = {}) => mkt({ line: 25.5, autoLine: false, comps: compsObj, ...o });
  assert.ok(compsMoved(x(at(24.5)), cd, NOW).clear); // first sight: baseline 24.5
  assert.deepEqual(compsMoved(x(at(24.5)), cd, NOW), { clear: true });
  const r = compsMoved(x(at(27.5)), cd, NOW);
  assert.equal(r.alert.fresh, true);
  assert.equal(r.alert.up, true);
  assert.equal(compsMoved(x(at(27.5)), cd, NOW).alert.fresh, false); // same alert, not repeated
  assert.ok(compsMoved(x(at(27.5), { autoLine: true }), cd, NOW).clear);
  const cd2 = {};
  compsMoved(x(at(25.5)), cd2, NOW);
  const one = { fanduel: c(27.5, 1.9, 1.86), draftkings: c(25.5, 1.9, 1.86), betmgm: c(25.5, 1.9, 1.86) };
  assert.equal(compsMoved(x(one), cd2, NOW).alert, undefined);
});

test('Coby White: below the comps after under money, with comps still at our line, is not a comps-moved alert', () => {
  // Ours 28.5 with Auto Trade off; FanDuel and DraftKings 28.5; Pinnacle, Bovada, BetMGM 29.5; 4 winning users on the under.
  const compsNow = { pinnacle: c(29.5, 1.68, 2.11), fanduel: c(28.5, 1.98, 1.8), draftkings: c(28.5, 1.94, 1.81), bovada: c(29.5, 1.8, 1.95), betmgm: c(29.5, 1.8, 1.95) };
  const x = (o = {}) => mkt({ league: { name: 'nba' }, line: 28.5, autoLine: false, statistic: { title: 'pts-reb-ast' }, comps: compsNow, winningUsers: { under: 4, over: 0 }, sharpUsers: { under: 0, over: 0 }, wager: { under: 415, over: 150 }, ...o });
  const all = (l) => ({ pinnacle: c(l, 1.9, 1.86), fanduel: c(l, 1.9, 1.86), draftkings: c(l, 1.9, 1.86), bovada: c(l, 1.9, 1.86), betmgm: c(l, 1.9, 1.86) });
  const cd = {};
  compsMoved(x({ comps: all(28.5) }), cd, NOW); // baseline: comps with us at 28.5
  const r = compsMoved(x(), cd, NOW); // three books move up to 29.5
  assert.equal(r.alert, undefined);
  assert.match(r.held, /Left alone: the betting is on the under/);
  assert.equal(compsMoved(x(), cd, NOW).held, null); // said once
  // The same comps with no betting to explain it: alert as before.
  const cd2 = {};
  const quiet = { winningUsers: { under: 0, over: 0 }, wager: { under: 0, over: 0 } };
  compsMoved(x({ comps: all(28.5), ...quiet }), cd2, NOW);
  assert.equal(compsMoved(x(quiet), cd2, NOW).alert.up, true);
  // Under money but every comp is now above us: we are outside the comps, so alert.
  const cd3 = {};
  compsMoved(x({ comps: all(28.5) }), cd3, NOW);
  assert.equal(compsMoved(x({ comps: all(29.5) }), cd3, NOW).alert.up, true);
  // Under money and the comps drop below us: alert (comps have passed us on the side being bet).
  const cd4 = {};
  compsMoved(x({ comps: all(28.5) }), cd4, NOW);
  assert.equal(compsMoved(x({ comps: all(27.5) }), cd4, NOW).alert.up, false);
  // Mirror: over money, we are above the comps with a comp still at our line.
  const overUp = { pinnacle: c(27.5, 1.9, 1.86), fanduel: c(28.5, 1.9, 1.86), bovada: c(27.5, 1.9, 1.86), betmgm: c(27.5, 1.9, 1.86) };
  assert.match(positionedOnPurpose(x({ comps: overUp, winningUsers: { under: 0, over: 3 } }), 27.5), /on the over/);
  // Side falls back to stake when no sharp or winning users: double or more on one side.
  assert.equal(activitySide({ wager: { under: 400, over: 150 } }).side, 'U');
  assert.equal(activitySide({ wager: { under: 200, over: 150 } }).side, null);
});

test('SS alert levels and exposure', () => {
  assert.equal(ssLimit('NFL', 'Touchdowns'), 10000);
  assert.equal(ssLimit('NFL', 'Receiving Yards'), 5000);
  assert.equal(ssLimit('NBA', 'Blocked Shots'), 3000);
  assert.equal(ssLimit('NHL', 'Points'), 2000);
  const by = ssExposure([
    { type: 'SS', result: 'Pending', isAcca: false, league: 'NBA', game: 1, gameTitle: 'A @ B', keyPlayer: 'p', keyStatistic: 'Blocked Shots', statisticValue: 4, odds: 3, userId: 1, exchanged: { USD: { amount: 100 } } },
    { type: 'SS', result: 'Pending', isAcca: false, league: 'NBA', game: 1, gameTitle: 'A @ B', keyPlayer: 'p', keyStatistic: 'Blocked Shots', statisticValue: 5, odds: 6, userId: 2, exchanged: { USD: { amount: 100, exposure: 500 } } },
    { type: 'SS', result: 'Pending', isAcca: true, league: 'NBA', game: 1, keyPlayer: 'p', keyStatistic: 'Blocked Shots', odds: 9, userId: 3, exchanged: { USD: { amount: 999 } } },
  ], { 2: 1 });
  const g = Object.values(by)[0];
  assert.equal(g.pay, 700);
  assert.equal(g.win, 500);
  assert.equal(g.n, 2);
});

test('pregame check: started or past-date games are not traded', () => {
  assert.equal(pregame(mkt(), NOW), true);
  assert.equal(pregame(mkt({ game: { shortTitle: 'x', status: 'inprogress', date: new Date(NOW + 1e6).toISOString() } }), NOW), false);
  assert.equal(pregame(mkt({ game: { shortTitle: 'x', status: 'pregame', date: new Date(NOW - 1000).toISOString() } }), NOW), false);
});

test('results: profit is ours (a lost bet is plus the stake), voids are left out', () => {
  const r = summarise([
    { result: 'Lost', league: 'NFL', type: 'SS', isAcca: false, exchanged: { USD: { amount: 37, profit: 37 } } },
    { result: 'Won', league: 'NFL', type: 'Acca', isAcca: true, accaIP: true, exchanged: { USD: { amount: 5, profit: -10 } } },
    { result: 'Voided', league: 'NBA', type: 'Over', exchanged: { USD: { amount: 8, profit: 0 } } },
    { result: 'Pending', league: 'NBA', type: 'Over', exchanged: { USD: { amount: 8 } } },
  ]);
  assert.equal(r.n, 2); assert.equal(r.profit, 27); assert.equal(r.stake, 42); assert.equal(r.voided, 1);
  assert.equal(r.league.NFL.profit, 27); assert.equal(r.type.Accas.profit, -10); assert.equal(r.ip.n, 1);
});

test('New York midnight in winter and summer', () => {
  assert.equal(new Date(etMidnight(2026, 12, 21)).toISOString(), '2026-12-21T05:00:00.000Z');
  assert.equal(new Date(etMidnight(2026, 7, 4)).toISOString(), '2026-07-04T04:00:00.000Z');
});

test('Slack signature check', () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const body = 'payload=%7B%7D';
  const sig = 'v0=' + crypto.createHmac('sha256', 'testsecret').update(`v0:${ts}:${body}`).digest('hex');
  assert.equal(slack.verify({ 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }, body), true);
  assert.equal(slack.verify({ 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }, body + 'x'), false);
  assert.equal(slack.verify({ 'x-slack-request-timestamp': String(ts - 1000), 'x-slack-signature': sig }, body), false);
});
