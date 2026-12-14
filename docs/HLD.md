# Vibe Video: High-Level Design (fault-tolerant, credit-based, async, AI-routed)

Status: milestones 1-4 are built (models + metering, render sandbox, database + graph engine, quality foundation); the rest is design (section 10).
This document supersedes the hosting, model and architecture sections of `DEPLOYMENT_PLAN.md`. That file's code-change checklist and security checklist still apply.

Product focus: **AI explainer videos for school students, starting with Math and Physics for classes 6-12 on the CBSE, ICSE and West Bengal boards** (WBBSE for classes 6-10, WBCHSE for 11-12). Chemistry comes next, then Biology and classes 1-5 (they need an illustrated visual style).

Goals:

1. **Fault tolerant.** No single crash, restart, API outage or bad render loses a paid job or a user's credits.
2. **Credits.**
   - Every user gets **one free video**. After that, videos are paid with credits bought through Razorpay.
   - Every generation is charged at **3x the actual AI cost**.
3. **Fire and forget.** The user clicks *Generate* and can close the tab. The finished video arrives by email. If they keep the tab open, they watch it being built and get it there.
4. **AI-routed orchestration, not a rigid pipeline.**
   - An AI planner builds an *execution graph* for each prompt from a registry of capabilities (routes).
   - Code executes the graph durably.
   - An AI supervisor re-plans parts of the graph when something unexpected happens.
   - Code enforces the guardrails: budget, allowed actions and limits.
5. **Runs on free infrastructure.** One Oracle Always Free ARM server plus free tiers. The only real cost is AI usage, and credits pay for it with margin.

### Decisions recorded

| Topic | Decision |
|---|---|
| Product focus | **School education only: Math + Physics, classes 6-12.** Boards: **CBSE, ICSE, West Bengal (WBBSE / WBCHSE)**. Every video is planned for a board, class, subject and chapter |
| Voice | **Optional, after the video is made**, as its own step: choose a language, then an AI voice or the user's own recorded voice (section 5, "Voice and languages"). Free videos have no voice, only on-screen captions |
| Payments | **Razorpay** (UPI, cards, netbanking) |
| Pricing | Credits charged = **3 × actual AI cost** (Claude tokens + TTS), metered per call. **Prices exclude 18% GST**, which is added at checkout |
| Free tier | **1 free video** (60 s, 720p, watermark, **no voice: captions only**). **Watch in the app only: no download, no share link.** After that the user must buy credits |
| Paid limits | 5 min, 1080p, no watermark, 3 runs at once, download + share link |
| Retention | **Unlimited** for final videos (free and paid) |
| Plan review | **Yes.** Users see, edit and approve the scene plan before the build is charged |
| Email | **Gmail SMTP** from the owner's Gmail account (app password, about 500 emails/day, no branding). Swappable for Resend or SES on a custom domain later |
| Gemini sketches | **Dropped** (section 3.7) |
| Evaluation set | **4-5 prompts** (section 3.5) |
| Orchestration | **AI-planned, route-based execution graph** with an event-driven supervisor (section 3) |
| Planning charge | **Charged even if the plan is discarded** (3x the planning AI cost, about ₹2-10). The free video includes planning + up to 3 regenerations |

---

## 1. System context

```mermaid
flowchart LR
    U["User (browser)"] -->|HTTPS| CF["Cloudflare<br/>DNS + Tunnel + WAF + Turnstile"]
    CF --> APP["Vibe Video platform<br/>(one Oracle ARM VM)"]
    APP -->|LLM calls| ANT["Anthropic API<br/>(Claude Haiku / Sonnet / Opus)"]
    APP -->|TTS with word timings| DG["Deepgram"]
    APP -->|store videos| R2["Cloudflare R2<br/>(object storage)"]
    APP -->|SMTP| MAIL["Gmail SMTP"]
    RZP["Razorpay"] -->|signed webhooks| CF
    U -->|Razorpay Checkout| RZP
    U -->|short-lived signed stream / download| R2
    APP -->|errors| SEN["Sentry (free tier)"]
```

---

## 2. Container / deployment view

All services run under docker compose on one server: Oracle Always Free Ampere A1 with 4 OCPU and 24 GB RAM. Every service has CPU and memory limits and `restart: unless-stopped`.

```mermaid
flowchart TB
    subgraph VM["Oracle A1 VM (4 OCPU / 24 GB) - docker compose"]
        direction TB
        TUN["cloudflared<br/>(tunnel, no open ports)"]
        WEB["web<br/>Next.js: UI + API + SSE + Razorpay webhooks<br/>1 CPU / 1.5 GB, stateless"]
        ORCH["orchestrator-worker<br/>Node: graph executor, planner + supervisor calls,<br/>route handlers, credit metering<br/>1 CPU / 2 GB"]
        MAILW["notifier<br/>(outbox -> Gmail SMTP)<br/>0.25 CPU / 256 MB"]
        PG[("Postgres 16<br/>app data + step queue + graphs<br/>+ credit ledger + fix memory<br/>0.75 CPU / 3 GB")]
        PROXY["docker-socket-proxy<br/>(create / start / wait / rm only)"]
        subgraph SANDBOX["Per-step render containers (ephemeral)"]
            R1["render 1<br/>python + manim + ffmpeg + TeX<br/>+ component library<br/>--network none, 1.5 CPU / 6 GB,<br/>pids 256, read-only, non-root, timeout"]
            R2b["render 2 (same limits)"]
        end
        DISK[("Local disk<br/>job scratch + render cache")]
        BK["backup cron<br/>pg_dump + WAL -> R2"]
    end

    TUN --> WEB
    WEB <--> PG
    ORCH <--> PG
    MAILW <--> PG
    ORCH -->|fixed-template docker run| PROXY --> SANDBOX
    SANDBOX <-->|job dir mount only| DISK
    ORCH <--> DISK
    ORCH -->|upload final| R2X["R2"]
    BK --> R2X
```

**Placement rules**

| Runs where | What |
|---|---|
| `web` | Login, credit balance, Razorpay order creation and webhooks, plan review/edit, create run, SSE progress, signed links. **Never** runs AI calls or renders. |
| `orchestrator-worker` | Graph executor, all Claude and Deepgram calls, credit metering. Holds the API keys. **Never** executes generated code. |
| Render container | Everything that executes or processes AI-made code or media: lint and import check, layout probe, Manim preview and final render, FFmpeg concat, watermark and audio merge, frame extraction. No network, no secrets, hard limits, deleted after each step. |
| `notifier` | Reads the notification outbox and sends emails through Gmail SMTP, with retries and the daily quota respected. |

**Capacity on the free server:** 2 render slots at 1.5 CPU / 6 GB each, plus about 1 CPU for everything else. More jobs wait in the queue; they are never dropped. Paid users go into a higher-priority queue than free users.

