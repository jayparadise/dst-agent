// Approval requests: a Slack DM with Approve / Reject buttons. Nothing risky runs without a press from an admin.
import crypto from 'node:crypto';
import * as slack from './slack.js';
import * as store from './store.js';

const handlers = {}; // kind -> async (payload, userId) => string shown as the outcome

export function on(kind, fn) {
  handlers[kind] = fn;
}

const pending = () => store.get('approvals', {});

/** Ask for approval. `payload` must be plain data: it is saved so a restart does not lose the request. */
export async function request({ kind, title, detail, payload, ttlMs, approveLabel }) {
  const id = crypto.randomBytes(6).toString('hex');
  const text = `*${title}*\n${detail}`;
  const res = await slack.toApprover(title, [slack.section(text), slack.buttons(id, approveLabel)]);
  const all = pending();
  all[id] = { kind, title, payload, at: Date.now(), ttlMs: ttlMs || 0, channel: res.channel, ts: res.ts };
  store.set('approvals', all);
  return id;
}

/** Called when a button is pressed. Returns the text to replace the message with. */
export async function resolve(id, approve, userId) {
  const all = pending();
  const a = all[id];
  if (!a) return 'This request is no longer open.';
  delete all[id];
  store.set('approvals', all);
  if (!approve) return `*${a.title}*\nRejected by <@${userId}>. Nothing was changed.`;
  if (a.ttlMs && Date.now() - a.at > a.ttlMs) return `*${a.title}*\nExpired before it was approved. Nothing was changed.`;
  const fn = handlers[a.kind];
  if (!fn) return `*${a.title}*\nNo handler for this request. Nothing was changed.`;
  try {
    const out = await fn(a.payload, userId);
    return `*${a.title}*\nApproved by <@${userId}>. ${out}`;
  } catch (e) {
    return `*${a.title}*\nApproved by <@${userId}>, but it failed: ${e.message}`;
  }
}

// Mark requests that ran out of time, so stale buttons do not sit in the DM.
export async function sweep() {
  const all = pending();
  let changed = false;
  for (const id of Object.keys(all)) {
    const a = all[id];
    if (a.ttlMs && Date.now() - a.at > a.ttlMs) {
      delete all[id];
      changed = true;
      if (a.channel && a.ts) await slack.update(a.channel, a.ts, a.title, [slack.section(`*${a.title}*\nExpired, not applied.`)]);
    }
  }
  if (changed) store.set('approvals', all);
}
