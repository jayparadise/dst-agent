// Morning brief: yesterday's settled results from Bet Activity, plus what the Trading Bot saw.
import { CFG } from '../config.js';
import * as be from '../backend.js';
import * as slack from '../slack.js';
import { bot, resetDay } from '../trader/bot.js';

const usd = (x) => (x < 0 ? '-' : '') + '$' + Math.abs(Math.round(x)).toLocaleString('en-US');
const signed = (x) => (x >= 0 ? '+' : '-') + '$' + Math.abs(Math.round(x)).toLocaleString('en-US');

// UTC instant of midnight in New York on the given calendar day (handles daylight saving).
export function etMidnight(y, m, d) {
  const guess = Date.UTC(y, m - 1, d, 5, 0, 0);
  for (const off of [4, 5]) {
    const t = Date.UTC(y, m - 1, d, off, 0, 0);
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: CFG.tz, hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric' }).formatToParts(new Date(t));
    const get = (k) => Number(parts.find((p) => p.type === k).value);
    if (get('day') === d && get('hour') % 24 === 0) return t;
  }
  return guess;
}

export function etToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: CFG.tz, hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(now);
  const get = (k) => Number(parts.find((p) => p.type === k).value);
  return { y: get('year'), m: get('month'), d: get('day'), hh: get('hour') % 24, mm: get('minute') };
}

const bucket = (b) => (b.isAcca || /acca/i.test(b.type) ? 'Accas' : b.type === 'Over' || b.type === 'Under' || b.type === 'O/U' ? 'Over/Under singles' : b.type === 'SS' ? 'SS singles' : b.type === 'GP' ? 'Game props' : b.type || 'Other');
// In-play flag as the feed carries it (IP on singles, accaIP on accas).
const inPlay = (b) => !!b.accaIP || (b.IP != null && b.IP !== false) || /IP$/.test(String(b.type));

/** Sum settled bets verified between two instants. Profit in the feed is ours: a lost bet is plus the stake. */
export function summarise(docs, acc = { n: 0, stake: 0, profit: 0, voided: 0, league: {}, type: {}, ip: { n: 0, stake: 0, profit: 0 } }) {
  for (const b of docs) {
    if (b.result === 'Voided') { acc.voided++; continue; }
    if (b.result !== 'Won' && b.result !== 'Lost') continue;
    const u = (b.exchanged && b.exchanged.USD) || {};
    const stake = +u.amount || 0;
    const profit = +u.profit || 0;
    acc.n++; acc.stake += stake; acc.profit += profit;
    const add = (o, k) => { const g = o[k] || (o[k] = { n: 0, stake: 0, profit: 0 }); g.n++; g.stake += stake; g.profit += profit; };
    add(acc.league, b.league || 'Unknown');
    add(acc.type, bucket(b));
    if (inPlay(b)) { acc.ip.n++; acc.ip.stake += stake; acc.ip.profit += profit; }
  }
  return acc;
}

export async function yesterdayResults(now = new Date()) {
  const t = etToday(now);
  const end = etMidnight(t.y, t.m, t.d);
  const y = new Date(end - 12 * 3600_000); // a moment inside yesterday
  const yt = etToday(y);
  const start = etMidnight(yt.y, yt.m, yt.d);
  let acc;
  let pages = 0;
  for (let page = 1; page <= 150; page++) {
    const j = await be.betActivity({ verified: { $gte: new Date(start).toISOString(), $lte: new Date(end).toISOString() }, localCurrency: false, page, limit: 2000, historic: true });
    if (!j || !Array.isArray(j.documents)) throw new Error('bet activity gave no list for the results');
    acc = summarise(j.documents, acc);
    pages++;
    if (j.documents.length < 2000) break;
  }
  return { day: `${yt.m}/${yt.d}`, pages, ...acc };
}

export function formatBrief(r, day, botToday, ssTop) {
  const line = (k, g) => `• ${k}: ${signed(g.profit)} on ${usd(g.stake)} (${g.n.toLocaleString('en-US')} bets)`;
  const leagues = Object.entries(r.league).sort((a, b) => a[1].profit - b[1].profit);
  const worst = leagues.filter(([, g]) => g.profit < 0).slice(0, 4);
  const best = leagues.filter(([, g]) => g.profit > 0).slice(-3).reverse();
  const types = Object.entries(r.type).sort((a, b) => b[1].stake - a[1].stake).slice(0, 5);
  const out = [];
  out.push(`*Morning brief: results for ${day} (settled that day, ET)*`);
  out.push(`*Total: ${signed(r.profit)} on ${usd(r.stake)}* from ${r.n.toLocaleString('en-US')} bets${r.voided ? `, ${r.voided} voided` : ''}.`);
  if (worst.length) out.push('*Losing sports*\n' + worst.map(([k, g]) => line(k, g)).join('\n'));
  if (best.length) out.push('*Winning sports*\n' + best.map(([k, g]) => line(k, g)).join('\n'));
  if (types.length) out.push('*By bet type*\n' + types.map(([k, g]) => line(k, g)).join('\n'));
  if (r.ip.n) out.push(`*In-play:* ${signed(r.ip.profit)} on ${usd(r.ip.stake)} (${r.ip.n.toLocaleString('en-US')} bets)`);
  out.push(`*Trading Bot yesterday* (${bot.running ? bot.mode : 'stopped'}): ${botToday.moved} moves made, ${botToday.would} would-be moves, ${botToday.asked} sent for approval, ${botToday.flags} flagged for a trader.`);
  if (ssTop && ssTop.length) out.push('*Largest SS exposure now*\n' + ssTop.slice(0, 5).map((s) => `• ${s.text}`).join('\n'));
  return out.join('\n\n');
}

export async function sendBrief() {
  const r = await yesterdayResults();
  const text = formatBrief(r, r.day, resetDay(), bot.ss.top);
  await slack.toApprover('Morning brief', [slack.section(text)]);
  return text;
}
