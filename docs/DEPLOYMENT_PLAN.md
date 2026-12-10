# Vibe Video: Deployment Plan

Status: plan only, nothing below is implemented yet.
**See `docs/HLD.md` for the current target architecture (orchestration, credits, async delivery, fault tolerance, free hosting); it supersedes sections 2-3 and the model notes here.**
Starting point: the codebase as of the Claude migration (per-task Claude models, API hardening, single-process run lock).

---

## 1. Why it can't be deployed as-is

| Constraint in today's code | Why it breaks in production |
|---|---|
| Pipeline runs inside the Next.js process (`startRunAll` fire-and-forget, `/refine` awaited in the request) | Jobs take 5–60+ min. A restart or deploy kills them; `/refine` holds an HTTP request open for up to 5 renders, so proxies time out. Serverless hosts (Vercel) cap execution time. |
| State in `runs/<id>/state.json`, artifacts referenced by **absolute paths** | No shared disk between instances; paths break when the app moves; read-modify-write races. |
| Run lock is an in-memory `Set` | Works for one process only. Two web/worker replicas = two pipelines on the same run. |
| AI-generated Python runs directly on the host (secrets are now stripped, but nothing else is isolated) | Arbitrary code execution: network access, filesystem access, CPU/memory exhaustion. |
| No auth, quotas or rate limits | Anyone with the URL can spend the Claude/Gemini/Deepgram budget. |
| Needs Python + Manim + Cairo/Pango + FFmpeg (+ LaTeX) | Not available on serverless runtimes; needs a container image. |
| Videos served by streaming local files | Doesn't scale; should come from object storage/CDN. |

---

## 2. Target architecture

```
              ┌──────────────┐  enqueue job   ┌──────────────────────┐
 Browser ───► │  web          │ ─────────────► │  Postgres             │
   ▲          │  Next.js UI + │ ◄───────────── │  runs, phases, jobs   │
   │          │  API (no AI,  │  read state    │  (pg-boss queue)      │
   │          │  no render)   │                └──────────┬───────────┘
   │          └──────┬───────┘                           │ claim job
   │ signed URL      │ signed URL                  ┌──────▼───────────────────┐
   │                 ▼                             │  worker (N replicas)      │
   │          ┌──────────────┐  upload artifacts   │  Node pipeline + Claude   │
   └───────── │ Object store │ ◄────────────────── │  calls; spawns renders ─┐ │
              │ (S3 / R2)    │                     └─────────────────────────┼─┘
              └──────────────┘                     ┌─────────────────────────▼─┐
                                                   │ render sandbox (per job)  │
                                                   │ Python+Manim+FFmpeg+TeX   │
                                                   │ no network, no secrets,   │
                                                   │ CPU/mem/time limits       │
                                                   └───────────────────────────┘
```

| Component | Choice | Notes |
|---|---|---|
| Web | Next.js (`output: "standalone"`) in a container | Stateless; scale horizontally. |
| Database | Postgres 16 | Run state, phase status, artifact keys, usage/cost, users. |
| Queue | **pg-boss** (Postgres-backed) | No Redis to run; `singletonKey = runId` replaces the in-memory lock; retries, expiry, dead-lettering built in. |
| Worker | Node 22 + Python 3.12 + Manim + FFmpeg + TeX Live (minimal) | Runs the phases; concurrency 1–2 per worker (renders are CPU-bound). |
| Render sandbox | Separate process isolation (see §4) | The only place AI-written code executes. |
| Object storage | Cloudflare R2 (no egress fees) or S3 | Videos, images, scripts, JSON artifacts. |
| Auth | Auth.js (email/GitHub) or Clerk | Runs owned by users. |
| Secrets | Host platform secret store | `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPGRAM_API_KEY`, `DATABASE_URL`, storage keys. |

---

## 3. Hosting options

| Option | Setup | Monthly cost (rough, infra only) | When |
|---|---|---|---|
| **A. Single VM + docker compose** (Hetzner / DigitalOcean / EC2, 8 vCPU / 16 GB) with Caddy for HTTPS; Postgres in compose; R2 for files | Simplest; one box | ~$40–90 VM + ~$0–5 R2 | **Recommended for private beta** |
| B. Managed split: web on Vercel, worker on Railway/Fly.io, Postgres on Neon/Supabase, R2 | More moving parts, less ops | ~$50–150 | Public launch / when you don't want to run a VM |
| C. Containers on a cloud (Cloud Run / ECS) + per-job render containers (Cloud Run Jobs / Fargate tasks) | Strongest isolation, autoscaling | Usage-based | Scale-out later |