---

## 3. AI orchestration: AI-planned, route-based, event-driven

### 3.1 Problems with today's pipeline

- **Rigid.** Every prompt goes through the same fixed phases, whether the topic is a proof, a chart, a code walkthrough or a story.
- **All or nothing.** One script and one render. One broken scene fails everything.
- **Everything written from scratch.** Most output tokens, and the most API mistakes.
- **Blind.** The code writer never sees its own output.
- **No user checkpoint.** A misunderstood prompt is only discovered after paying for the full render.
- **Audio drifts.** Narration is bolted on at the end, so timing drifts.
- **No learning, no budget, no crash recovery.**

### 3.2 The model: planner, execution graph, executor, supervisor, guardrails

> Full technical detail: [`ORCHESTRATION.md`](ORCHESTRATION.md).

Neither a fixed step list nor an open-ended agent loop. **The AI decides the path; code makes that path durable, bounded and safe.**

```mermaid
flowchart LR
    REG[("Capability registry<br/>routes: schemas, model, cost,<br/>timeout, sandbox needs")]
    PL["Planner - Opus 5.5<br/>reads the brief, picks routes,<br/>emits an execution graph"]
    GR["Guardrails (code)<br/>validate every graph and patch:<br/>allowed routes, budget, size, limits"]
    G[("Execution graph<br/>versioned in Postgres")]
    EX["Executor (code)<br/>runs ready nodes as durable jobs,<br/>parallel by resource class"]
    W["Route handlers<br/>+ render sandbox"]
    EV["Events<br/>node done / failed / QA issues /<br/>budget low / user edit"]
    DH["Default handlers (code)<br/>retry, schedule next, first fix"]
    SUP["Supervisor - Sonnet 5.5<br/>called only on exceptions,<br/>returns a graph patch"]

    REG --> PL
    PL -->|"proposed graph"| GR
    GR -->|"accepted"| G
    G --> EX --> W --> EV
    EV --> DH --> G
    EV -->|"exceptions only"| SUP
    REG --> SUP
    SUP -->|"graph patch"| GR
```

- **Capability registry.** Every route is a registered capability, with:
  - Input and output schemas (zod).
  - Model and effort.
  - Cost estimate, timeout and retry policy.
  - Whether it needs the sandbox, and which checks it must pass.

  The AI can only compose routes that exist in the registry. It can't invent steps or run arbitrary actions.
- **Planner (Opus, once per run).**
  - Turns the brief into scene specs, plus a **graph** of which routes build each scene and in what order.
  - Different topics get different graphs: a proof might use `scene.math` and `scene.diagram`, an algorithm `scene.code`, a short 30-second explainer only `scene.template`.
  - It can also skip what isn't needed. For example, a factual topic gets a `research` node, and a simple one doesn't.
- **Executor (code).** Runs every node whose inputs are ready, claimed straight from the `nodes` table, in parallel, limited by resource class (LLM slots versus render slots).
- **Default handlers (code, no AI).** Handle the normal cases cheaply:
  - Success: schedule the dependent nodes.
  - Network error: retry.
  - First lint failure: run `fix`.
- **Supervisor (Sonnet, event-driven).**
  - Called **only** on exceptions:
    - A second failure on the same scene.
    - QA finds a meaning problem.
    - The budget is running low.
    - Narration is longer than the time limit.
    - The user asks for a refinement.
  - It returns a **graph patch** (structured output) from a fixed set of actions:

    | Action | Example |
    |---|---|
    | `reroute_scene` | Scene 3 keeps failing in `scene.custom`: rebuild it with `scene.template` (`EquationSteps`) |
    | `split_scene` | One overloaded scene becomes two simpler ones |
    | `simplify_scene` | Fewer elements or a slower pace |
    | `escalate_fix` | One Opus `fix.expert` attempt |
    | `renarrate_scene` | Narration and visuals disagree: rewrite this scene's narration and its TTS |
    | `accept_degraded` | Ship the last rendered version and record a partial refund |
    | `ask_user` | Pause and ask a question (in the app or by email) |
    | `skip_node` | Drop an optional node, such as final QA, when the budget is tight |

  - It is **not** a long-running loop. It is a short call that returns a decision. The graph state lives in Postgres, so crashes don't lose its reasoning.
- **Guardrails (code)** validate every graph and patch before it is applied:
  - Only registered routes and allowed actions.
  - At most about 60 nodes per run, 3 patches per scene and 10 supervisor calls per run.
  - Every node must fit the remaining budget.
  - Scenes the user approved can't be dropped or materially changed without `ask_user`.
  - Every patch is logged, and the full decision trace is visible on the admin page.

### 3.3 Capability registry (initial routes)

| Route | What it does | Model | Sandbox |
|---|---|---|---|
| `intake` | Messy prompt → structured brief (topic, audience, level, language, length, must-cover points). Asks up to 2 questions if vague | Haiku 5.5 | - |
| `research` (optional) | Fact notes for technical or factual topics | Sonnet 5.5 | - |
| `plan` | Scene specs + execution graph + style module + credit estimate | **Opus 5.5** | - |
| `user_review` | Pauses the graph until the user edits and approves the scene cards | human | - |
| `narrate` | TTS per scene; returns real duration + word timings | Deepgram | - |
| `scene.template` | Builds a scene from library components with **no LLM** | - | yes |
| `scene.custom` | General Manim scene: components + custom code | Sonnet 5.5 | yes |
| `scene.math` | Equation-heavy (LaTeX, step-by-step transforms) | Sonnet 5.5 + math pack | yes |
| `scene.graph` | Function plots, charts, data | Sonnet 5.5 + plotting pack | yes |
| `scene.diagram` | Flowcharts, processes, architecture | Sonnet 5.5 | yes |
| `scene.code` | Code walkthrough with highlighted steps | Sonnet 5.5 | yes |
| `scene.3d` | 3D scenes (paid tier only, heavier render) | Sonnet 5.5 | yes |
| `check` | Lint, import allowlist, layout probe (overlap, off-frame, tiny text, timing vs audio) | - | yes |
| `preview` | 480p render + key frames | - | yes |
| `qa.visual` | Judges meaning and readability from 2 frames | Sonnet 5.5 | - |
| `fix` / `fix.expert` | Repair from error tail + probe report + top 3 matching past fixes | Sonnet / **Opus** | - |
| `render.final` | 720p / 1080p, cached by code hash | - | yes |
| `assemble` | Concat + narration + watermark (free tier) | - | yes |
| `qa.final` (optional) | 6-frame review, advisory only | Sonnet 5.5 | - |
| `deliver` | Upload, settle credits, outbox email | - | - |

