# Ask the lighthouse — Portfolio Assistant Backend

Cloudflare Worker backend for **Ask the lighthouse**, the assistant on [vicennpacheco.github.io](https://vicennpacheco.github.io).

## Core design: the AI chooses, it never writes

For free-text questions, the Worker sends the visitor's question and a compact catalog of 38 pre-written, source-verified fact cards (`src/cards.json`) to Workers AI (`@cf/google/gemma-4-26b-a4b-it`) with `temperature: 0`, thinking disabled (`chat_template_kwargs: { enable_thinking: false }`), bounded completion tokens (`max_completion_tokens: 64`) and strict `json_schema` output restricting `ids` to the exact catalog enum (0 to 3 items) and `lang` to `"en"` or `"es"`.

The Worker validates every returned ID against `CARD_MAP`, ignores anything invalid or extra, and replies **only** with the pre-written card text and URLs from a fixed 7-link allowlist (`src/allowlist.js`). If no approved card matches, it returns a fixed fallback ("I don't have that written down" / "No tengo eso apuntado") with Vicente's email. **No model-generated prose ever leaves the server**, not even on errors.

## Why CORS is not authentication

The production configuration allows only the exact browser origin `https://vicennpacheco.github.io` (`ALLOWED_ORIGIN`), and `OPTIONS`/`POST` requests with any other `Origin` header are rejected with `403`. Localhost origins are only enabled in the separate `dev` Wrangler environment (`DEV_ALLOWED_ORIGINS`), which additionally rejects any non-localhost hostname.

**CORS does not authenticate callers.** Any non-browser HTTP client (`curl`, scripts, bots) can omit or forge the `Origin` header freely. This server therefore never relies on CORS for quota or abuse protection: every request—regardless of `Origin`—must pass strict payload validation, the kill switch, per-visitor rate limits (5/min and 30/day on IPv4 or IPv6 `/64` hashed with a daily rotating HMAC salt), and the atomic SQLite Durable Object global daily cap before Workers AI is called.

## Free-tier architecture and quota math

Every Cloudflare service used here is documented as included in the **Workers Free plan** (no credit card required; hitting a daily cap fails closed with an error instead of billing):

- **Workers Free:** 100,000 requests/day, 10 ms active CPU per invocation (waiting on Durable Object or Workers AI I/O does not count toward CPU time). ([Workers Limits](https://developers.cloudflare.com/workers/platform/limits/))
- **SQLite-backed Durable Objects (`QuotaGuard`):** included on Workers Free via `new_sqlite_classes` migration — 100,000 requests/day, 13,000 GB-s/day, 5M SQLite rows read/day, 100,000 SQLite rows written/day, 5 GB storage. ([Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/))
- **Workers AI Free allocation:** 10,000 Neurons/day (resets 00:00 UTC), 300 text-generation requests/min. ([Workers AI Pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), [Workers AI Limits](https://developers.cloudflare.com/workers-ai/platform/limits/))

### Model cost and global daily cap

Model: `@cf/google/gemma-4-26b-a4b-it` ([model catalog](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/)):

- Official pricing: **$0.10 / 1M input tokens** (9,091 neurons/M) and **$0.30 / 1M output tokens** (27,273 neurons/M), where 1,000 neurons = $0.011.
- Measured worst-case payload (38-card catalog + instructions + 300-char Spanish question + strict JSON schema): 5,173 message chars + 857 schema chars -> conservatively estimated at **2,160 input tokens** (~3 chars/token + 150 overhead tokens) and **64 output tokens** (`max_completion_tokens: 64`).
- Worst-case consumption per question: `2,160 × 9,091 / 1e6 + 64 × 27,273 / 1e6 = 19.64 + 1.75 =` **21.38 neurons/question** (typical ~13.9 neurons/question).
- Global daily cap (`DAILY_GLOBAL_LIMIT = 350`): worst-case `350 × 21.38 =` **7,483 neurons/day** (74.8% of the 10,000-neuron free cap, leaving a 2,517-neuron safety margin).
- If Workers AI hangs for 3.5 s or fails, the Worker sends the question once more and keeps the first answer. That retry can use neurons too, so the figure above holds for days without many retries. On the Free plan, going over the allocation stops the live answers until 00:00 UTC; it does not cost money.

## Results with the real model

Measured on 2026-12-30 through the Workers AI REST API, with the same prompt, schema and validation as the Worker:

- **60 questions written before seeing any result** (`evaluacion/preguntas.json`): 59/60 passed. The miss picked the right card but answered a Spanish question with typos in English.
- **30 extra questions written by a second AI model that reviewed the code** (`evaluacion/preguntas-director.json`): 27/30 matched exactly what was expected. Two answered "I don't have that written down" when a card existed, and one added a card that was not needed. None gave a false answer.
- Real use was about 10 neurons per question, below the worst case used to set the daily cap.

These are small, hand-written sets, so they do not prove how it behaves with every question.

## Authorship

The idea is Vicente Pacheco Aguilera's. AI agents wrote the code under his supervision.

## Project layout

- `src/cards.json` — 38 bilingual fact cards with exact sources (`sitio/index.html` or public GitHub README lines).
- `src/allowlist.js` — Fixed 7-URL allowlist and card selection helpers.
- `src/validation.js` — Content-Type check, streamed 1 KB body cap (independent of `Content-Length`), strict single-field JSON validation, Unicode NFC, control/BiDi/zero-width rejection.
- `src/security.js` — Exact origin matching, IPv6 `/64` normalization, HMAC-SHA256, security headers.
- `src/ai.js` — Shared prompt builder, strict JSON schema, Gemma 4 binding/REST response parser, timeout wrapper, neuron estimator (imported directly by `evaluacion/run-eval.mjs`).
- `src/limiter.js` — SQLite-backed `QuotaGuard` Durable Object (atomic `transactionSync` limits, daily rotating random salt, automatic + alarm-driven daily purge, in-memory exhausted-cap fast path).
- `src/index.js` — Worker entrypoint (`POST /ask`, `OPTIONS /ask`, kill switch, fail-closed quota reservation).
- `evaluacion/preguntas.json` & `evaluacion/run-eval.mjs` — 60 EN/ES evaluation questions and runner sharing `src/ai.js`.
- `SEGURIDAD.md` & `DESPLIEGUE.md` — Security threat matrix and deployment guide (in Spanish).

## Commands

```bash
npm test                                # Run all 37 Vitest + workerd/SQLite DO tests (offline, no CF login)
node scripts/verify-sources.mjs         # Check every figure, date and URL in cards.json against its source
npm run eval -- --dry-run               # Check prompt/schema size and eval loader without calling Cloudflare
npm run dev                             # Local dev server (dev env; Workers AI uses remote binding)
npm run deploy                          # Deploy production Worker (see DESPLIEGUE.md)
```

## License

[MIT](LICENSE)
