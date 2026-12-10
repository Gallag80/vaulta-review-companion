# Vaulta Review Companion (prototype)

A Claude-powered companion for Vaulta applicants stuck in manual account review. Built for the AI PRD course, Exercise 2.
Spec: the Standard AI PRD "Review Companion" (12 sections, 15 evals).

**Synthetic data only.** Personas come from the Vaulta interviews; wait-time statistics come from Vaulta's
`data-weeks/2026-11-02/analytics/kyc_manual_reviews.csv` (1,759 cases, bundled as `data/historical_reviews.json`).
All names, addresses and document images are made up (`scripts/make_docs.py`).

## What it does (one flow, three screens)

| Screen | URL | What happens |
|---|---|---|
| 1. Status card | `/` | Applicant picks a persona and sees an honest status card. **Claude Job A** writes it from backend data: the wait range, days waited, next update time. |
| 2. Add a document + pre-check | `/` (Add document) | Applicant picks a sample photo. **Claude Job B** checks legibility, document type and name/address match in seconds: ready, fix, can't read, or wrong document. Up to 3 tries, then "send anyway". |
| 3. Reviewer view | `/reviewer` | The KYC reviewer sees the document with Claude's pre-check note, approves or rejects, and can mark the note wrong. |
| Analytics & evals | `/admin` | Events, pilot funnel, saved data, wait-range rule, and a button that runs the 15 PRD evals on the live backend. |

## Backend rules (server only)

1. **Never reveal the review reason (policy 4.4).** Claude never receives the case type, only "document can help" or "manual check only". Watchlist cases get no upload ask, and the upload API refuses them (403). A server filter blocks banned words before anything is shown.
2. **Wait range from data, not from Claude.** The 25th–75th percentile of review times for the same case type, decided in the last 7 days of data, in whole days. Recomputed hourly; older than 6 hours counts as stale ("no estimate yet"). Claude must copy the range exactly or the server shows a template card.
3. **Three tries, then send anyway.** A document reaches the reviewer only if the pre-check said "ready", or after 3 tries with "send anyway", and then the reviewer note says "unclear, check by hand".

If Claude is slow (over 8 s for the status card), down, returns broken JSON, or breaks a rule, the server shows a fixed template and logs `ai_fallback_shown`.

## Analytics events

`case_started`, `review_status_viewed`, `ai_status_generated`, `doc_upload_started`, `doc_precheck_result`, `doc_submitted`, `reviewer_marked_precheck_wrong`, `ai_fallback_shown`, `review_decided`. Stored in the `events` table and shown on `/admin`.

## Run locally

```bash
npm install
npm run dev:mock      # no API key needed; Claude answers are mocked
# or, with a key:
ANTHROPIC_API_KEY=... npm run dev
```

Open http://localhost:3000. With no `DATABASE_URL`, the app uses PGlite (Postgres in WebAssembly) in `.localdb/`.

## Deploy (Vercel + Neon Postgres)

1. Import this repository in Vercel (Framework preset: Other; no build command).
2. Storage tab → add a Neon Postgres database and connect it to the project (this sets `DATABASE_URL`).
3. Settings → Environment Variables: `ANTHROPIC_API_KEY` (required) and `ADMIN_KEY` (any password; protects the eval runner, which spends API credit).
4. Redeploy. Check `/api/health`: it should say `"db":"postgres"` and `"claude_key":true`.

Optional variables: `CLAUDE_MODEL` (default `claude-opus-5-5`), `STATUS_TIMEOUT_MS` (default 8000), `PRECHECK_TIMEOUT_MS` (default 30000), `CLAUDE_FALLBACKS=off` (turns off server-side refusal fallbacks).

The API key is read only on the server (`lib/claude.js`). It is never sent to the browser or stored in the repository.

## Code map

- `api/router.js`: the one serverless function behind `/api/*`
- `lib/rules.js`: business rules (case groups, wait range, banned words)
- `lib/claude.js`: the two Claude jobs, their prompts and output checks, and the eval judge
- `lib/service.js`: cases, uploads, reviewer actions, events
- `lib/evals.js`: the 15 eval cases from the PRD and the runner
- `lib/db.js`: Postgres or PGlite, schema and seed
- `scripts/dev-server.js`: local server only (Vercel does not use it)
- `public/`: the three pages (plain HTML/JS), sample documents in `public/docs/`
- `data/`: Vaulta review history (JSON) and the 5 pilot personas