New routes, such as `scene.map` or `scene.chemistry`, can be added to the registry later without changing the engine.

**Example graph** for *"Explain the Pythagorean theorem in 60 seconds"*. The planner chose these routes; it is not a fixed template.

```mermaid
flowchart LR
    IN["intake"] --> PLN["plan"] --> RV["user_review"] --> NR["narrate"]
    NR --> S1["s1 scene.template<br/>TitleCard"]
    NR --> S2["s2 scene.diagram<br/>right triangle, labeled sides"]
    NR --> S3["s3 scene.math<br/>a^2 + b^2 = c^2 by area squares"]
    NR --> S4["s4 scene.graph<br/>3-4-5 worked example"]
    S1 --> C1["check, preview, final"]
    S2 --> C2["check, preview, qa, final"]
    S3 --> C3["check, preview, qa, final"]
    S4 --> C4["check, preview, qa, final"]
    C1 --> AS["assemble"]
    C2 --> AS
    C3 --> AS
    C4 --> AS
    AS --> DL["deliver"]
    C3 -.->|"failed twice: supervisor patch<br/>reroute to scene.template EquationSteps"| C3
```

### 3.4 Quality techniques the routes use

1. **Intake before planning.** A vague prompt is fixed for a fraction of a cent, before the expensive planner runs.
2. **Structured scene specs (JSON).** Each spec has goal, narration lines, layout zones, components and parameters, timed actions, and start/end state. Specs can be validated and edited, and they give each route an exact contract.
3. **Manim knowledge packs (cached prompt prefix).**
   - A general pack: API cheat sheet pinned to the installed Manim CE version, component catalog, layout rules, pitfalls.
   - A small specialist pack per route: math, plotting, code.
   - Cache reads cost about 5% of normal input price.
4. **Tested component library.**
   - Components: `TitleCard`, `BulletReveal`, `EquationSteps`, `AxesPlot`, `FlowDiagram`, `CodeBlock`, `Timeline`, `Comparison`, `Callout`, `ImageWithLabels`.
   - `scene.template` needs no LLM, and other routes write only the novel parts.
   - Far fewer render errors, many fewer output tokens, and a consistent look.
5. **Layout grid.** Named zones (`title`, `main`, `left`, `right`, `caption`) mostly prevent overlap in advance rather than fixing it afterwards.
6. **Narration first.** Real audio timings drive the animation timing, and too-long narration is caught before rendering.
7. **Deterministic checks before AI review.** The lint and layout probe are free and exact. Vision QA only judges what code can't.
8. **Fix memory.** Successful fixes are stored as *(error signature → change)* and offered for matching errors. Recurring ones are promoted into the pitfalls list.
9. **Progressive output.** Scene previews appear live on the progress page. Refinements re-run only the affected scenes' sub-graphs.

#### As built (milestone 4)

These run inside today's fixed pipeline; milestone 5 turns them into routes.

- **Curriculum on every run.** The run input has `curriculum: {board, classLevel, subject, chapter?}` (CBSE, ICSE/ISC, WBBSE 6-10, WBCHSE 11-12; Math, Physics). The New Run form asks for it; the audience level follows the class. Every AI step gets the same context block (`services/curriculum`): syllabus, notation, SI units, Indian examples, English on screen.
- **Narration budget and timing.** The storyboard prompt gets a word budget for the target length at 150 words per minute (`VV_NARRATION_WPM`). Narration more than 15% over budget is sent back once for trimming. Each frame then lasts its narration time plus a 1.2 s beat (`services/pipeline/timing.ts`). Frame durations are no longer guessed.
- **Scene contract.** Scripts extend `VVScene` from `vv_components`. Each frame is `# Frame N: Title`, `self.begin_frame(N, seconds)`, the animations, then `self.end_frame()`. `end_frame` waits out unused time, fades the frame out, and records real timings, still time and layout issues in a timeline JSON.
- **Component library** (`python/manim_renderer/vv_components`, tested; the first 10 for the launch subjects):
  - `TitleCard` / `Header`
  - `StepEquation`
  - `NumberLineDiagram`
  - `FractionBar`
  - `LabeledTriangle` (right-angle and angle marks)
  - `FunctionGraph` (moving tangent)
  - `ForceArrow` / `FreeBodyDiagram`
  - `LensRayDiagram` and `RefractionDiagram`
  - `FormulaBox`
  - `CaptionBar`
- **Layout grid.** Zones `TITLE`, `MAIN`, `LEFT_ZONE`, `RIGHT_ZONE` and `CAPTION`. The bottom strip (y < -3) is reserved for subtitles; `fit_in` and `place_in` fit content into zones.
- **Knowledge pack** (`services/knowledge/manim-knowledge.md`). It covers the contract, timing rules, layout grid, component API, Manim 0.19 pitfalls and teaching style. It is sent as a cached system prompt to codegen, repair, refinement and snippets, so it is byte-identical across runs. A test checks that it documents exactly the components the package exports.
- **Lint and dry-run probe.** Before any render, the script is linted (AST checks: imports, unknown names, getters without parentheses, unknown rate functions, frame contract). It is then run with `skip_animations`, which draws nothing and takes seconds. The probe reports exceptions with the script line, off-screen objects, overlapping text, objects in the subtitle strip, frames overrunning their narration, and still time.
- **Repair loop in phase 4.**
  - Probe errors and render failures go to repair, at most `VV_MAX_REPAIRS` (5).
  - Quality problems get at most `VV_MAX_QUALITY_REPAIRS` (1). Quality problems are still time over 30% (`VV_MAX_STATIC_SHARE`), a still stretch over 6 s, overruns over 1 s, or layout issues.
  - If a quality repair breaks the script, the last clean script is rendered.
  - The repair prompt shows numbered lines.
- **LaTeX.** The render image always has it (`VV_LATEX=1`). Locally, `latex_available()` test-compiles once and caches the result, because some installs have `latex` and `dvisvgm` but cannot convert. Without LaTeX, `vv_components` swaps `MathTex`/`Tex` for a Unicode text version (`\frac{1}{2}` → `1/2`, `x^2` → `x²`). The old `normalizeToNoTex` now runs only on legacy scripts, and only when LaTeX is missing.
- **Final render at 720p30** (`VV_FINAL_QUALITY=medium`). The probe replaces low-quality draft renders. The probe and the render share the LaTeX cache.
- **Burned-in captions** (phase 7, and again after a refinement). Narration is split into cues of up to two lines and timed from the render's real frame times. ffmpeg (libass) burns them into the subtitle strip. Phase 9 adds audio on top of the captioned video when it is current.
- **Cost switches for the eval.** `VV_SNIPPETS=off` skips phase 3.5, and `VV_CLAUDE_MODEL_CODEGEN` switches the codegen model.
- **Tests.** `npm test` runs 16 TypeScript tests; `npm run test:py` runs 46 Python tests (components, layout, lint, probe). A no-AI end-to-end run (probe, 720p render, captions) passed in both local and docker sandbox modes.

