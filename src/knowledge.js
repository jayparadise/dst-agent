// Searchable training documents: every .md file in knowledge/ plus HANDOVER.md, split by heading.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let sections = null;

const words = (s) => String(s).toLowerCase().match(/[a-z0-9/+]{2,}/g) || [];
const STOP = new Set(['the', 'and', 'for', 'how', 'what', 'with', 'that', 'this', 'are', 'you', 'can', 'from', 'when', 'does', 'into', 'is', 'to', 'of', 'in', 'on', 'do', 'it', 'an', 'be', 'or']);

export function split(file, text) {
  const out = [];
  let title = file;
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) out.push({ file, title, body });
    buf = [];
  };
  for (const line of String(text).split('\n')) {
    const h = /^#{1,4}\s+(.*)/.exec(line);
    if (h) {
      flush();
      title = h[1].trim();
    } else buf.push(line);
  }
  flush();
  return out;
}

export function load(dir = path.join(ROOT, 'knowledge'), extra = [path.join(ROOT, 'HANDOVER.md')]) {
  const files = [];
  try {
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.md') && f !== 'README.md') files.push(path.join(dir, f));
  } catch { /* no folder */ }
  for (const f of extra) if (fs.existsSync(f)) files.push(f);
  sections = [];
  for (const f of files) sections.push(...split(path.basename(f), fs.readFileSync(f, 'utf8')));
  return sections;
}

/** Best-matching sections for a question. Plain word overlap, title words count double. */
export function search(query, n = 3, from = sections || load()) {
  const q = [...new Set(words(query).filter((w) => !STOP.has(w)))];
  if (!q.length) return [];
  const scored = [];
  for (const s of from) {
    const t = new Set(words(s.title));
    const b = new Set(words(s.body));
    let score = 0;
    for (const w of q) score += (t.has(w) ? 2 : 0) + (b.has(w) ? 1 : 0);
    if (score > 0) scored.push({ score, ...s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, n).map((s) => ({ file: s.file, title: s.title, text: s.body.slice(0, 1800) }));
}

export const count = () => (sections || load()).length;
