# Editorial Scope & Methodology — AI Video News Mirror

This repository is a strict **headline-and-link public mirror** of already-published AI filmmaking news items from **[TAKE.HK](https://take.hk/en/news/)**.

## 1. Strict Public Mirror Boundaries

1. **Headlines + One-Sentence Summaries + Original Links Only**
   - Every entry carries only: `published_date`, `title`, a single-sentence `summary` (capped at `<= 220` characters), the original publisher `source_url`, and a backlink to `take.hk`.
   - **No full-text articles** are ever copied or stored here. Always read the original publisher's link for the full story.
2. **Published Items Only**
   - Sync pulls strictly from public published endpoints on `https://take.hk` (primary: `https://take.hk/api/news` when available; fallback: public published news shards already served to browsers at `https://take.hk/en/news/`).
   - No unpublished drafts, candidate queues, internal scores, emails, or monitoring/source lists are ever exported.
3. **English-First with Honest Labelling**
   - Where TAKE.HK's public translation dictionary provides an English headline and summary, both are surfaced directly; items not yet translated are clearly labelled `zh` (`Chinese original`).
4. **Fail-Closed Automated Checks**
   - Every sync runs automated red-line tests verifying zero leaked secrets, zero emails, zero internal scoring tokens, valid `https://` links, and deterministic output before committing.

## 2. Optional `/api/news` JSON Contract (Primary Mode)

When `https://take.hk/api/news` is enabled, `scripts/sync.mjs` reads it directly with this schema:

```json
{
  "schema": "take-api-news/v1",
  "updated": "2026-12-19",
  "items": [
    {
      "id": "unique-id",
      "published_date": "2026-12-19",
      "title": "English headline (or original)",
      "summary": "One-sentence factual summary (<= 220 chars).",
      "lang": "en",
      "source_url": "https://original-publisher.example/article",
      "take_url": "https://take.hk/items/unique-id/"
    }
  ]
}
```
