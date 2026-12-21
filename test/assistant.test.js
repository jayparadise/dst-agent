import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dst-agent-'));
process.env.SLACK_SIGNING_SECRET = 'testsecret';
process.env.SLACK_ADMIN_IDS = 'UADMIN';
process.env.SLACK_TRADER_IDS = 'UTRADER';
process.env.PORT = '0';
const assistant = await import('../src/assistant.js');
const trader = await import('../src/trader/bot.js');
const be = await import('../src/backend.js');
const slack = await import('../src/slack.js');
const store = await import('../src/store.js');
const approvals = await import('../src/approvals.js');
const knowledge = await import('../src/knowledge.js');
const { startServer } = await import('../src/server.js');

// A stand-in for Claude: first asks for a tool, then answers with the tool's result.
const script = (name, input) => {
  let n = 0;
  return async (messages) => {
    if (n++ === 0) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name, input }] };
    const last = messages[messages.length - 1].content[0].content;
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: `RESULT: ${last}` }] };
  };
};
const ctx = { user: 'UTRADER', channel: 'C1', thread: '1.1' };
const quiet = () => { trader.bot.running = true; }; // keep assign() from starting the real loop

test('who may give tasks: admins and listed traders only', () => {
  assert.equal(slack.isTrader('UADMIN'), true);
  assert.equal(slack.isTrader('UTRADER'), true);
  assert.equal(slack.isTrader('USOMEONE'), false);
  assert.equal(slack.isAdmin('UTRADER'), false);
});

test('with the trading tool unreachable an assignment changes nothing and says why', async () => {
  be.state.ok = false; be.state.why = 'connect timeout';
  quiet();
  const out = await assistant.handle({ ...ctx, text: 'watch nhl for 2 hours' }, script('trading_bot_assign', { mode: 'watch', only_leagues: ['nhl'], hours: 2 }));
  assert.match(out, /cannot be reached/);
  assert.match(out, /Nothing was changed/);
  assert.equal(trader.bot.only, null);
});

test('"trade all non-NBA/NFL for 8 hours" goes to an admin and does not start trading', async () => {
  be.state.ok = true;
  quiet();
  trader.bot.mode = 'watch';
  const out = await assistant.handle({ ...ctx, text: 'trade all non-NBA/NFL for the next 8 hours' }, script('trading_bot_assign', { mode: 'trade', exclude_leagues: ['NBA', 'nfl'], hours: 8 }));
  assert.match(out, /Sent to the approver/);
  assert.equal(trader.bot.mode, 'watch');
  const pending = Object.entries(store.get('approvals', {}));
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0][1].payload.job, { mode: 'trade', only: [], exclude: ['nba', 'nfl'], hours: 8 });

  // An admin approves: now it trades, NBA and NFL stay watch-only, and it has an end time.
  const text = await approvals.resolve(pending[0][0], true, 'UADMIN');
  assert.match(text, /Approved by <@UADMIN>/);
  assert.equal(trader.bot.mode, 'trade');
  assert.equal(trader.sportIsOff('nba'), true);
  assert.equal(trader.sportIsOff('nfl'), true);
  assert.equal(trader.sportIsOff('nhl'), false);
  assert.ok(trader.bot.until > Date.now() + 7.9 * 3600_000);
});

test('when the hours run out the bot is back to watch with every league ticked', () => {
  assert.equal(trader.expire(trader.bot.until - 1000), false);
  assert.equal(trader.expire(trader.bot.until + 1000), true);
  assert.equal(trader.bot.mode, 'watch');
  assert.equal(trader.bot.until, 0);
  assert.equal(trader.sportIsOff('nba'), false);
});

test('a rejected trade request changes nothing', async () => {
  quiet();
  await assistant.handle({ ...ctx, text: 'trade nhl' }, script('trading_bot_assign', { mode: 'trade', only_leagues: ['nhl'] }));
  const [id] = Object.keys(store.get('approvals', {}));
  const text = await approvals.resolve(id, false, 'UADMIN');
  assert.match(text, /Rejected/);
  assert.equal(trader.bot.mode, 'watch');
});

test('watch on global basketball starts at once and expands the group', async () => {
  quiet();
  const out = await assistant.handle({ ...ctx, text: 'watch global basketball' }, script('trading_bot_assign', { mode: 'watch', only_leagues: ['global-basketball', 'euroleague'] }));
  assert.match(out, /only EURO, NBL, CBA, ACB/);
  assert.deepEqual(trader.bot.only, ['ebl', 'nbl', 'cba', 'acb']);
  assert.equal(trader.sportIsOff('nba'), true);
  trader.bot.only = null;
});

test('a task with no tool is logged, and an unknown tool is an error, not a crash', async () => {
  const out = await assistant.handle({ ...ctx, text: 'settle NHL first goalscorer' }, script('log_request', { task: 'NHL first goalscorer settlement' }));
  assert.match(out, /Logged/);
  assert.equal(store.get('requests', []).at(-1).task, 'NHL first goalscorer settlement');
  const bad = await assistant.handle({ ...ctx, text: 'x' }, script('settle_market', {}));
  assert.match(bad, /no tool called settle_market/);
});

test('the thread keeps the plain words for follow-ups, not the tool traffic', () => {
  const t = store.get('threads', {})['C1:1.1'];
  assert.ok(t.m.length <= 12);
  assert.ok(t.m.every((m) => typeof m.content === 'string'));
});

test('knowledge search ranks the matching section first', () => {
  const secs = [...knowledge.split('a.md', '# Bet verification\nOpen the Bet Verification report and enter the Bet ID.\n# Custom markets\nUse CREATE to build a custom market.')];
  const hits = knowledge.search('how do I verify a bet id', 2, secs);
  assert.equal(hits[0].title, 'Bet verification');
  assert.deepEqual(knowledge.search('the and of', 2, secs), []);
});

test('/slack/events: Slack handshake works, unsigned requests are refused', async () => {
  const server = startServer();
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}/slack/events`;
  const raw = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = 'v0=' + crypto.createHmac('sha256', 'testsecret').update(`v0:${ts}:${raw}`).digest('hex');
  const ok = await fetch(url, { method: 'POST', body: raw, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig } });
  assert.deepEqual(await ok.json(), { challenge: 'abc123' });
  const no = await fetch(url, { method: 'POST', body: raw });
  assert.equal(no.status, 401);
  server.close();
});
