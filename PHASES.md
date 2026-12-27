# EvoStack — what ships today

This is the product map. Each stage below is already in the app. Read [`README.md`](README.md) for the user-facing description and [`PLAN.md`](PLAN.md) for the files behind it.

The product is four stages: **Discover → Compete → Measure → Launch**. A signed-in user can stop after any stage. Single-candidate preview, inspect, and download still work inside a run.

---

## Discover

A raw idea becomes a `ProjectSpec`.

- One structured model call per round, with a heuristic fallback if that call fails.
- Two to four questions a round. Known facts are not asked again. Skip means pick a sensible default.
- Discovery ends when the spec is confirmed enough, after a few answered rounds, or when the user says to just build.
- The spec names the project type, audience, features, entities, workflows, integrations, public pages, brand, and constraints.

**Where.** `lib/discovery/engine.ts`, `lib/discovery/heuristics.ts`, `lib/platform/types.ts`, `app/api/discovery/route.ts`.

---

## Compete

One spec becomes three live candidates.

- Directions are Minimalist, Editorial, and Vivid. Each slot has its own model lineup and falls back to the next configured model if a provider fails.
- Each candidate is generated, written into an E2B sandbox, and previewed.
- The user can inspect and edit the preview, undo and redo those edits, share a preview link, or download the sandbox as a zip.

**Where.** `lib/tournament.ts`, `app/api/tournament/route.ts`, `app/api/chat/route.ts`, `app/api/sandbox/route.ts`, `components/preview.tsx`, `app/api/download/route.ts`.

---

## Measure

Each healthy sandbox is benchmarked in place, then ranked.

- Default burst: 60 requests against the candidate’s own server.
- Recorded facts: cold start, p50, p95, throughput, error rate, page weight, accessibility, SEO, best-practice issues, typecheck, repairs, runtime errors.
- Performance is scored relative to the other candidates in the same run. Reliability and audit scores are absolute. Design comes from the judge (clarity, fit, polish) when a judge result exists.
- Weight sliders re-rank the board. The user picks the build to launch. The judge can badge a pick; it does not launch by itself.

**Where.** `lib/evidence/measure.ts`, `lib/evidence/score.ts`, `lib/evidence/types.ts`, `app/api/measure/route.ts`.

---

## Launch

The chosen project gets an isolated backend and a control center.

- A preset for the project type (ecommerce, SaaS, restaurant, agency, booking, or generic) is adapted to this spec. If that call fails, the preset is used as-is.
- One SQLite file per project, with a real table per collection, seed rows, settings, and an event log.
- Workflows run after create, update, or status change: notify, set a field, adjust a number, or create a record.
- The control center is generated from the blueprint: overview, analytics, activity, workflows, settings, and one module per collection (table, kanban, or calendar).
- Public website submissions are stored with source `website` and show up on the project stream.

**Where.** `lib/platform/blueprint.ts`, `lib/platform/presets.ts`, `lib/platform/db.ts`, `lib/platform/workflows.ts`, `app/api/p/[projectId]/`, `app/app/[projectId]/dashboard/page.tsx`.

---

## Rules for anyone changing this

1. Keep the four-stage flow. Do not replace it with a larger population, an evolution loop, or a cloud-deploy exporter.
2. Discovery, the three candidates, the evidence board, and launch are one run. A change to the spec shape has to stay valid for generation, measurement, and the blueprint.
3. Numbers on the evidence board come from the sandbox measurement. Do not fill in a score when a measurement failed.
4. Each launched project keeps its own SQLite file. Do not share one database across projects.
5. Sign-in is required to generate, measure, and launch. Keyless mode only renders the shell.
6. The Fragments sandbox path (`/api/chat`, `/api/sandbox`, templates, model routing) is what creates the previews. Extend it. Do not replace it with a new runner.
