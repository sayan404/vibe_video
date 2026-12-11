# VV Pipeline (Research → Storyboard → Manim → Render → Critique → Iterate → Export)

An automated educational video generation pipeline powered by **Claude**. It transforms a topic string into a full Manim animation using a multi-agent workflow.

## Features

- **Research Agent**: Deconstructs topics into learning objectives.
- **Storyboard Agent**: Generates visual plans (frames, intent, voiceover).
- **Coding Agent**: Writes Manim (Python) code.
- **Render Engine**: Compiles code to video.
- **Critique & Repair Loop**:
  - **Critique Agent**: Watches the video to find visual/timing issues.
  - **Repair Agent**: Automatically fixes syntax/runtime errors during rendering.
  - **Iteration Agent**: Refines the animation code based on critique feedback.

## Prerequisites

1.  **Node.js** (v20.12+)
2.  **Postgres** (14+): a free Neon database works, or a local one in Docker
3.  **Python** (3.10+)
4.  **FFmpeg** (Required by Manim)
5.  **LaTeX** (Optional, but recommended for Manim text rendering)

## Setup

### 1. Install Dependencies

**Node.js:**
```bash
npm install
```

**Python:**
Create a virtual environment (recommended) and install Manim:
```bash
# Windows
python -m venv venv
.\venv\Scripts\activate
pip install manim

# Mac/Linux
python3 -m venv venv
source venv/bin/activate
pip install manim
```

### 2. Configure Environment

Copy the example file into the web app (Next.js loads env files from `apps/web`):
```bash
cp .env.example apps/web/.env
```

**Claude credentials** (one of):
```bash
ant auth login                 # browser sign-in, no key to manage
# or set ANTHROPIC_API_KEY in apps/web/.env
```

Optional settings in `apps/web/.env`:
```env
# VV_CLAUDE_MODEL_REPAIR=claude-opus-5-5  # per-phase model override (see .env.example)
# GEMINI_API_KEY=...                 # optional: storyboard sketch images (Claude can't generate images)
# DEEPGRAM_API_KEY=...               # voiceover
# PYTHON=python                      # point at your virtualenv's python if needed
```

**Models:** every text/code phase runs on Claude, matched to the task: only the "main brain" (Manim code generation) uses the expensive **Claude Opus 5.5**; research, storyboard, repair, critique, iteration and refinement use **Claude Sonnet 5.5** (half the price); per-frame snippets use **Claude Haiku 5.5**. Override any phase with `VV_CLAUDE_MODEL_<PHASE>`.

**Cost metering:** every Claude call and TTS request is logged with its token counts and cost to `runs/<runId>/usage.jsonl`. The run page shows the total in USD, INR and credits (3x cost), broken down by phase. Set `VV_USD_INR` to the current exchange rate. Claude reads images but not video, so the critique and refinement phases send still frames extracted from the render with FFmpeg.

**Render sandbox:** the Manim script is AI-generated, so every render and every ffmpeg/ffprobe step goes through `services/sandbox/runner.ts`.
- `VV_SANDBOX_MODE=local` (default) runs on your machine, which is fine for development.
- `VV_SANDBOX_MODE=docker` runs every job of a run in that run's own container, which is created once and reused: new code from the AI is picked up from the run folder, a stopped container is started again, and a new one is made only when the render image changes. Idle containers are stopped after 10 minutes and removed after 24 hours. The container has no network, no secrets, and capped CPU, memory and processes. The container has a read-only system, runs as a non-root user, and sees only that run's folder. Build the image once with `npm run sandbox:build` (needs Docker). See `.env.example` for the limits.

**Database and worker:** set `DATABASE_URL` in `apps/web/.env`. Runs, their steps and their history live in Postgres; the files each step produces stay in `runs/<id>/`. The tables are created automatically on first start (or run `npm run db:migrate`), and runs from before the database (`runs/*/state.json`) are imported once.

- The pipeline runs in a **worker** that starts inside the web server, so `npm run dev:web` is all you need. Clicking Generate only schedules work; you can close the tab, and the run continues.
- If the server crashes or restarts mid-run, the step it was on is retried by the next worker within about a minute, and finished steps are never redone.
- Network errors and rate limits are retried with backoff; a run stops before any step whose estimated cost would take its AI spend past `VV_RUN_MAX_USD`.
- To run the worker as its own process: `VV_WORKER_IN_WEB=0` for the web app, plus `npm run worker`.

## Running the App

