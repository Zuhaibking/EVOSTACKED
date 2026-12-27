# EvoStack

**Describe an idea. Three models compete on measured evidence. The build you pick ships with its own backend, database, and control center.**

You start with a sentence. EvoStack asks a few adaptive questions, turns the answers into a spec, and generates three live website directions in parallel. Each one runs in its own sandbox and is ranked on real measurements. You choose the winner. Launch gives that project an isolated database, a REST API, and an admin control center shaped to the business.

The path is **Discover → Compete → Measure → Launch**.

---

## What you can do

### 1. Discover

Start with a rough idea. EvoStack does not hand you a fixed questionnaire. Each round asks the two to four questions that would most change this build, and it never re-asks something you already answered or skipped.

Skipping a question means “decide for me.” Saying to just build ends discovery early. Otherwise discovery finishes when the spec is confirmed enough to build, or after a few answered rounds.

The live spec on the side holds the name, audience, features, data entities, workflows, integrations, public pages, brand, and constraints. That spec drives the websites, the database, and the control center.

Project types it recognizes: ecommerce, SaaS, restaurant, agency, booking, portfolio, events, education, nonprofit, marketplace, community, or custom.

### 2. Compete

Three design directions are generated at once, each with its own model and its own sandbox:

| Direction | Bias |
|---|---|
| Minimalist | Restraint, whitespace, one accent |
| Editorial | Typography, density, magazine rhythm |
| Vivid | Bold color, unexpected layout, motion |

OpenAI runs the first direction and is the fallback when another provider has no key. With `GOOGLE_GENERATIVE_AI_API_KEY` and `NVIDIA_API_KEY` set, Editorial and Vivid run on Gemini and NVIDIA NIM. A failed provider falls through to the next model in that slot instead of killing the candidate.

Sandboxes can be Next.js, Vue, Streamlit, Gradio, or a Python interpreter, chosen from the brief.

While a candidate is open you can preview it, inspect an element and edit it (with undo and redo), share a preview link, or download the project as a zip of the source, components, assets, config, and dependency manifest.

### 3. Measure

Each healthy candidate is benchmarked inside its own sandbox. The default burst is 60 requests. The board shows:

- cold start, p50 and p95 response time, achieved throughput
- error rate
- HTML, JavaScript, and CSS weight
- accessibility, SEO, and best-practice audits
- whether the project typechecked, how many repairs it needed, and runtime errors

Scores are relative to the other candidates in the run. Weight sliders (performance, reliability, quality, design) re-rank without generating again. A separate judge scores clarity, fit, and polish and can mark a Judge’s pick. You still choose which build to launch.

### 4. Launch

Launch builds a backend for the project you picked:

- a data model adapted from a preset for that business type (ecommerce, SaaS, restaurant, agency, booking, or a generic fallback)
- one SQLite database for that project, seeded so the dashboard is not empty
- workflows that can notify, set a field, adjust a number, or create a record when something is created, updated, or changes status
- a control center: overview, analytics, activity, workflows, and settings, plus a module per collection (table, kanban, or calendar)

A website form submission shows up in the dashboard as it happens. Kanban cards change status when you drag them, and move back if the save fails. The record drawer creates and edits rows and shows validation errors from the API.

The control center follows the spec. A store gets orders, customers, and analytics. A restaurant or clinic gets a calendar. A SaaS project gets subscriptions and revenue. Any collection can still be a table, a board, or a calendar.

---

## Quickstart

```bash
pnpm install
cp .env.template .env.local
pnpm dev
```

Open the site, sign in, and start from the landing page or `/app`.

Required:

- `E2B_API_KEY` — sandbox runtime ([e2b.dev](https://e2b.dev))
- `OPENAI_API_KEY` — discovery, generation, judging, and the blueprint
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY` — sign-in. Building a project requires a signed-in user.

Optional:

- `GOOGLE_GENERATIVE_AI_API_KEY` — Gemini candidates in the tournament
- `NVIDIA_API_KEY` — NVIDIA NIM candidate
- `MORPH_API_KEY` — apply a partial inspect edit. Without it, a revision is kept only when the model returns the whole file.
- `KV_REST_API_URL` / `KV_REST_API_TOKEN` — rate limiting
- `EVOSTACK_PLATFORM_DIR` — where per-project SQLite files live (default `./.data/platform`)

Screenshots of a real run are in [`docs/screenshots/README.md`](docs/screenshots/README.md). How the pieces fit is in [`PLAN.md`](PLAN.md). The stage map is in [`PHASES.md`](PHASES.md).

---

## License

Apache-2.0. Forked from [E2B Fragments](https://github.com/e2b-dev/fragments).