### 3.5 Evaluation set (5 prompts)

A small fixed set of real syllabus topics, chosen so that every board, both subjects, the class range and every major route are exercised:

| # | Board / class / subject | Prompt | Exercises |
|---|---|---|---|
| 1 | CBSE, class 6, Math | "Adding fractions with unlike denominators" | number line, fraction bars, step-by-step working |
| 2 | ICSE, class 10, Math | "Pythagoras theorem and its converse" | geometry, `scene.math`; compare with the first measured video |
| 3 | CBSE, class 9, Physics | "Newton's second law: F = ma, with a velocity-time graph" | vectors, `scene.graph`, units |
| 4 | WBCHSE, class 12, Math | "Derivative as the slope of the tangent" | function plot, moving tangent, limits |
| 5 | (none given) | "explain refraction" (deliberately vague) | `intake` asks for board and class; ray diagrams |

Tracked for each prompt:
- Success without degradation.
- Supervisor calls.
- Cost (₹).
- Time.
- A quick manual 1-5 rating of the video.

The set runs on demand before any change to prompts, routes, models or components, because each run spends real API credits.

How to run it (`services/eval`):
- `npm run eval -- --list` shows the cases and the variants.
- `npm run eval -- --variant <name>` prints the plan and the estimated cost (about $0.8 per case) and spends nothing.
- Spending is capped at $2 for a whole eval. That is the ceiling; `--max-usd` can only lower it.
  - Each case's run budget is set to what is left, minus a $0.15 margin.
  - A case starts only if that covers the estimated cost of a whole video; otherwise it is skipped, so no money goes on a video that cannot finish.
  - Without `--cases`, only two cases run: CBSE 6 fractions and CBSE 9 Newton's second law.
- Adding `--yes` runs it. It needs `DATABASE_URL` and API keys.
- Variants:
  - `baseline`
  - `sonnet-codegen`
  - `no-snippets`
  - `sonnet-no-snippets`
- Each run writes `evals/results/<time>-<variant>.json` and `.md`. They record per case: cost (USD, credits, by phase), cache hit rate, video length against target, still share, longest still, layout issues, repairs and wall time. They also include a reviewer checklist per video for the manual rating.
- The milestone 4 cost experiments (Sonnet codegen, dropping the snippets step) are decided from these reports. The eval has not been run yet.

### 3.6 Durable engine for a dynamic graph

The graph changes at runtime, so the engine stores it **event-sourced**: the initial graph plus an append-only list of patches. The current graph can always be rebuilt after a crash.

The run-level status is shown to users. The node-level graph inside it is dynamic.

```mermaid
stateDiagram-v2
    [*] --> UNDERSTANDING: prompt submitted
    UNDERSTANDING --> NEEDS_INPUT: intake asks a question
    NEEDS_INPUT --> UNDERSTANDING: user answers
    UNDERSTANDING --> PLANNING
    PLANNING --> AWAITING_APPROVAL: plan + graph valid
    PLANNING --> FAILED: invalid after retry
    AWAITING_APPROVAL --> PLANNING: regenerate with feedback
    AWAITING_APPROVAL --> BUILDING: approved, credits reserved
    AWAITING_APPROVAL --> DISCARDED: user discards
    BUILDING --> NEEDS_INPUT: supervisor ask_user
    BUILDING --> DELIVERING: all scenes final or degraded, assembled
    BUILDING --> FAILED: over 30 percent of scenes failed
    DELIVERING --> COMPLETED: uploaded, settled, email queued
    BUILDING --> CANCELLED: user cancels
    FAILED --> [*]
    CANCELLED --> [*]
    DISCARDED --> [*]
    COMPLETED --> [*]
```

Engine rules:

1. **Idempotent nodes.**
   - Each node runs `(runId, nodeId, inputs) -> outputs`.
   - Outputs are content-addressed artifacts, for example `scenes/<n>/code-<sha>.py` or `renders/<sha>.mp4`.
   - Re-running a finished node is a no-op.
2. **One transaction per transition.** Node completion, any applied patch, and queuing the newly ready nodes happen together, because the `nodes` table is itself the queue. A crash can't lose or duplicate a transition.
3. **Leases, not locks.**
   - Each job has an expiry: 3 min for LLM nodes, 12 min for renders.
   - A dead worker's job is re-delivered to another worker.
   - This replaces today's in-memory `activeRuns` lock.
4. **Retry policy per error class.**

   | Error | Retry |
   |---|---|
   | Network, 429, 5xx, 529 overloaded | Exponential backoff with jitter, up to 5 times |
   | Render OOM or timeout | Once at lower quality, then a supervisor event |
   | Invalid model output | Once with the validation error in the prompt |
   | Refusal | Server-side fallback model where supported, then a supervisor event |
   | Budget exhausted | No retry: supervisor `accept_degraded` / `skip_node` |
5. **Supervisor failure is safe.** If the supervisor call itself fails or returns an invalid patch, a code fallback applies a conservative default: `accept_degraded` for that scene. The run never hangs on the AI.
6. **Degradation before failure.**
   - The last version that rendered ships.
   - Failing that, a title card with the scene's narration.
   - Failing TTS, on-screen captions.
   - Each degradation is shown to the user, with a partial refund.
7. **Dead letters + watchdog.**
   - Exhausted nodes go to `failed_nodes`, with a Sentry alert.
   - A run with no progress for 30 min is failed, its credits are released, and an alert is raised.
8. **Graceful shutdown.**
   - On SIGTERM, workers stop taking jobs and wait up to 60 s for the current one.
   - Anything unfinished expires and is retried.
9. **Pluggable engine.** It sits behind a `Workflow` interface and can move to Temporal, Hatchet or Inngest later.

**As built (milestone 3).** Code: `services/orchestrator/` (`store.ts`, `executor.ts`, `graph.ts`, `errors.ts`), `services/db/`.
- **The `nodes` table is the queue** (no pg-boss). A worker claims a `ready` row with `FOR UPDATE SKIP LOCKED`. The step's state and its queue entry are the same row, so they can never disagree.
- **Leases** are 60 s, renewed every 20 s while the step runs; a dead worker's step is re-queued within about a minute. A separate *maximum step time* (3 h) catches a step that is alive but stuck.
- **State changes of one run are serialized** by locking its `runs` row, so two steps finishing together can't leave the run stuck as "active".
- **Retries:** transient errors up to 5 tries (backoff 5 s, 10 s, 20 s...), a render timeout once, budget and other errors never (the steps already contain their own AI repair loops).
- **Budget guardrail:** a run never spends more than `VV_RUN_MAX_USD` (default $10).
  - A step starts only if the spend so far plus the step's estimated cost fits (`services/pipeline/stepCost.ts`).
  - Estimates are token counts measured on the baseline eval, priced with the model each step is set to use.
  - So a run stops before an expensive step it cannot afford, not after paying for codegen with no video to show.
