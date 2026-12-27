# EvoStack — how it is built

This describes the system that is in the repo now. The user-facing version is [`README.md`](README.md). The stage map is [`PHASES.md`](PHASES.md).

EvoStack is a Next.js app. It inherited the Fragments loop (prompt → structured code → E2B sandbox URL) and added adaptive discovery, a three-candidate tournament, in-sandbox measurement, and a per-project SQLite backend with a generated control center.

---

## Flow

```
Landing or /app
    │
    ▼
Discovery                          POST /api/discovery
    idea + answers → ProjectSpec + next questions + brief
    │
    ▼
Tournament                         POST /api/tournament
    three directions in parallel
    each: generate → sandbox → preview URL
    │
    ├─ inspect / edit / undo          /api/inspect, /api/morph-chat
    ├─ share a preview link           publish action
    └─ download zip                   POST /api/download
    │
    ▼
Evidence                           POST /api/measure
    bench inside the sandbox → metrics → weighted rank
    user picks a winner
    │
    ▼
Launch                             POST /api/p/:projectId/provision
    spec → blueprint → one SQLite file → control center
    website writes                    /api/p/:projectId/records, /events, /stream
```

Sign-in (Clerk) is required on the generation, sandbox, measurement, and platform routes.

---

## Discovery

`lib/discovery/engine.ts` sends the idea, the current spec, and prior answers to one structured call (`gpt-4.1`). The response is a full `ProjectSpec`, what is already known, what is still assumed, a completeness score, whether to stop, the next questions, and a generation brief.

`lib/discovery/heuristics.ts` is the fallback when that call fails, and it enforces the stop rules: enough of the spec is confirmed, several rounds are answered, or the user says to build.

`ProjectSpec` lives in `lib/platform/types.ts`. Project types are ecommerce, saas, restaurant, agency, booking, portfolio, events, education, nonprofit, marketplace, community, and custom.

---

## Tournament

`lib/tournament.ts` defines the three directions and their model lineups.

| Id | Label | First model | Fallbacks |
|---|---|---|---|
| `minimal` | Minimalist | GPT-4.1 | — |
| `rich` | Editorial | Gemini 3 Flash | GPT-4.1 |
| `playful` | Vivid | Gemini 3.1 Flash-Lite | MiniMax M3.1 Flash, then GPT-4.1 |

A slot is used only when its provider key is set (`OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `NVIDIA_API_KEY`). Otherwise the next entry in that slot runs.

The judge prefers GPT-5 mini, then GPT-4o mini, then GPT-4.1, and it retries once. Judge output is clarity, fit, and polish. It is a badge and the design portion of the score, not the launch decision.

Generation still goes through `app/api/chat/route.ts` (`streamObject` + the fragment schema). `app/api/sandbox/route.ts` creates the E2B sandbox, installs extra npm packages, and writes the files. Templates are the Fragments set: Next.js, Vue, Streamlit, Gradio, and the Python interpreter (`lib/templates.ts`).

`app/api/download/route.ts` walks the sandbox filesystem and returns a zip of the project that can be run outside EvoStack. It skips `node_modules`, build output, and preview-only helpers.

---

## Evidence

`lib/evidence/measure.ts` copies a small benchmark into the sandbox and runs it against that sandbox’s own server. The default budget is 45 seconds and the default burst is 60 requests at concurrency 6. It records cold start, p50, p95, throughput, error rate, and asset sizes, then audits the saved HTML for accessibility, SEO, and best-practice issues. A failed run returns whatever was measured plus notes. It does not invent numbers.

`lib/evidence/score.ts` turns those facts into a 0–100 score:

- **performance** (default weight 30) — relative to the other candidates in the run
- **reliability** (30) — error rate, typecheck, repairs, runtime errors
- **quality** (20) — the three audits
- **design** (20) — the judge, when a judge result exists

A part that nobody in the run has data for is dropped and its weight is spread across the parts that do. The client sliders pass a different `EvidenceWeights` and re-rank locally.

---

## Platform

`lib/platform/presets.ts` holds a complete blueprint and seed for ecommerce, SaaS, restaurant, agency, booking, and a generic fallback. Marketplace maps to ecommerce, community to SaaS, portfolio to agency, and events or education to booking. Anything else uses generic.

`lib/platform/blueprint.ts` asks `gpt-4.1` to adapt that preset to the spec and the generated files, then normalizes keys, references, and caps. Any failure returns the normalized preset and its seed.

`lib/platform/db.ts` stores one SQLite file per project at `.data/platform/<projectId>.sqlite` (override with `EVOSTACK_PLATFORM_DIR`), using `node:sqlite`. Internal tables are `_meta`, `_events`, `_settings`, and `_workflows`. Each blueprint collection is a real table. Values are bound; identifiers are checked and quoted.

`lib/platform/workflows.ts` runs after create, update, or status change. Actions are `notify`, `set_field`, `adjust_number`, and `create_record`. Cascades stop at a depth of 3 and a per-trigger action budget. A workflow error is logged and does not fail the request.

`lib/platform/validate.ts` checks records before write. The dashboard record drawer shows those errors. Kanban drags write the status field and revert the card if the write fails.

Public website posts hit the same record API with source `website`. `app/api/p/[projectId]/stream/route.ts` is the live feed the control center reads.

Provision is `POST /api/p/:projectId/provision`. An existing backend is returned as-is unless `?force=1`. The same user provisioning the same project concurrently shares one in-flight job.

The control center UI is `app/app/[projectId]/dashboard/page.tsx`.

---

## Auth, limits, and local data

- Clerk: both `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. Without them the shell renders and project routes refuse work.
- Rate limiting uses Upstash KV when `KV_REST_API_URL` and `KV_REST_API_TOKEN` are set (`lib/ratelimit.ts`).
- Platform databases are local files. They are not the Vercel KV store.
- `MORPH_API_KEY` enables `lib/morph.ts` for partial inspect edits. Without it, `app/api/inspect/route.ts` keeps an edit only when the model returns the whole file.

---

## What this system does not do

It does not spawn a large population, evolve winners across generations, load-test at hundreds of requests per second, or emit Terraform or a cloud deploy. Sharing a candidate publishes a preview link. Downloading a candidate gives the generated project files. The launched product’s ongoing data lives in that project’s SQLite file and control center.