The architecture is identical for A/B/C: only where the containers run changes. Start with A, move to B/C without code changes.

AI cost (Claude/Gemini/Deepgram) is per video and dominates infra cost. Codegen runs on Claude Opus 5.5 ($4/$20 per MTok), the rest on Sonnet 5.5 ($2/$10) and Haiku 5.5 ($0.10/$0.50); Fable models are not used. **Measure real cost per video** from the token usage the Claude helper already logs before setting user quotas.

---

## 4. Code changes required

### 4.1 Persistence: replace `state.json` (largest change)
- Add a DB layer (Drizzle or Prisma). Tables:
  - `users(id, email, created_at, plan, monthly_budget_usd)`
  - `runs(id uuid pk, user_id, input jsonb, created_at, status)`
  - `phases(run_id, phase, status, started_at, finished_at, error jsonb, attempt)`
  - `artifacts(run_id, key, storage_key, content_type, bytes, created_at)`
  - `llm_usage(run_id, task, model, input_tokens, output_tokens, cost_usd, created_at)`
- `services/pipeline/export.ts`: swap `loadRunState` / `saveRunState` / `setPhase` / `writeArtifact*` for repository functions. **Keep the function signatures** so phase code changes little.
- Artifacts are stored as **keys relative to the run** (`phase3.manim.py`), never absolute paths. Phase code works in a per-job temp dir, then uploads outputs.

### 4.2 Job queue + worker process
- New `services/worker/index.ts`: starts pg-boss, registers handlers `run-all`, `run-phase`, `refine`.
- API routes become enqueue-only and return `202 { jobId }`:
  - `POST /api/runs/:id/runAll`, `POST /api/runs/:id/phase/:phase`, `POST /api/runs/:id/refine` (today `/refine` blocks for minutes).
- Per-run exclusivity: `singletonKey: runId` replaces the in-memory `activeRuns` set; `getRunState`'s orphan recovery is replaced by pg-boss job expiry plus a worker heartbeat.
- UI: the editor polls run status after `refine` (the project page already polls every 4 s while busy). Optional: Server-Sent Events later.

### 4.3 Render sandbox (security, must-have before public access)
- Run `render_entrypoint.py` in an isolated environment:
  - **No network** (unshared net namespace / `--network none`).
  - No secrets in env (already done: `buildRenderEnv`).
  - Read-only filesystem except a per-job scratch dir.
  - Limits: CPU (e.g. 2 cores), memory (2–4 GB), wall time (10 min), max output size.
  - Non-root user.
- Implementation by host: option A uses `nsjail` or `bubblewrap` inside the worker container (no Docker socket needed); option C uses one ephemeral container/job per render.
- Static pre-check before rendering (cheap defense in depth): reject scripts importing `os`, `subprocess`, `socket`, `shutil`, `ctypes`, `importlib`, or calling `open`/`eval`/`exec`/`__import__`, then send the rejection to the repair loop as an error.

### 4.4 Storage
- `ArtifactStore` interface with two implementations: `LocalArtifactStore` (dev, current behavior) and `S3ArtifactStore` (prod, `@aws-sdk/client-s3`, works with R2).
- `/api/runs/:id/video` returns a 302 to a short-lived **signed URL** (range requests and caching handled by the CDN).
- Lifecycle rule: delete intermediate artifacts (repair attempts, Manim partial files) after N days; keep finals.

### 4.5 Containers
- `apps/web/Dockerfile`: `node:22-slim`, multi-stage, Next `output: "standalone"` (`outputFileTracingRoot` is already set).
- `services/worker/Dockerfile`: based on `manimcommunity/manim` (Python + Manim + Cairo/Pango + FFmpeg) plus Node 22 plus a minimal TeX Live; pinned `requirements.txt` (manim version).
- `docker-compose.yml`: web, worker, postgres, caddy; `.env` from the secret store.
- With LaTeX in the image: **remove `normalizeToNoTex`** and the "no MathTex" prompt rules so equations render properly (big quality win for math topics).