- **Serverless-friendly:** with no scheduled work the worker sends no queries, so a Neon database can suspend; the API wakes the worker when it schedules work. No LISTEN/NOTIFY is used, because Neon's pooled endpoint doesn't support it (milestone 6's live progress will poll or use the direct endpoint).
- **Where the worker runs:** inside the web server by default (`apps/web/instrumentation.ts`), or separately with `npm run worker` and `VV_WORKER_IN_WEB=0`.
- **Generate** runs today's fixed chain (research, storyboard, snippets, code, render, export, audio). Milestone 5 swaps in the AI-planned graph; the engine stays.

### 3.7 Budgets

- **Planning.** The cost of `intake` + `plan` (+ `research`) is charged at 3x when the plan is ready (small, roughly ₹2-10). **It is kept even if the plan is discarded** (decision). For the free video, planning + up to 3 regenerations are included.
- **Build reservation.**
  - On approval, `reserve = 3 × estimated graph cost × 1.3`.
  - Each node's cost estimate comes from the registry and the cost history in `llm_calls`.
- **Settlement.** `charge = 3 × actual cost` (never more than the reservation), and the rest is released.
- **Enforcement.**
  - Guardrails reject patches the remaining budget can't cover.
  - When the budget runs low, the supervisor prefers cheaper routes, such as `scene.template` and `skip_node` for `qa.final`.

### 3.8 Gemini storyboard sketches: dropped

- **Extra cost and risk.** Claude can't generate images, so sketches need a second AI provider, key, bill and failure point.
- **Weaker signal.** Manim can't reproduce a drawing exactly. Routes look at **real preview frames** of their own render instead.
- **Plan review doesn't need them.** It shows structured scene cards, which users can edit more precisely than a drawing.
- **A cheaper option exists.** If visuals are wanted during review, render a 480p first frame per scene from components.

---

## 4. Credits, free tier and payments (Razorpay)

### 4.1 Pricing model

- **1 credit = ₹1** (placeholder unit).
- **Charge = 3 × actual AI cost**, where AI cost = Claude tokens (from `usage` × the price table) + Deepgram.
  - The USD→INR rate is a config value, stored on each run.
- **First measurement (2026-12-11):** one 1-minute video (Pythagoras, beginner) cost **$0.63 = ₹57 = 172 credits**. 77% of it was code generation on Opus. That video also ran 102 s instead of 60 s and stood still for about 70 s of it (fixed by milestone 4). Re-measure after milestone 4 before fixing pack prices: the ₹99 Starter pack below doesn't yet cover one 1-minute video.
- **Credit packs are data, not code.** They live in a `credit_packs` table (id, name, price in paise, credits, active, sort order) and can be changed from the admin page without a deploy.
  - Checkout always reads the price from the table, never from the browser.
  - A purchase stores the pack's price and credits as they were at that moment, so later price changes never alter past receipts.
  - Standard packs to start with (seeded; change any time):

    | Pack | Price (excl. GST) | Credits | Bonus |
    |---|---|---|---|
    | Starter | ₹99 | 100 | — |
    | Creator | ₹499 | 525 | +5% |
    | Pro | ₹999 | 1,100 | +10% |

  - Bought credits never expire.
- **GST is added at checkout.**
  - Example: the ₹499 pack costs ₹499 + 18% GST = **₹588.82**. The receipt shows the GST breakdown.
  - The rate and business details come from config: `VV_GST_RATE` (default 0.18), `VV_GSTIN`, `VV_BUSINESS_NAME`, `VV_BUSINESS_STATE`.
  - **Until the real GSTIN is known, a dummy one is used: `29ABCDE1234F1Z5`** (sample format, not a registered number). Receipts made with it are marked "TEST". The app refuses to start Razorpay **live** mode while the GSTIN is still the dummy, so real payments can't be taken with it.
  - Razorpay's fee (about 2%) comes out of the payment, and the 3x margin covers it.
- **Estimate before approval.** The user sees, for example, "~38 credits (50 reserved, unused credits are returned)".

| | Free | Paid (has bought credits) |
|---|---|---|
| Videos | **1 free video** per verified account | Unlimited while credits last |
| Max duration / quality | 60 s, 720p, watermark | 5 min, 1080p, no watermark |
| Voice | **None** (on-screen captions) | Optional add-on after the video: AI voice or own voice, in a chosen language (credit-charged) |
| Watch | In the app only (stream) | In the app |
| Download | **No** | Yes |
| Share link | **No** | Yes (public page, revocable) |
| Refinements / edits | Need credits | Credit-charged |
| Plan regenerations | Up to 3 for the free video | Credit-charged |
| Concurrent runs | 1 | 3 |
| Queue | `free` (lower priority) | `paid` (higher priority) |
| Retention | **Unlimited** | **Unlimited** |

**Free tier, technically:**
- The free video is internally a *grant* that covers one approved run within free-tier limits. There is no global daily cap.
- Free playback uses a short-lived signed stream URL, `Content-Disposition: inline`, and no download button or share route.
- A determined user can still screen-record or capture the stream. The **watermark** is the real protection, and buying credits removes it.
- After buying credits, a user can pay to re-render the free video without a watermark at 1080p. This is a natural upsell.

**Retention.** Final MP4s, plans and scene code are kept forever. Previews and scratch files are deleted after 14 days. A 60 s 720p video is about 5-10 MB, so R2's 10 GB free tier holds roughly 1,000-2,000 videos. After that, storage costs about $0.015 per GB per month, and downloads are free.

**Abuse controls.** One free video per account is valuable, so these matter:
- One free video per verified email, with disposable domains blocked.
- Cloudflare Turnstile on signup and *Generate*.
- Per-IP signup rate limits.
- Device fingerprint as a soft signal.
- An admin-only switch to pause free signups in an emergency.

### 4.2 Data model (money-safe, append-only ledger)

```mermaid
erDiagram
    users ||--o{ credit_ledger : has
    users ||--o{ purchases : makes
    users ||--o{ runs : owns
    runs ||--o{ plans : versions
    runs ||--o{ graph_events : evolves
    runs ||--o{ nodes : contains
    runs ||--o{ llm_calls : meters
    runs ||--o{ artifacts : produces
    runs ||--o{ notification_outbox : triggers
    runs ||--o| share_links : exposes
    purchases ||--o| credit_ledger : credits

    users {
        uuid id
        string email
        bool email_verified
        string tier
        bool free_video_used
        int balance_cached
    }
    credit_ledger {
        bigint id
        uuid user_id
        int delta
        string kind
        uuid run_id
        string idempotency_key
        timestamptz at
    }
    purchases {
        uuid id
        uuid user_id
        string razorpay_order_id
        string razorpay_payment_id
        int base_paise
        int gst_paise
        int total_paise
        int credits
        string status
    }
    runs {
        uuid id
        uuid user_id
        string status
        bool is_free_video
        jsonb brief
        int credits_reserved
        int credits_charged
        numeric fx_usd_inr
        string queue
    }
    plans {
        uuid run_id
        int version
        jsonb scenes
        int estimate_credits
        bool approved
    }
    graph_events {
        bigint seq
        uuid run_id
        string kind
        jsonb patch
        string actor
    }
    nodes {
        uuid run_id
        string node_id
        string route
        string status
        int attempts
        text last_error
        string output_key
    }
    llm_calls {
        bigint id
        uuid run_id
        string node_id
        string model
        int in_tokens
        int out_tokens
        int cache_read_tokens
        numeric usd
    }
    artifacts {
        uuid run_id
        string key
        string storage_key
        string sha256
        bigint bytes
    }
    notification_outbox {
        uuid id
        uuid user_id
        string kind
        jsonb payload
        string status
        int attempts
        timestamptz next_try_at
    }
    share_links {
        uuid run_id
        string token
        bool revoked
    }
    fix_memory {
        bigint id
        string error_signature
        string manim_version
        text change
        int success_count
    }
```

- `credit_ledger.kind` is one of `purchase | plan_charge | reserve | release | charge | refund | admin`.
- The free video is tracked by `users.free_video_used` + `runs.is_free_video`. It never touches the money ledger. AI cost is still metered in `llm_calls`, so you can see what free videos cost you.
- The balance is `SUM(delta)`, cached and updated in the same transaction.
- Every ledger write has a unique `idempotency_key`, for example `reserve:<runId>` or `purchase:<razorpay_order_id>`.
- **Reserve, then settle.**
  - On approval, `reserve` with `SELECT ... FOR UPDATE`, so the balance can never go negative.
  - On completion, `charge` (capped) + `release`.
  - On failure, a full `release`; on degradation, a partial `refund`.
- If a *free* video fails because of the system, `free_video_used` is reset, so the user gets their free video back.

### 4.3 Purchase flow (Razorpay Orders + Checkout + webhook)

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant W as web
    participant RZ as Razorpay
    participant DB as Postgres
    U->>W: Buy 499 pack
    W->>W: total = 499 + 18 percent GST = 588.82
    W->>RZ: Orders API create (58882 paise, receipt = purchaseId, notes userId)
    W->>DB: insert purchases (created, razorpay_order_id UNIQUE)
    W-->>U: order_id + key_id
    U->>RZ: Razorpay Checkout (UPI / card / netbanking)
    RZ-->>U: payment_id + signature
    U->>W: POST /api/payments/verify (order_id, payment_id, signature)
    W->>W: HMAC-SHA256 check with key secret
    W->>DB: TX: purchase paid + ledger +499 (key purchase:order_id) + balance
    RZ->>W: webhook order.paid / payment.captured (X-Razorpay-Signature)
    W->>W: verify with webhook secret
    W->>DB: same idempotent TX (no-op if already credited)
    W-->>RZ: 200
    Note over W,DB: whichever path arrives first credits, the other is a no-op
```

- **Capture and reconciliation.** Payments are auto-captured. A daily job compares Razorpay's payments with `purchases`, credits any paid order that was missed, and alerts on mismatches.
- **Receipts.** The receipt email shows the base price, GST and total. No card or UPI data ever reaches our servers.

---

## 5. Generate, close the tab, get an email

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant W as web
    participant DB as Postgres (nodes = queue)
    participant O as orchestrator-worker
    participant S as render sandbox
    participant N as notifier
    participant M as Gmail SMTP

    U->>W: Generate (prompt, length, quality) + Turnstile token
    W->>DB: TX: check tier + free video / balance, insert run, enqueue intake
    W-->>U: 202 runId, progress page (SSE)
    O->>O: intake (Haiku), plan + graph (Opus)
    O->>DB: TX: plan v1, AWAITING_APPROVAL, outbox plan_ready if no viewer
    W-->>U: SSE plan ready, scene cards + estimate
    U->>W: edit scenes, approve
    W->>DB: TX: validate, reserve credits or consume free video, enqueue graph
    Note over U: User may close the tab now
    loop until graph complete
        O->>DB: take ready nodes (lease)
        O->>S: check / preview / render nodes
        O->>O: AI routes, supervisor on exceptions
        O->>DB: TX: node done, patches, enqueue next
    end
    O->>DB: TX: COMPLETED, settle, outbox video_ready
    DB-->>W: NOTIFY run_events
    W-->>U: SSE done + player (if tab still open)
    N->>DB: claim outbox rows (FOR UPDATE SKIP LOCKED)
    N->>M: send "Your video is ready" (link to app page)
    N->>DB: mark sent (retry with backoff on failure)
    U->>W: clicks email link, logs in, watches (paid: downloads / shares)
```

- **Live progress.**
  - SSE fed by Postgres `LISTEN run_events`: route decisions, each scene's preview, and the final player.
  - The browser falls back to polling `GET /api/runs/:id` every 5 s.
  - Reopening later shows the current state.
- **Plan-ready email.** Sent only if nobody is watching when the plan is ready. The same applies to `ask_user` questions from the supervisor.
- **Transactional outbox.** Each email is written in the same transaction as the state change that triggers it, retried for 24 h, and sent at most once.
- **Email via Gmail SMTP** (nodemailer, `smtp.gmail.com:465`, an app password from Google 2-Step Verification).
  - Free, no branding. Sent from your Gmail address, with that address as reply-to.
  - Consumer Gmail allows about 500 recipients a day. The notifier counts sends and prioritizes:
    1. Video ready / failed.
    2. Plan ready / question.
    3. Receipts.
    4. Low balance.
  - **Recommendation:** use a dedicated Gmail account for the app instead of your personal one. That keeps your personal inbox and address separate, and if Google ever rate-limits automated sending, your personal account is unaffected.
  - The address is configured only through env vars (`SMTP_USER`, `SMTP_APP_PASSWORD`) and is never hard-coded.
  - Behind an `EmailProvider` interface, so moving to Resend or SES with your own domain later is a config change.
- **Links.** Emails link to the app page, which requires login. Paid users get a *Download* button (short-lived R2 signed URL) and *Share* (revocable public page). Free users get the in-app player only.

### Voice and languages (milestone 7)

Voice is an optional step after the video is made; free videos have none (captions only).

1. **Choose a language.** English, Hindi, Bengali to start. Claude translates the narration and the on-screen text; the video is re-rendered with the translated text (the render image gets Noto fonts for Indic scripts).
2. **Choose a voice:**
   - **AI voice:** text-to-speech in that language. Deepgram (current) is mainly English, so a provider with Indian languages is chosen in milestone 7 (candidates: Azure, Google Cloud TTS, Sarvam AI).
   - **Own voice:** the user reads the script scene by scene in a teleprompter view in the browser.
     - Speech-to-text with word timings compares the recording to the script and flags missed or garbled words; the user re-records only that sentence.
     - Noise reduction and loudness levelling with ffmpeg.
     - Correcting pronunciation *in the user's voice* needs voice cloning (for example ElevenLabs); it comes later, with a consent check (the user reads a consent sentence live), because a cloned voice can be abused.
3. **Timing follows the voice.** Each scene's length is set from the real audio timings and the scene is re-rendered, so the picture never stands still while the voice talks. Small differences (under about 10%) can instead be absorbed with ffmpeg's tempo filter without changing pitch.
4. **Charged** at 3x the AI and TTS cost, like everything else.

---

## 6. Fault-tolerance matrix

| Component / failure | Detection | Automatic recovery | User impact |
|---|---|---|---|
| `web` crash or deploy | compose healthcheck, Cloudflare | Restart; stateless | SSE reconnects; nothing lost |
| Orchestrator crash mid-node | Job lease expiry | Re-delivered; nodes are idempotent; graph rebuilt from events | A few minutes of delay |
| Supervisor call fails / invalid patch | Error / guardrail rejection | Conservative code default (`accept_degraded` for that scene) | Possibly a degraded scene + partial refund |
| AI-planned graph invalid | Guardrail validation | Re-plan once with the errors, then fail with a full refund | Rare |
| Render container OOM or timeout | Exit code / timeout | Lower quality, then supervisor re-route or simplify | Possibly a simpler scene |
| Render escape attempt or network use | `--network none`, seccomp, non-root, read-only, gVisor (optional) | Container dies; node fails; security alert | Scene degraded |
| Claude 429 / 529 / 5xx | SDK error | Backoff with jitter | Delay |
| Claude outage (long) | Circuit breaker: more than 50% of calls failing in 5 min | Pause intake; runs wait; status banner | "Delayed" email after 1 h; no credits lost |
| Claude refusal | `stop_reason: refusal` | Fallback model where supported, then supervisor | Rare; refund if it fails |
| Deepgram down | Error / timeout | Retry; then captions with estimated timing | Degraded, partial refund |
| Gmail SMTP error / daily limit | SMTP error / counter | Outbox retry with backoff for 24 h; priority order | Email later; in-app result is unaffected |
| Razorpay webhook lost or duplicated | Reconciliation; unique `razorpay_order_id` | Verify path also credits; replays are no-ops | At worst, credits appear late |
| User pays, then closes checkout before verify | Webhook | The webhook credits independently | None |
| Postgres crash | Healthcheck | Restart (WAL recovery); workers reconnect | Short pause |
| Disk full | Alert at 80% | Scratch cleanup; render cache LRU | None if caught early |
| **Whole VM lost** (the single point of failure) | External uptime ping | Rebuild from IaC + compose (target under 1 h); restore Postgres from R2 backup + WAL; videos are safe in R2 | Downtime; runs resume from their last checkpoint; purchases re-credited by reconciliation |
| Run stuck (bug) | Watchdog: no progress for 30 min | Fail, release credits (or restore the free video), alert | Failure email |
| Runaway cost | Per-run budget, patch and supervisor limits, per-user rate limits, Anthropic Console spend limit as last resort | Degrade or stop | Bounded per run |

**Removing the single point of failure later:**
1. Split into 2 VMs: web, Postgres and notifier on one; orchestrator and renders on the other.
2. Move to managed Postgres with high availability.
3. Add worker VMs. No code change is needed.

---

## 7. Security summary

- **Generated code** runs only in the render sandbox:
  - No network and no secrets.
  - CPU, memory, process and time caps.
  - Read-only filesystem, non-root user, all extra privileges dropped.
  - A fresh container every time.
  - Optional gVisor.
- **Docker access.** The worker reaches Docker only through a socket proxy (create, start, wait, remove only), with container options from a fixed template.
- **AI-planned graphs** can only use registered routes and allowed patch actions. Guardrails validate everything, so the AI can't add arbitrary actions.
- **No open ports** on the VM: Cloudflare Tunnel only, and SSH limited to your IP or Tailscale.
- **Secrets** live in `.env` (`chmod 600`) or Docker secrets:
  - Razorpay secrets only in `web`.
  - Claude, Deepgram and SMTP credentials only in the worker and notifier.
- **Payments.** Razorpay callbacks and webhooks are HMAC-verified. No payment instrument data is stored.
- **Authorization.**
  - Every API call checks `run.user_id = session.user`.
  - Share pages use an unguessable, revocable token.
  - Free-tier runs have no download or share routes at all.
- **Prompt-injection hygiene.**
  - User text is passed to models as delimited data.
  - Supervisor and planner outputs are schema-validated.
  - Generated code is never trusted.

## 8. Observability

- **Logs:** pino JSON with `runId`, `nodeId` and `route` on every line.
- **Errors:** Sentry (free tier).
- **Admin page** (`/admin`):
  - Queue depth and runs by state.
  - Per-run graph view with every planner and supervisor decision.
  - Failed nodes.
  - AI cost vs credits charged (confirms the 3x margin), and free-video cost per day.
  - SMTP quota use.
  - Eval results.
- **Alerts:**
  - Dead-letter nodes.
  - Circuit breaker open.
  - Disk above 80%.
  - Backup missed.
  - Daily AI spend above the threshold.
  - Reconciliation mismatch.
  - Free-signup spike.
- **Initial SLOs:**
  - 95% of runs complete without degradation.
  - Email within 2 min of completion.
  - No lost credits (daily ledger audit).

---

## 9. How today's code maps to the new design

| Today | Becomes |
|---|---|
| Fixed phase list in `services/pipeline/export.ts` | Capability registry + AI-planned execution graph + executor + supervisor |
| `phase1_research` + `phase2_storyboard` | `intake` (Haiku) + optional `research` (Sonnet) + `plan` (Opus) + `user_review` |
| `services/nanobanana` (Gemini sketches) | Removed |
| `phase3_5_complex_anim` (per-frame snippets) | Removed (component library + `scene.*` routes) |
| `phase3_manim_codegen` (whole script) | One `scene.*` route per scene, chosen by the planner |
| `phase4_manim_render` + repair loop | `check` / `preview` / `qa.visual` / `fix` nodes + supervisor patches + fix memory |
| `phase5_video_critique` / `phase6_iteration` | `qa.visual` per scene + optional `qa.final` |
| `phase7_export` + `phase9_audio` | `narrate` (first) + `assemble` |
| `phase8_refinement` | Supervisor turns the request into a patch on the affected scenes' sub-graphs; charged at 3x |
| `state.json` + `activeRuns` lock | Postgres `runs` / `plans` / `graph_events` / `nodes` (the node rows are the queue, with leases) |
| Long-running API requests | `202` + SSE progress + email |
| `services/llm/claude.ts` | Kept as the base; adds per-route model config, knowledge-pack caching and `llm_calls` metering |
| `services/pipeline/render.ts` | `SandboxRunner` interface: `local` (dev, Windows) and `docker` (prod, capped) backends |

## 10. Build order (each step needs your approval first)

| # | Milestone | Main deliverables | Est. |
|---|---|---|---|
| 1 | Models + metering | Per-route model config, `llm_calls` cost logging (USD and INR), prompt caching. Measure cost per video | 1-2 d |
| 2 | Sandbox runner | `SandboxRunner` (local + docker), render image (ARM), every execution routed through it | 2 d |
| 3 | DB + graph engine | Postgres schema, node-table queue, event-sourced graph, executor, leases, retries, guardrails, watchdog | 5-6 d |
| 4 | Quality foundation | Knowledge packs, component library (first 10), layout grid, lint + layout probe, 4-5 prompt eval set | 4-5 d |
| 5 | AI orchestration | Capability registry, `intake`, `plan` (graph output), plan review UI, `narrate`, `scene.*` routes, `check` / `preview` / `qa` / `fix`, supervisor + patch actions, fix memory, degradation | 6-8 d |
| 6 | Async UX | SSE with live graph and scene previews, outbox notifier (Gmail SMTP), emails, signed streams / downloads, share links | 2-3 d |
| 7 | Voice and languages | Optional voice after the video: language choice + translation, AI voice (Indic TTS), own-voice recording with script check and clean-up, timing from the audio (section 5) | 5-7 d |
| 8 | Auth + credits + Razorpay | Auth.js, free-video grant, ledger, plan charge / reserve / settle, tier limits, Razorpay orders (GST) + verify + webhooks + reconciliation | 4 d |
| 9 | Deploy | Oracle VM, compose with limits, Cloudflare Tunnel, backups + WAL, alerts, admin page | 2-3 d |

Total: about 7-8 weeks for one developer. Milestones 1-4 are done. Milestone 5 is built (see
[`ORCHESTRATION.md`](ORCHESTRATION.md), "As built"): no separate preview render (the visual check
uses frames of the final render), questions only at intake, no credit reservation yet (estimates
only), `scene.code` and `scene.3d` for everyone, and `qa.final` optional.

Milestone 6 is built with these decisions: emails **only** on "video ready" and "video failed"
(no plan-ready or question emails); the recipient is the run owner's address from the users
table, so until login (milestone 8) every email is written to `runs/_outbox/*.eml`; Gmail SMTP is
used once `SMTP_USER` / `SMTP_APP_PASSWORD` are set and a recipient exists; R2 is used when its
four env vars are set (otherwise local disk with HMAC-signed links); share links are public,
revocable pages at `/s/<token>`; live progress is SSE fed by Postgres `LISTEN vv_run_events`, with
polling as the fallback. Until login, everyone can download and share.

Milestone 7 is built with these decisions: English, Hindi and Bengali per video; Hindi/Bengali
voiced by Sarvam Bulbul (Deepgram stays for English); all on-screen text in the narration
language, formulas in standard notation (a lint rule keeps Indic text out of LaTeX; the render
image has the Noto fonts); narration synthesized per sentence and joined with a 0.25 s pause, the
sentence times stored per scene (`narration_beats`) and used for captions and for
`self.wait_until(t)` animation beats; "Record my voice" after delivery re-times only that scene
(template scenes are rebuilt, AI scenes keep their code with the new length).

Milestone 8 (login only; payments later) is built with these decisions: Better Auth in the
Next.js app with Google sign-in only; its tables (`users`, `sessions`, `accounts`,
`verifications`, snake_case columns) come from migration 5; `runs.user_id` is set at creation and
every Studio API checks ownership (others get 404); `VV_ADMIN_EMAILS` see all runs, including
runs from before login, and are the only users of the legacy phase pipeline (pages and
`/api/runs/*`); open sign-ups with a free allowance (`VV_FREE_VIDEOS`, counted when a plan is
approved, and `VV_FREE_PLANS`), checked under a per-user advisory lock; share pages and signed
media links stay public. The notifier now finds the owner's address in `users`.

Credits with manual UPI (built 2026-12-15, before Razorpay) with these decisions: payment is
**UPI only, checked by hand**: the Credits page (`/credits`) shows a UPI QR / `upi://pay` link to
`VV_UPI_ID` for a pack's price plus 1-99 unique paise and a reference code (`VV-XXXXXX`); the user
enters the 12-digit UTR; an admin matches it in the bank app and approves at `/admin/payments`
(credits are added once, by the ledger's unique ref; unpaid orders expire after a day). Money maps
to credits as AI tokens -> USD (price table) -> INR (`VV_USD_INR`) -> credits at **5x**
(`VV_CREDIT_MARKUP`), 1 credit = ₹1; packs (₹199 = 200, ₹499 = 525, ₹999 = 1,100) are rows of
`credit_packs`. Approving a plan uses a free video first (`VV_FREE_VIDEOS`), otherwise **holds**
(planning spent + plan estimate) x `VV_CREDIT_HOLD_FACTOR` (1.5); delivery **charges the real cost**
of that round, never more than the hold, and releases the rest; a failed or stalled run releases
the whole hold; a cancelled build pays what it used. Each change after delivery holds and is
charged the same way (also on a free video). Admins pay nothing. Everything is rows of the
append-only `credit_ledger` (migration 6); GST is not added yet.

## 11. Still open

1. **Final pack prices.** Standard packs are seeded (section 4.1) and editable from the admin page. The first video cost 172 credits, so re-measure with the milestone 4 eval (`npm run eval -- --yes`) and then set them.
2. **Real GSTIN.** A dummy (`29ABCDE1234F1Z5`) is used until then; live payments stay blocked until it is replaced. Confirm with your accountant.

The detailed technical design of the orchestration (routing, context management, step tracking, supervision) is in [`ORCHESTRATION.md`](ORCHESTRATION.md).
