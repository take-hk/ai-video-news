#!/usr/bin/env node
/**
 * Daily one-way public mirror of published AI video & filmmaking news from
 * https://take.hk (headlines, one-sentence summaries, original source links,
 * and publication dates ONLY — never full articles, never unpublished
 * candidates, never monitoring source lists).
 *
 * Zero external dependencies (Node >= 20).
 *
 * Data source order:
 *   1. Primary:  https://take.hk/api/news (when live JSON endpoint returns 200)
 *   2. Fallback: public published news shards served to browsers at
 *                https://take.hk/en/news/ (/news/data-first-1..10.txt +
 *                /news/i18n-map-1..8.js)
 *
 * Usage:
 *   node scripts/sync.mjs              # sync live from take.hk and write files
 *   node scripts/sync.mjs --from-disk  # regenerate README/CSV/meta from local data/news.json
 *   node scripts/sync.mjs --check      # verify committed files match data/news.json & pass red-lines
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const NEWS_API = process.env.TAKE_NEWS_API || 'https://take.hk/api/news';
const SITE_ORIGIN = process.env.TAKE_ORIGIN || 'https://take.hk';
const MAX_ITEMS = Math.min(200, Math.max(10, Number(process.env.TAKE_NEWS_LIMIT || 120)));
const MAX_SUMMARY_CHARS = 220;
const USER_AGENT = 'take-hk-ai-video-news/1.0 (+https://github.com/take-hk/ai-video-news)';

const REDLINE_PATTERNS = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'cloud-key', re: /\b(?:AKIA[0-9A-Z]{16}|LTAI[0-9A-Za-z]{12,24}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,})\b/ },
  { name: 'banned-term', re: /\u83b2\u82b1|\b\u006c\u006f\u0074\u0075\u0073\b|\u5916\u8054|\u5019\u9009\u53f0\u8d26|\u6293\u53d6\u6e90\u6e05\u5355|\u7cbe\u9009\u8d44\u8baf\u53c2\u8003\u5206|\u53c2\u8003\u5206\d+|glider\u0039\u0039\u0039\u0039/i },
  { name: 'email-address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
];

const ITEM_DROP_RE = /\u83b2\u82b1|\b\u006c\u006f\u0074\u0075\u0073\b|\u5916\u8054|\u5019\u9009\u53f0\u8d26|\u6293\u53d6\u6e90\u6e05\u5355|glider\u0039\u0039\u0039\u0039/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INTERNAL_HOST_RE = /^https?:\/\/(?:(?:www|img|set|studio)\.)?take\.hk(?:\/|$)/i;
const BOILERPLATE_LINK_RE = /^https?:\/\/(?:github\.com\/KKKKhazix|x\.com\/takehkai(?:\/|$))/i;

export function escMd(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
}

export function safeUrl(u) {
  const s = String(u || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  return s.replace(/\s/g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

export function escCsv(val) {
  if (val == null) return '';
  let s = String(val).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  if (/^[=+\t\r@]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/**
 * Strictly keep at most ONE sentence and <= MAX_SUMMARY_CHARS characters
 * (never republish full article bodies).
 */