### 4.6 Auth, quotas, abuse protection
- Auth.js middleware on all pages and `/api/*`; every query scoped by `user_id`.
- Quotas: runs/day per user, refinements/run, and a **monthly USD cap** computed from `llm_usage` (the Claude helper already returns token usage; persist it).
- Rate limit API routes (per user + per IP).
- Input limits: topic length, refine prompt length (2,000 chars already enforced), duration cap.
- Hard caps on loops: repair ≤ 10, iteration ≤ 5, refinement ≤ 5 (present today; make them config).

### 4.7 Config and env
- Validate env at startup with a zod schema (fail fast on a missing `ANTHROPIC_API_KEY` / `DATABASE_URL`).
- Note: Fable / Mythos models are blocked in code (`resolveModel` falls back to Opus 5.5 if one is configured).

### 4.8 Observability
- Structured logs (pino) with `runId`, `phase`, `jobId`; replace `console.log` dumps of whole scripts.
- Sentry (web + worker).
- Metrics per run: duration per phase, render attempts, tokens and cost per task; a simple admin page listing failed runs.
- Health endpoints: `/api/health` (web), worker heartbeat row.

### 4.9 CI/CD
- GitHub Actions: typecheck (root + web), `next build`, build both images, **smoke test** = render a fixed sample Manim script in the worker image (catches missing system deps without AI calls).
- Deploy on merge to `main` (option A: SSH + `docker compose pull && up -d`; option B/C: platform deploy).
- DB migrations run as a release step.

---

## 5. Milestones

| # | Milestone | Main work | Est. (1 dev) | Exit criteria |
|---|---|---|---|---|
| 0 | Baseline | Commit current fixes + the 3 untracked routes; add Claude credentials; run 2–3 topics end to end; record cost/video | 0.5 day | A full video generates locally on Claude; cost per video known |
| 1 | Containerize | Worker + web Dockerfiles, compose, pinned Python deps, TeX in image, remove `normalizeToNoTex`, CI build + render smoke test | 2 days | `docker compose up` generates a video with no host installs |
| 2 | Durable state + queue | Postgres schema, repository layer in `export.ts`, pg-boss worker, enqueue-only routes, async refine | 3–4 days | Restarting web/worker mid-run loses nothing; two workers never process the same run |
| 3 | Object storage | `ArtifactStore`, S3/R2 upload, signed video URLs, lifecycle cleanup | 1–1.5 days | No pipeline file read depends on a local absolute path |
| 4 | Security | Render sandbox, static script pre-check, auth, per-user scoping, quotas, rate limits, env validation | 3 days | Penetration checklist below passes; unauthenticated requests are rejected |
| 5 | Ops + launch | Sentry, structured logs, cost tracking, health checks, backups, domain + TLS, deploy pipeline | 1.5–2 days | Private beta live; alerts fire on failures |

**Total: about 2.5–3 weeks** for one developer. Milestones 0–2 plus auth from 4 are the minimum for an invite-only beta.

### Security checklist (gate for milestone 4)
- [ ] A generated script that tries `urllib`/`socket` cannot reach the network.
- [ ] A script cannot read env vars containing secrets or files outside its scratch dir.
- [ ] An infinite loop / memory bomb is killed by limits and reported as a render error.
- [ ] Every API route rejects unauthenticated access and other users' run IDs.
- [ ] Per-user monthly cost cap stops new runs when exceeded.

---

## 6. Decisions needed from you

1. **Audience at launch:** invite-only beta or public sign-up? (Public requires all of milestone 4 first.)
2. **Hosting:** option A (single VM, cheapest/simplest) or B (managed services)? Any cloud already in use?
3. **Budget:** acceptable AI cost per video and per user per month (sets quota defaults and credit pack prices).
4. **Storage provider:** Cloudflare R2 (recommended) or AWS S3?
5. **Auth provider:** Auth.js (self-hosted, free) or Clerk (hosted, faster to set up)?
6. **Domain name** for the app.
7. **Keep Gemini sketch images?** They need a second provider key and add cost per frame; dropping them simplifies deployment.
