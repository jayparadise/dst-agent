// Small JSON file store so mode, sport ticks and pending approvals survive a restart.
import fs from 'node:fs';
import path from 'node:path';
import { CFG } from './config.js';

const file = () => path.join(CFG.dataDir, 'state.json');
let cache = null;
let timer = null;

export function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    cache = {};
  }
  return cache;
}

export function save() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      fs.mkdirSync(CFG.dataDir, { recursive: true });
      fs.writeFileSync(file() + '.tmp', JSON.stringify(cache));
      fs.renameSync(file() + '.tmp', file());
    } catch (e) {
      console.error('state save failed:', e.message);
    }
  }, 500);
}

export function get(key, fallback) {
  const s = load();
  return key in s ? s[key] : fallback;
}

export function set(key, value) {
  load()[key] = value;
  save();
}