export function oneSentenceSummary(text, maxChars = MAX_SUMMARY_CHARS) {
  let s = String(text || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\u7cbe\u9009\u8d44\u8baf\u53c2\u8003\u5206\d+/g, '')
    .replace(/\u53c2\u8003\u5206\d+/g, '')
    .replace(EMAIL_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';

  // Cut after first true sentence boundary (avoiding abbreviations like "vs." or inside unclosed 《...》)
  const boundaryRe = /([。！？]|(?<!\b(?:vs|Dr|Mr|Mrs|Ms|St|No|Inc|Ltd|Prof|Fig|Vol|Ep))(?<!\b[A-Z])[.!?](?=\s+[A-Z0-9"'(]|$))/g;
  for (const m of s.matchAll(boundaryRe)) {
    const end = m.index + m[0].length;
    if (end < 24) continue;
    const prefix = s.slice(0, end);
    const openBooks = (prefix.match(/《/g) || []).length;
    const closeBooks = (prefix.match(/》/g) || []).length;
    if (openBooks > closeBooks) continue;
    s = prefix.trim();
    break;
  }
  if (s.length > maxChars) {
    s = s.slice(0, maxChars - 1).trimEnd() + '…';
  }
  return s;
}

export function cleanHeadline(text) {
  return String(text || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\u7cbe\u9009\u8d44\u8baf\u53c2\u8003\u5206\d+/g, '')
    .replace(EMAIL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function assertRedLines(fileMap) {
  const hits = [];
  for (const [rel, content] of Object.entries(fileMap)) {
    if (typeof content !== 'string') continue;
    for (const rule of REDLINE_PATTERNS) {
      const m = content.match(rule.re);
      if (m) hits.push(`${rel}: ${rule.name} (${m[0].slice(0, 40)})`);
    }
  }
  if (hits.length) {
    throw new Error(`Red-line check failed:\n  - ${hits.join('\n  - ')}`);
  }
}

export function parseI18nShardJs(jsText) {
  const s = String(jsText || '');
  const marker = 'Object.assign(window.__YK_MAP||{},';
  const startIdx = s.indexOf(marker);
  if (startIdx < 0) return {};
  const braceStart = s.indexOf('{', startIdx + marker.length);
  const braceEnd = s.lastIndexOf('}');
  if (braceStart < 0 || braceEnd <= braceStart) return {};
  try {
    const obj = JSON.parse(s.slice(braceStart, braceEnd + 1));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

async function fetchTextWithRetry(url, { allow404 = false, retries = 3 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404 && allow404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) {
        await res.body?.cancel();
        const err = new Error(`HTTP ${res.status} fetching ${url}`);
        if (res.status < 500 && res.status !== 429) throw err;
        throw err;
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries && !/HTTP 4(?!29)/.test(err.message)) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

export function extractPublishedItemsFromShards(shardJson, i18nMap = {}, limit = MAX_ITEMS) {
  const index = shardJson?.index || {};
  const pages = shardJson?.pages || {};
  const items = [];

  for (const [pageKey, html] of Object.entries(pages)) {
    const km = pageKey.match(/^\/items\/([a-z0-9]+)$/i);
    if (!km || typeof html !== 'string') continue;
    const id = km[1];
    const rec = index[id];
    if (!rec || !rec.t) continue;

    // Extract original public link (skip internal take.hk & footer boilerplate links)
    let sourceUrl = null;
    for (const lm of html.matchAll(/href="(https?:\/\/[^"]+)"/gi)) {
      const cand = safeUrl(lm[1].replace(/&amp;/g, '&'));
      if (!cand || INTERNAL_HOST_RE.test(cand) || BOILERPLATE_LINK_RE.test(cand)) continue;
      sourceUrl = cand;
      break;
    }
    if (!sourceUrl) continue;

    // Extract publication date YYYY-MM-DD (prefer earliest date on the item card, avoiding sync footer date)
    const dates = [...html.matchAll(/\b(202[4-9]-[01]\d-[0-3]\d)\b/g)].map((m) => m[1]);
    if (!dates.length) continue;
    const publishedDate = dates[0];

    const origTitle = cleanHeadline(rec.t);
    const origSummary = oneSentenceSummary(rec.s || '');
    const enTitle = i18nMap[rec.t] ? cleanHeadline(i18nMap[rec.t]) : null;
    const enSummary = rec.s && i18nMap[rec.s] ? oneSentenceSummary(i18nMap[rec.s]) : null;

    const title = enTitle || origTitle;
    const summary = enSummary || origSummary;
    if (!title || ITEM_DROP_RE.test(title) || ITEM_DROP_RE.test(summary)) continue;

    const isZh = /[\u4e00-\u9fff]/.test(title);
    items.push({
      id,
      published_date: publishedDate,
      title,
      summary,
      lang: isZh ? 'zh' : 'en',
      source_url: sourceUrl,
      take_url: `https://take.hk/items/${id}/`,
    });
  }

  items.sort((a, b) => b.published_date.localeCompare(a.published_date) || a.id.localeCompare(b.id));
  return items.slice(0, limit);
}

export function sanitizeItem(raw) {
  const id = String(raw.id || '').trim();
  const publishedDate = String(raw.published_date || '').slice(0, 10);
  const title = cleanHeadline(raw.title_en || raw.title || '');
  const summary = oneSentenceSummary(raw.summary_en || raw.summary || '');
  const sourceUrl = safeUrl(raw.source_url);
  const takeUrl = safeUrl(raw.take_url) || (id ? `https://take.hk/items/${id}/` : 'https://take.hk/en/news/');
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(publishedDate) || !title || !sourceUrl) return null;
  if (ITEM_DROP_RE.test(title) || ITEM_DROP_RE.test(summary)) return null;
  const lang = raw.lang === 'en' || raw.lang === 'zh'
    ? raw.lang
    : (/[\u4e00-\u9fff]/.test(title) ? 'zh' : 'en');
  return {
    id,
    published_date: publishedDate,
    title,
    summary,
    lang,
    source_url: sourceUrl,
    take_url: takeUrl,
  };
}

export function buildCsv(items) {
  const header = ['published_date', 'lang', 'title', 'summary', 'source_url', 'take_url'];
  const lines = [header.join(',')];
  for (const it of items) {
    lines.push(
      [it.published_date, it.lang, it.title, it.summary, it.source_url, it.take_url]
        .map(escCsv)
        .join(',')
    );
  }
  return lines.join('\n') + '\n';
}

export function buildReadme(items, meta) {
  const recent = items.slice(0, 40);
  const archive = items.slice(40);

  const renderRows = (list) => {
    const out = [
      '| Date | Headline & One-Sentence Summary | Original | TAKE.HK |',
      '|---|---|---|---|',
    ];
    for (const it of list) {
      const langTag = it.lang === 'zh' ? ' _(ZH)_' : '';
      const sumPart = it.summary ? ` — ${escMd(it.summary)}` : '';
      out.push(
        `| ${escMd(it.published_date)} | **${escMd(it.title)}**${langTag}${sumPart} | [Source ↗](${it.source_url}) | [Archive](${it.take_url}) |`
      );
    }
    return out.join('\n');
  };

  const archiveBlock = archive.length
    ? `\n---\n\n## 2. Earlier Published Items (${archive.length} Entries)\n\n<details>\n<summary>Expand ${archive.length} earlier published headlines</summary>\n\n${renderRows(archive)}\n\n</details>\n`
    : '';

  return `# AI Video & Filmmaking News Index — by TAKE.HK

> **Daily-synced public headline mirror of published AI video & filmmaking news** — mirrored from **[TAKE.HK](https://take.hk/en/news/)**.
>
> - **Live News Stream (EN)**: [take.hk/en/news/](https://take.hk/en/news/) · **中文**: [take.hk/news/](https://take.hk/news/)
> - **RSS Feeds**: [\`https://take.hk/en/feed.xml\`](https://take.hk/en/feed.xml) · [\`https://take.hk/feed.xml\`](https://take.hk/feed.xml)
> - **Scope**: Published headlines, one-sentence summaries (\`<= 220 chars\`), original source links, and publication dates **only** — no full-text reproduction, no unpublished candidates.
> - **Latest published date**: \`${meta.updated}\` · **Mirrored items**: \`${meta.items_count}\` (\`${meta.items_en}\` EN / \`${meta.items_zh}\` ZH original)

---

## 1. Latest Published Headlines (${recent.length})

Machine-readable exports: [\`data/news.json\`](./data/news.json) · [\`data/news.csv\`](./data/news.csv)

${renderRows(recent)}
${archiveBlock}
---

## 3. Verification & Local Development

\`\`\`bash
npm run verify    # run unit tests, red-line checks, and artifact consistency check
npm run sync      # pull latest published items from https://take.hk and regenerate
\`\`\`

---

## 4. TAKE.HK Open Data Ecosystem

- **AI Video Model Pricing Index**: [take-hk/ai-video-pricing-index](https://github.com/take-hk/ai-video-pricing-index) · [Live TAKE123](https://take.hk/en/take123/)
- **AI Film Festivals & Open Calls**: [take-hk/ai-film-festivals](https://github.com/take-hk/ai-film-festivals) · [Live Open Calls](https://take.hk/en/opportunities/)
- **TakeSet Node Canvas (BYOK, zero markup)**: [set.take.hk](https://set.take.hk/)
- **36-Lesson AI Filmmaking Academy**: [take.hk/en/academy/course/](https://take.hk/en/academy/course/)
- **Editorial Scope & Citation**: [\`METHODOLOGY.md\`](./METHODOLOGY.md) · [\`CITATION.cff\`](./CITATION.cff)

---

*Licensed under the [MIT License](./LICENSE). Headlines and single-sentence summaries point directly to each original publisher; all trademarks and full articles remain property of their respective owners.*
`;
}

export function generateArtifacts(rawItems, { sourceMode = 'public-shards', minItems = 1 } = {}) {
  const seen = new Set();
  const items = [];
  for (const r of rawItems || []) {
    const clean = sanitizeItem(r);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    items.push(clean);
  }
  items.sort((a, b) => b.published_date.localeCompare(a.published_date) || a.id.localeCompare(b.id));
  const sliced = items.slice(0, MAX_ITEMS);

  if (sliced.length < minItems) {
    throw new Error(`Refusing to overwrite with only ${sliced.length} valid news items (min=${minItems})`);
  }

  for (const it of sliced) {
    if (it.summary.length > MAX_SUMMARY_CHARS) {
      throw new Error(`Summary exceeded ${MAX_SUMMARY_CHARS} chars on item ${it.id}`);
    }
  }

  const updated = sliced[0].published_date;
  const itemsEn = sliced.filter((x) => x.lang === 'en').length;
  const itemsZh = sliced.length - itemsEn;

  const newsJson = JSON.stringify({
    schema: 'take-ai-video-news/v1',
    source: 'https://take.hk/en/news/',
    updated,
    count: sliced.length,
    note: 'Published headlines, one-sentence summaries (<=220 chars), original source URLs, and dates only. No full-text articles.',
    items: sliced,
  }, null, 2) + '\n';

  const csv = buildCsv(sliced);
  const hash16 = crypto.createHash('sha256').update(newsJson).digest('hex').slice(0, 16);

  const meta = {
    schema: 'take-ai-video-news-meta/v1',
    updated,
    source_mode: sourceMode,
    snapshot_sha256_16: hash16,
    items_count: sliced.length,
    items_en: itemsEn,
    items_zh: itemsZh,
  };

  const metaJson = JSON.stringify(meta, null, 2) + '\n';
  const readme = buildReadme(sliced, meta);

  const files = {
    'data/news.json': newsJson,
    'data/news.csv': csv,
    'data/snapshot-meta.json': metaJson,
    'README.md': readme,
  };

  assertRedLines(files);
  return { files, meta };
}

async function fetchLiveItems() {
  // 1. Primary: clean /api/news JSON endpoint if live
  const apiText = await fetchTextWithRetry(NEWS_API, { allow404: true, retries: 2 });
  if (apiText) {
    const payload = JSON.parse(apiText);
    if (Array.isArray(payload.items) && payload.items.length > 0) {
      return { rawItems: payload.items, sourceMode: 'api-news' };
    }
  }

  // 2. Fallback: public published news shards + public i18n dictionary already served to /en/news/
  const [dataParts, mapParts] = await Promise.all([
    Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fetchTextWithRetry(`${SITE_ORIGIN}/news/data-first-${i + 1}.txt`, { allow404: true, retries: 2 })
      )
    ),
    Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        fetchTextWithRetry(`${SITE_ORIGIN}/news/i18n-map-${i + 1}.js`, { allow404: true, retries: 2 })
      )
    ),
  ]);

  const joined = dataParts.filter(Boolean).join('');
  if (!joined) throw new Error('Failed to fetch published /news/data-first-*.txt shards');
  const outer = JSON.parse(joined);
  const shardJson = JSON.parse(zlib.gunzipSync(Buffer.from(outer.data, 'base64')).toString('utf8'));

  const i18nMap = {};
  for (const part of mapParts) {
    if (part) Object.assign(i18nMap, parseI18nShardJs(part));
  }

  const extracted = extractPublishedItemsFromShards(shardJson, i18nMap, MAX_ITEMS);
  return { rawItems: extracted, sourceMode: 'public-shards' };
}

function parseArgs(argv) {
  const opts = { check: false, fromDisk: false, out: ROOT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check') opts.check = true;
    else if (argv[i] === '--from-disk') opts.fromDisk = true;
    else if (argv[i] === '--out') opts.out = path.resolve(argv[++i]);
    else throw new Error(`Unknown flag: ${argv[i]}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let rawItems;
  let sourceMode = 'public-shards';

  if (opts.fromDisk || opts.check) {
    const diskNews = JSON.parse(fs.readFileSync(path.join(opts.out, 'data/news.json'), 'utf8'));
    const diskMeta = fs.existsSync(path.join(opts.out, 'data/snapshot-meta.json'))
      ? JSON.parse(fs.readFileSync(path.join(opts.out, 'data/snapshot-meta.json'), 'utf8'))
      : {};
    rawItems = diskNews.items;
    sourceMode = diskMeta.source_mode || 'public-shards';
  } else {
    ({ rawItems, sourceMode } = await fetchLiveItems());
  }

  const { files, meta } = generateArtifacts(rawItems, { sourceMode, minItems: 1 });
  const relPaths = Object.keys(files);

  if (opts.check) {
    const drifted = [];
    for (const rel of relPaths) {
      const full = path.join(opts.out, rel);
      const cur = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
      if (cur !== files[rel]) drifted.push(rel);
    }
    if (drifted.length) {
      console.error('DRIFT detected in:', drifted.join(', '));
      process.exit(1);
    }
    console.log(
      `OK: all ${relPaths.length} files match snapshot ${meta.snapshot_sha256_16} (updated ${meta.updated}, items=${meta.items_count}, en=${meta.items_en}, zh=${meta.items_zh})`
    );
    return;
  }

  fs.mkdirSync(path.join(opts.out, 'data'), { recursive: true });
  for (const rel of relPaths) {
    fs.writeFileSync(path.join(opts.out, rel), files[rel], 'utf8');
  }
  console.log(
    `Synced snapshot=${meta.snapshot_sha256_16} mode=${meta.source_mode} updated=${meta.updated} items=${meta.items_count} en=${meta.items_en} zh=${meta.items_zh}`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[sync] FAILED:', err.message || err);
    process.exit(1);
  });
}
