#!/usr/bin/env node
/**
 * Live backlink check: verifies canonical https://take.hk/... backlinks in
 * this news mirror return HTTP 200.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const UA = 'take-hk-link-check/1.0 (+https://github.com/take-hk/ai-video-news)';

const news = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/news.json'), 'utf8'));
const urls = [...new Set([
  'https://take.hk/en/news/',
  'https://take.hk/news/',
  'https://take.hk/en/feed.xml',
  'https://take.hk/feed.xml',
  ...news.items.slice(0, 15).map((x) => x.take_url),
])];

let failed = 0;
let idx = 0;

async function worker() {
  while (idx < urls.length) {
    const u = urls[idx++];
    try {
      const res = await fetch(u, { method: 'HEAD', headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(12000) });
      if (res.status !== 200) {
        console.error(`FAIL [${res.status}] ${u}`);
        failed++;
      }
    } catch (err) {
      console.error(`FAIL [ERR] ${u}: ${err.message}`);
      failed++;
    }
  }
}

await Promise.all(Array.from({ length: 6 }, worker));
if (failed > 0) {
  console.error(`Link check failed: ${failed}/${urls.length} take.hk URLs non-200.`);
  process.exit(1);
}
console.log(`OK: ${urls.length}/${urls.length} sampled take.hk backlinks returned HTTP 200.`);
