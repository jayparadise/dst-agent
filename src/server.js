// HTTP endpoints: health check, Slack buttons, the /tradingbot command and messages to the agent (/slack/events).
import http from 'node:http';
import { CFG } from './config.js';
import * as slack from './slack.js';
import * as approvals from './approvals.js';
import * as trader from './trader/bot.js';
import { sendBrief } from './daily/brief.js';
import * as assistant from './assistant.js';

const LEAGUES = { nhl: 'nhl', nba: 'nba', nfl: 'nfl', ncaaf: 'ncaafb', ncaafb: 'ncaafb', ncaab: 'ncaamb', ncaamb: 'ncaamb', euro: 'ebl', ebl: 'ebl', euroleague: 'ebl' };
const HELP = [
  '*Trading Bot commands*',
  '`/tradingbot status` what it is doing now',
  '`/tradingbot watch` log what it would do, change nothing',
  '`/tradingbot ask` send each move to Slack for approval',
  '`/tradingbot trade` change prices and lines itself (asks you to confirm)',
  '`/tradingbot stop` stop the bot (kill switch)  ·  `/tradingbot start` start it again',
  '`/tradingbot sport nba off` keep a sport watch-only  ·  `/tradingbot sport nba on`',
  '`/tradingbot log` the last 15 entries  ·  `/tradingbot brief` send the morning brief now',
].join('\n');

approvals.on('trade-mode', async (_p, userId) => {
  trader.setMode('trade', `<@${userId}>`);
  return 'The Trading Bot is now trading.';
});

async function command(text, userId) {
  const [cmd, a, b] = String(text || '').trim().toLowerCase().split(/\s+/);
  const who = `<@${userId}>`;
  switch (cmd) {
    case 'status': return trader.status();
    case 'watch': trader.setMode('watch', who); if (!trader.bot.running) trader.start(); return 'Set to Watch.';
    case 'ask': trader.setMode('ask', who); if (!trader.bot.running) trader.start(); return 'Set to Ask: each move will come to Slack for approval.';
    case 'trade':
      await approvals.request({ kind: 'trade-mode', title: 'Switch the Trading Bot to Trade?', detail: `Asked by ${who}. It will turn Auto Trade off and change prices and lines on pre-match O/U markets by itself, up to ${CFG.trader.maxMovesPerHour} moves an hour.`, payload: {}, ttlMs: 10 * 60_000, approveLabel: 'Start trading' });
      return 'Sent a confirmation to the approver. Nothing changes until it is approved.';
    case 'stop': trader.stop(`Stopped by ${who}.`); return 'Stopped.';
    case 'start': trader.start(); return `Started in ${trader.bot.mode} mode.`;
    case 'sport': {
      const lg = LEAGUES[a] || a;
      if (!lg || !['on', 'off'].includes(b)) return 'Use: `/tradingbot sport nba off`, `/tradingbot sport nba on`, or `/tradingbot sport global-basketball off` for EuroLeague, NBL, CBA and ACB together';
      const group = CFG.trader.groups[lg === 'global' || lg === 'globalbasketball' ? 'global-basketball' : lg];
      if (group) {
        for (const g of group) trader.setSport(g, b === 'on', who);
        return `Global Basketball (${group.map((g) => g.toUpperCase()).join(', ')}) is now ${b === 'on' ? 'traded' : 'watch only'}.`;
      }
      trader.setSport(lg, b === 'on', who);
      return `${lg.toUpperCase()} is now ${b === 'on' ? 'traded' : 'watch only'}.`;
    }
    case 'log': return trader.bot.log.slice(-15).map((e) => `\`${e.t.slice(11, 19)}Z\` *${e.kind}* ${e.text}`).join('\n') || 'Nothing logged yet.';
    case 'brief': sendBrief().catch((e) => slack.toApprover(`Morning brief failed: ${e.message}`)); return 'Building the brief; it will arrive as a DM in about a minute.';
    default: return HELP;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export function startServer() {
  const server = http.createServer(async (req, res) => {
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    try {
      if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) return send(200, { ok: true, trader: trader.bot.running ? trader.bot.mode : 'stopped', lastRead: trader.bot.lastOU, assistant: assistant.enabled() });
      if (req.method !== 'POST' || !req.url.startsWith('/slack/')) return send(404, { ok: false });
      const raw = await readBody(req);
      if (!slack.verify(req.headers, raw)) return send(401, { ok: false });

      if (req.url === '/slack/events') {
        const body = JSON.parse(raw || '{}');
        if (body.type === 'url_verification') return send(200, { challenge: body.challenge });
        send(200, ''); // answer within 3 seconds; the work happens after
        if (req.headers['x-slack-retry-num'] || body.type !== 'event_callback') return;
        if (!assistant.enabled()) return;
        assistant.onEvent(body).catch((e) => console.error('event failed:', e.message));
        return;
      }
      const form = new URLSearchParams(raw);

      if (req.url === '/slack/commands') {
        const userId = form.get('user_id');
        if (!slack.isAdmin(userId)) return send(200, { response_type: 'ephemeral', text: 'You are not on the list of people who can control the Trading Bot.' });
        return send(200, { response_type: 'ephemeral', text: await command(form.get('text'), userId) });
      }

      if (req.url === '/slack/actions') {
        const p = JSON.parse(form.get('payload') || '{}');
        send(200, ''); // Slack wants an answer within 3 seconds; the work happens after.
        const act = p.actions && p.actions[0];
        if (!act || !p.user) return;
        if (!slack.isAdmin(p.user.id)) return;
        const text = await approvals.resolve(act.value, act.action_id === 'approve', p.user.id);
        if (p.channel && p.message) await slack.update(p.channel.id, p.message.ts, text.split('\n')[0].replace(/\*/g, ''), [slack.section(text)]);
        return;
      }
      return send(404, { ok: false });
    } catch (e) {
      console.error('request failed:', e.message);
      if (!res.headersSent) send(500, { ok: false });
    }
  });
  server.listen(CFG.port, () => console.log(`listening on ${CFG.port}`));
  return server;
}
