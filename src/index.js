import { CFG, missingConfig } from './config.js';
import * as be from './backend.js';
import * as slack from './slack.js';
import * as store from './store.js';
import * as approvals from './approvals.js';
import * as trader from './trader/bot.js';
import { sendBrief, etToday } from './daily/brief.js';
import { startServer } from './server.js';
import * as assistant from './assistant.js';
import * as knowledge from './knowledge.js';

async function main() {
  startServer();
  if (process.env.PAUSED === 'true') {
    console.log('Paused (PAUSED=true): not signing in, not trading, not posting.');
    return; // health endpoint stays up
  }
  const missing = missingConfig();
  console.log(`Slack front door: ${assistant.enabled() ? `on (${CFG.anthropic.model}, ${knowledge.count()} document sections)` : 'off (needs ANTHROPIC_API_KEY, SLACK_BOT_TOKEN and SLACK_SIGNING_SECRET)'}`);
  setInterval(() => approvals.sweep().catch(() => {}), 60_000);
  if (!CFG.backendEnabled) {
    be.state.why = 'BACKEND_ENABLED=false';
    console.log('Backend off (BACKEND_ENABLED=false): the front door runs, the Trading Bot and brief do not.');
    return;
  }
  if (missing.length) {
    // Check the backend sign-in as soon as its two variables exist, before Slack is set up.
    if (CFG.backend.email && CFG.backend.password) {
      try {
        await be.login();
        const rows = await be.fetchOUList();
        console.log(`Backend sign-in OK. O/U report read: ${rows.length} markets.`);
      } catch (e) {
        console.error(`Backend check failed: ${e.message}${e.cause ? ` (${e.cause.code || ''} ${e.cause.message || ''})` : ''}`);
        // Say whether each host can be reached at all from here.
        const dns = await import('node:dns/promises');
        for (const host of ['trading-tool-v2-us.digitalsportstech.com', 'trading-tool-v2.digitalsportstech.com', 'custom-markets.digitalsportstech.com']) {
          let ip = '?';
          try { ip = (await dns.lookup(host)).address; } catch (d) { ip = `dns failed ${d.code}`; }
          try {
            const r = await fetch(`https://${host}/`, { signal: AbortSignal.timeout(15000) });
            console.error(`reach ${host} [${ip}]: HTTP ${r.status} server=${r.headers.get('server') || ''}`);
          } catch (f) {
            console.error(`reach ${host} [${ip}]: ${f.name} ${f.cause ? (f.cause.code || f.cause.message) : f.message}`);
          }
        }
        try { const r = await fetch('https://api.ipify.org'); console.error(`outbound address: ${await r.text()}`); } catch { /* ignore */ }
      }
    }
    console.error(`Not started: these variables are missing: ${missing.join(', ')}`);
    return; // keep the health endpoint up so the deploy shows as running
  }
  try {
    await be.login();
  } catch (e) {
    console.error(e.message);
    await slack.toApprover(`:x: DST agent could not sign in to the backend: ${e.message}. Check DST_EMAIL and DST_PASSWORD in Railway, and that the account can sign in from outside the office network.`);
    return; // the Slack front door stays up and says the trading tool is unreachable
  }
  if (CFG.traderEnabled) trader.start();

  // Morning brief, once a day at BRIEF_TIME New York time.
  const [bh, bm] = CFG.briefTime.split(':').map(Number);
  setInterval(async () => {
    const t = etToday();
    const day = `${t.y}-${t.m}-${t.d}`;
    if (t.hh * 60 + t.mm < bh * 60 + bm || store.get('briefDay') === day) return;
    store.set('briefDay', day);
    try {
      await sendBrief();
    } catch (e) {
      await slack.toApprover(`:x: Morning brief failed: ${e.message}`);
    }
  }, 30_000);
}

process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message ? e.message : e));
main();
