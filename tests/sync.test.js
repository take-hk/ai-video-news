'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

let mod;
async function load() {
  if (!mod) mod = await import('../scripts/sync.mjs');
  return mod;
}

describe('ai-video-news sync, 1-sentence cap & red-line guards', () => {
  it('enforces single-sentence summary cap (never full text) and strips internal scores', async () => {
    const { oneSentenceSummary } = await load();
    const multi = 'Runway launched Gen-4.5 updates for commercial filmmakers. Second sentence should be stripped. Third paragraph too.';
    assert.equal(oneSentenceSummary(multi), 'Runway launched Gen-4.5 updates for commercial filmmakers.');

    const abbrev = '作者发布 Seedance 2.6 测试《Time Assassin vs. Space Master》，细节更稳。';
    assert.equal(oneSentenceSummary(abbrev), abbrev);

    const withScore = 'PixVerse V7 ships multi-reference animation \u7cbe\u9009\u8d44\u8baf\u53c2\u8003\u520688。第二句不该出现。';
    const cleaned = oneSentenceSummary(withScore);
    assert.doesNotMatch(cleaned, /\u53c2\u8003\u5206/);
    assert.doesNotMatch(cleaned, /第二句/);
    assert.ok(cleaned.length <= 220);

    const veryLong = 'A'.repeat(400);
    assert.equal(oneSentenceSummary(veryLong).length, 220);
  });

  it('parses i18n shard JS without eval and extracts only published shard items', async () => {
    const { parseI18nShardJs, extractPublishedItemsFromShards } = await load();
    const map = parseI18nShardJs('window.__YK_MAP=Object.assign(window.__YK_MAP||{},{"测试标题":"Test English Headline","测试摘要。":"One-sentence English summary."});');
    assert.equal(map['测试标题'], 'Test English Headline');

    const shard = {
      index: {
        abc123: { id: 'abc123', t: '测试标题', s: '测试摘要。', src: 'X · @demo· 05:00\u7cbe\u9009\u8d44\u8baf\u53c2\u8003\u520688' },
        banned1: { id: 'banned1', t: '\u004c\u006f\u0074\u0075\u0073 内部\u5916\u8054', s: '敏感词条', src: 'internal' },
      },
      pages: {
        '/items/abc123': '<div>2026-12-19 <a href="https://take.hk/">home</a> <a href="https://example.org/post-1">orig</a></div>',
        '/items/banned1': '<div>2026-12-19 <a href="https://example.org/banned">orig</a></div>',
      },
    };
    const items = extractPublishedItemsFromShards(shard, map, 50);
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'abc123');
    assert.equal(items[0].title, 'Test English Headline');
    assert.equal(items[0].summary, 'One-sentence English summary.');
    assert.equal(items[0].lang, 'en');
    assert.equal(items[0].source_url, 'https://example.org/post-1');
    assert.equal(items[0].take_url, 'https://take.hk/items/abc123/');
  });

  it('generates deterministic artifacts and blocks all red-line patterns', async () => {
    const { generateArtifacts, assertRedLines } = await load();
    const sample = [
      {
        id: 'item01',
        published_date: '2026-12-19',
        title: 'Seedance 2.5 workflow benchmark',
        summary: 'Creators compare 15-second multi-reference shots across platforms.',
        lang: 'en',
        source_url: 'https://example.org/story-1',
        take_url: 'https://take.hk/items/item01/',
      },
    ];
    const a1 = generateArtifacts(sample);
    const a2 = generateArtifacts(sample);
    assert.equal(a1.files['README.md'], a2.files['README.md']);
    assert.match(a1.files['README.md'], /https:\/\/example\.org\/story-1/);
    assert.match(a1.files['README.md'], /https:\/\/take\.hk\/items\/item01\//);

    for (const bad of [
      { 'README.md': 'Email editor@example.com' },
      { 'data/news.json': '{"t":"\u83b2\u82b1"}' },
      { 'data/news.json': '{"t":"\u004c\u006f\u0074\u0075\u0073"}' },
      { 'data/news.json': '{"t":"\u5916\u8054"}' },
      { 'data/news.json': '{"t":"\u7cbe\u9009\u8d44\u8baf\u53c2\u8003\u520690"}' },
      { 'data/news.json': '{"t":"glider\u0039\u0039\u0039\u0039"}' },
      { 'README.md': 'ghp_1234567890abcdefghij123456' },
    ]) {
      assert.throws(() => assertRedLines(bad), /Red-line check failed/);
    }
  });
});