### Start the Dashboard
```bash
npm run dev:web
```
Open [http://localhost:3000](http://localhost:3000).

### Studio (planned runs, recommended)
Open **Studio** (`/studio`), describe the lesson, pick board, class, subject, length and voice.
1. **Intake** (Haiku) turns the request into a brief; at most two questions, only if needed.
2. **Plan** (Opus) proposes 2-12 scenes, each with narration, visuals and a route
   (`scene.template` needs no generated code; `math`, `graph`, `diagram`, `code`, `3d`, `custom`
   are written by Sonnet). Code checks every plan (guardrails).
3. **You review**: edit titles, goals, narration and routes, reorder or delete scenes, ask for a
   different plan, or approve. The estimated AI cost is shown.
4. **Each scene is built on its own**: narration audio (its length sets the scene's length),
   code, a dry-run check (one automatic fix, helped by fixes that worked before), the render,
   and a visual check of two frames. A scene that still fails goes to the supervisor, which
   reroutes, simplifies, splits, renarrates, escalates to an Opus fix once, or keeps a degraded
   version; code validates its choice first.
5. Scenes are joined, captions burned in, optional final review, done. **Change something**
   afterwards and only the affected scenes are rebuilt.

Each video can be in **English, Hindi or Bengali**: the narration, captions and on-screen text
use that language (formulas stay in standard notation). Hindi and Bengali are voiced by Sarvam
Bulbul (`SARVAM_API_KEY`). Narration is voiced sentence by sentence, so captions change exactly
when each sentence starts and the scene's animations are timed to the sentences. After delivery,
**Record my voice** on a scene replaces its narration with your recording (only that scene is
rendered again; no AI cost).

While a video builds, the page updates live (server-sent events) and you can close the tab.
The finished video has a **Download** button (short-lived signed link) and **Share** (a public,
revocable `/s/<token>` page). Emails are sent only when a video is ready or failed; until login
exists they are written to `runs/_outbox/*.eml` (see `.env.example` for Gmail SMTP and Cloudflare R2).

**Login:** sign in with Google (Better Auth; see `.env.example` for `BETTER_AUTH_*` and
`GOOGLE_CLIENT_*`). Each run belongs to the account that made it. Until payments exist, each
account gets `VV_FREE_VIDEOS` free videos (default 2). Accounts in `VV_ADMIN_EMAILS` see every
run, including runs made before login, and are the only ones who can use the legacy pipeline.
Video emails go to the owner's Google address once SMTP is configured.

Older runs keep the legacy phase pipeline below.

### Generating a Video (legacy pipeline)
1.  Go to the dashboard.
2.  Enter a topic and pick the board, class and subject (Math or Physics, classes 6-12; CBSE, ICSE/ISC, WBBSE, WBCHSE). The chapter is optional.
3.  The pipeline runs these steps:
    - **Phase 1**: Research (within the class syllabus)
    - **Phase 2**: Storyboard; the narration is budgeted for the target length, and each frame lasts as long as its narration
    - **Phase 3.5**: Per-frame snippets (optional, `VV_SNIPPETS=off` skips it)
    - **Phase 3**: CodeGen, using the component library and the cached knowledge pack
    - **Phase 4**: Dry-run probe (lint, crashes, layout, timing), repair, then the final render at 720p30
    - **Phase 7**: Export and burned-in captions
    - **Phase 9**: Voiceover

### Tests and eval
- `npm test`: TypeScript unit tests. `npm run test:py`: component library, lint and probe tests (Python + Manim).
- `npm run e2e:studio`: end-to-end test of planned runs on the real database and renderer with a fake AI (free; about 2 minutes). Covers a question, plan edit, approval, a fix, a supervisor reroute, assembly, final review and a refinement.
- `npm run trial:studio -- --yes --max-usd 1.2`: one real Studio video from the command line (costs money; auto-approves the plan only if its estimate fits the cap).
- After changing `python/manim_renderer` (components, entrypoint) run `npm run sandbox:build`: docker mode renders with the copy baked into the image.
- `npm run eval -- --list` / `npm run eval -- --variant baseline`: the 5-prompt curriculum eval. Without `--yes` it only prints the plan and estimated cost; with `--yes` it runs real generations (costs money) and writes a report to `evals/results/`.

## Project Structure

- `apps/web`: Next.js frontend.
- `services/`: Core logic for each phase.
  - `llm/claude.ts`: Shared Claude client (streaming, adaptive thinking, refusal fallback).
  - `gemini/`: Research, CodeGen and refinement agents (folder name is historical; they call Claude).
  - `nanobanana/`: Storyboard agent.
  - `critique/`: Video analysis agent.
  - `iteration/`: Refinement & Repair agents.
  - `pipeline/`: The pipeline steps and the run API (`export.ts`).
  - `orchestrator/`: The graph engine: steps and their order (`graph.ts`), run state and queue in Postgres (`store.ts`), the worker with leases, retries and watchdog (`executor.ts`).
  - `db/`: Postgres connection and migrations.
  - `sandbox/`: Runs renders and ffmpeg (local, or in a per-run Docker container).
  - `curriculum/`: Boards, classes, subjects and the context block every AI step gets.
  - `knowledge/`: The scene authoring guide (cached system prompt for codegen, repair and refinement).
  - `eval/`: The curriculum eval set and runner.
- `python/manim_renderer/`: Render entrypoint (render and `--probe` modes) and `vv_components`, the tested component library, layout grid, `VVScene` frame timing, lint and dry-run probe.
- `runs/`: Output artifacts for every run (git-ignored).

## Troubleshooting

- **Manim Render Error**: Phase 4 probes and repairs the script before rendering. Check `runs/<id>/phase4.log.json` and the `phase4.probe.*.json` reports, or the dashboard status.
- **Formulas show as plain text locally**: LaTeX was not found or cannot convert to SVG (the probe tests a real compile). The docker sandbox always has LaTeX.
- **FFmpeg not found**: Ensure `ffmpeg` is in your system PATH.
