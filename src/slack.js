// Minimal Slack client: post and update messages, verify Slack's signature on incoming requests.
import crypto from 'node:crypto';
import { CFG } from './config.js';

async function api(method, body) {
  if (!CFG.slack.token) {
    console.log(`[slack off] ${method}: ${body.text || ''}`);
    return { ok: false, off: true };
  }
  try {
    const r = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${CFG.slack.token}` },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!j.ok) console.error(`slack ${method} failed: ${j.error}`);
    return j;
  } catch (e) {
    console.error(`slack ${method} failed: ${e.message}`);
    return { ok: false };
  }
}

export const post = (channel, text, blocks) => api('chat.postMessage', { channel, text, blocks, unfurl_links: false });
export const reply = (channel, threadTs, text) => api('chat.postMessage', { channel, thread_ts: threadTs, text: String(text).slice(0, 3900), unfurl_links: false });
export const update = (channel, ts, text, blocks) => api('chat.update', { channel, ts, text, blocks: blocks || [] });
export const toChannel = (text, blocks) => post(CFG.slack.channel, text, blocks);
export const toApprover = (text, blocks) => post(CFG.slack.approver, text, blocks);

export function verify(headers, rawBody) {
  const ts = headers['x-slack-request-timestamp'];
  const sig = headers['x-slack-signature'];
  if (!ts || !sig || !CFG.slack.signingSecret) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const mine = 'v0=' + crypto.createHmac('sha256', CFG.slack.signingSecret).update(`v0:${ts}:${rawBody}`).digest('hex');
  const a = Buffer.from(mine);
  const b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const isAdmin = (userId) => CFG.slack.admins.includes(userId);
// May give the agent tasks. Risky steps still need an admin's button press.
export const isTrader = (userId) => isAdmin(userId) || CFG.slack.traders.includes(userId);

export function buttons(id, approveLabel = 'Approve', rejectLabel = 'Reject') {
  return {
    type: 'actions',
    block_id: `ap_${id}`,
    elements: [
      { type: 'button', style: 'primary', text: { type: 'plain_text', text: approveLabel }, action_id: 'approve', value: id },
      { type: 'button', style: 'danger', text: { type: 'plain_text', text: rejectLabel }, action_id: 'reject', value: id },
    ],
  };
}

export const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text: String(text).slice(0, 2900) } });
