# Vibe Video: AI Orchestration, Technical Design

Status: **built in milestone 5** (see "As built" below). Companion to [`HLD.md`](HLD.md), section 3.
This document explains *how* the AI-routed orchestration works internally:

- **Routing:** how the path through the work is chosen.
- **Context management:** what each AI call sees and how it is assembled.
- **Step tracking:** how every unit of work is recorded, resumed and shown to the user.
- **Supervision:** how the system reacts when something goes wrong.

---

## 0. The idea in one picture

The AI decides *what* to do: which routes to use, and how to recover. Code decides *how* it is done safely: the exact steps, ordering, retries, budgets, persistence and limits.

```mermaid
flowchart TB
    subgraph AI["AI decides (flexible)"]
        P1["Planner - Opus<br/>scene specs + route per scene + options"]
        P2["Supervisor - Sonnet<br/>patches on exceptions"]
    end
    subgraph CODE["Code guarantees (rigid where it must be)"]
        C1["Graph compiler<br/>route choice -> exact nodes and edges"]
        C2["Guardrails<br/>allowed routes, budget, limits"]
        C3["Executor<br/>durable jobs, retries, leases"]
        C4["Context builder<br/>pulls exactly what each node needs"]
        C5["Tracker<br/>node states + event log"]
    end
    P1 --> C2 --> C1 --> C5
    C5 --> C3
    C3 --> C4
    C4 -->|"prompt"| LLM["Route handlers<br/>(Claude / sandbox / TTS)"]
    LLM -->|"outputs + events"| C5
    C5 -->|"exceptions"| P2
    P2 --> C2
```

---

## 1. Building blocks

### 1.1 Route definition (capability registry)

Every route is registered once in code. Here is a sketch of the type:

```ts
interface RouteDef<I, O> {
  name: string;                 // "scene.math"
  version: number;              // bump when the prompt or handler changes (part of cache keys)
  kind: "llm" | "sandbox" | "tts" | "human" | "system";
  resourceClass: "llm" | "render" | "io";   // which queue / concurrency pool
  model?: { id: string; effort: Effort };    // e.g. claude-sonnet-5-5 / high
  input: ZodSchema<I>;
  output: ZodSchema<O>;
  accepts?: SceneFeature[];     // what scene features this route can build (routing)
  tiers: ("free" | "paid")[];   // e.g. scene.3d is paid only
  recipe?: string[];            // node chain the graph compiler expands, e.g.
                                // ["build", "check", "preview", "qa.visual", "render.final"]
  context: ContextRecipe;       // what to pull (section 3)
  estimateCost(input: I): Money;
  timeoutSec: number;
  retry: RetryPolicy;
  handler(ctx: NodeContext<I>): Promise<O>;
}
```

The registry is also turned into a short **route catalog**, a few lines per route, that the planner and supervisor read. They can only name routes that appear in it. Their output schema uses a `z.enum(routeNames)`, so an unknown route is impossible.

### 1.2 Run-level objects

| Object | What it is | Where |
|---|---|---|
| `Brief` | Normalized prompt: topic, audience, level, language, length, must-cover points | `runs.brief` |
| `Plan` (versioned) | Scene specs + route choice per scene + options; what the user reviews | `plans` |
| `StyleModule` | Python constants and helpers (colors, fonts, zones) shared by all scenes | artifact |
| `Graph` | Nodes + edges, derived from the plan by the compiler and changed by patches | `nodes` + `graph_events` |
| `Blackboard` | All node outputs, as content-addressed artifacts | `artifacts` (disk + R2) |
| `SceneDossier` | Compact per-scene history: attempts, errors, QA findings, cost. Built by code | computed |

### 1.3 Scene spec (what the planner produces per scene)

```json
{
  "id": "s3",
  "title": "Proof by area",
  "goal": "Show a^2 + b^2 = c^2 using squares on each side",
  "route": "scene.math",
  "features": ["equation", "geometry", "transform"],
  "narration": ["Draw a square on each side.", "The two small areas add up to the big one."],
  "layout": { "main": "triangle with three squares", "caption": "equation" },
  "components": [{ "type": "EquationSteps", "steps": ["a^2 + b^2", "= c^2"] }],
  "startState": "right triangle from s2, centered",
  "endState": "equation highlighted in caption zone",
  "options": { "qa": "full", "complexity": "high" },
  "targetSeconds": 18
}
```

---

## 2. Routing

Routing happens at three moments. Each has an AI part and a code part.

```mermaid
flowchart TB
    subgraph R1["1. Plan-time routing"]
        A1["Code: feature detector suggests a route per scene<br/>(equations -> scene.math, code -> scene.code,<br/>components only -> scene.template)"]
        A2["Planner (Opus) picks the final route per scene<br/>from the catalog enum, sees the suggestions"]
        A1 --> A2
    end
    subgraph R2["2. Compile-time rules (code)"]
        B1{"all components exist<br/>in the library?"}
        B2["force scene.template<br/>(no LLM, cheapest)"]
        B3{"route allowed<br/>for the user's tier?"}
        B4["downgrade: scene.3d -> scene.custom"]
        B5{"fits the budget?"}
        B6["choose cheaper options:<br/>qa full -> light, skip qa.final"]
        B7["expand route recipe into nodes"]
        B1 -->|yes| B2 --> B7
        B1 -->|no| B3
        B3 -->|no| B4 --> B5
        B3 -->|yes| B5
        B5 -->|no| B6 --> B7
        B5 -->|yes| B7
    end
    subgraph R3["3. Run-time re-routing"]
        C1["Supervisor patch: reroute_scene / split_scene / simplify_scene"]
        C2["Guardrails validate, compiler supersedes old nodes<br/>and creates new ones"]
        C1 --> C2
    end
    R1 --> R2
    R2 --> EXE["Executor"]
    EXE -->|"exceptions"| R3
    R3 --> EXE
```

### 2.1 From plan to graph (graph compiler)

The planner **does not write raw graph nodes**. It chooses routes and options per scene, and the compiler turns those choices into an exact graph. As a result:

- Every graph is structurally valid: no missing steps, no cycles.
- The planner spends tokens on teaching decisions, not on graph plumbing.
- Changing a route's recipe changes every future graph consistently.

The compiler produces:

```
global:   narrate.s1 .. narrate.sN   (parallel, after user_review)
per scene sK, using route R and R.recipe:
          sK.build(R) -> sK.check -> sK.preview -> sK.qa (if options.qa != none) -> sK.final
          edges: narrate.sK -> sK.build   (timings needed)
                 sK-1.build -> sK.build   only if specs share state (startState refers to sK-1)
end:      all sK.final -> assemble -> qa.final (optional) -> deliver
```

Node ids are stable and versioned: `s3.build@v1`. A re-route creates `s3.build@v2`, and the old version becomes `superseded`.

---

## 3. Context management (pull, not push)

### 3.1 Principles

1. **Nodes do not share a chat history.** Every LLM node gets a fresh, purpose-built prompt. Nothing accumulates, so costs stay flat and nothing goes stale.
2. **Pull by reference.**
   - A job's payload is only `{runId, nodeId}`.
   - The node's inputs are artifact *keys*, resolved when it runs.
   - Re-running a node pulls exactly the same inputs, which keeps nodes idempotent.
3. **Each route declares a context recipe.** The recipe lists what the route needs, with a token budget per slot.
4. **Stable order for prompt caching.** Static content goes first, then run-level content, then node-specific content. Cache breakpoints sit after the first two blocks, so every scene in a run reuses them.

### 3.2 Context layers and caching

```mermaid
flowchart TB
    subgraph PROMPT["Prompt assembled for one LLM node (top = most stable)"]
        direction TB
        L0["System: route role + rules + output schema<br/>(per route version)"]
        L1["Block 1: Knowledge pack<br/>Manim API sheet for pinned version + component catalog<br/>+ layout rules + pitfalls + route specialist pack"]
        BP1(["cache breakpoint 1 - shared by all runs"])
        L2["Block 2: Run context<br/>brief summary + style module + plan outline<br/>(titles + one line per scene)"]
        BP2(["cache breakpoint 2 - shared by all nodes in this run"])
        L3["Block 3: Node context<br/>this scene spec + neighbor start/end states<br/>+ narration timings + previous attempt + error tail<br/>+ probe report + matching past fixes + 2 frames"]
        L0 --> L1 --> BP1 --> L2 --> BP2 --> L3
    end
    KP[("Knowledge pack<br/>versioned files")] --> L1
    RB[("Run blackboard<br/>artifacts")] --> L2
    RB --> L3
    FM[("fix_memory<br/>pg_trgm search")] --> L3
```

### 3.3 Context recipes per route

| Route | Pulls | Token caps (approx.) |
|---|---|---|
| `intake` | raw prompt, tier limits | 2k |
| `plan` | brief, route catalog, component catalog, research notes (if any), tier limits, route suggestions | 12k |
| `scene.*` build | knowledge pack + specialist pack (cached), run context (cached), this spec, end state of the previous scene and start state of the next, narration word timings | 8k dynamic |
| `fix` | cached blocks + spec + current scene code + **last 40 lines** of the error + probe report + top 3 fix-memory matches | 6k dynamic |
| `fix.expert` | same as `fix` + summaries of earlier attempts (from the dossier) | 8k dynamic |
| `qa.visual` | spec (goal, narration, layout) + 2 key frames at 960 px + probe report | 3k + images |
| `supervisor` | event(s) + scene dossier(s) + remaining budget + allowed actions + route catalog | 6k |
| `refine` (user edit) | user request + plan outline + affected scene specs | 5k |

- **Truncation is deterministic.** Each slot has a cap and an overflow rule: error tails keep the last N lines; code over the cap sends only the failing function plus a diff summary; frames are downscaled. The same inputs always produce the same prompt, which keeps caching and debugging predictable.

### 3.4 Memory tiers

| Tier | Scope | Lifetime | Content |
|---|---|---|---|
| Knowledge pack | Global | Versioned with each release | API sheet, components, rules, pitfalls |
| Fix memory | Global | Grows over time | `(error_signature -> change)`, success counts |
| Run blackboard | One run | Forever (finals) / 14 d (previews) | Brief, plan, specs, code, renders, timings, reports |
| Scene dossier | One scene | Computed on demand | Attempts, errors, QA, cost: code-made summaries, **no LLM** |
| Node scratch | One attempt | Deleted after the node | Temp files in the sandbox |

**Fix-memory retrieval (free, inside Postgres):**

```mermaid
flowchart LR
    E["Python traceback"] --> N["Normalize (code)<br/>exception type + message with names/numbers stripped<br/>+ Manim symbol from the top frame"]
    N --> S["error_signature<br/>e.g. AttributeError + Axes.get_graph + missing attr"]
    S --> Q1{"exact match?"}
    Q1 -->|yes| T["top 3 by success_count"]
    Q1 -->|no| Q2["pg_trgm similarity > 0.6"]
    Q2 --> T
    T --> CTX["inserted into the fix prompt"]
    OK["fix succeeded"] --> UPS["upsert fix_memory<br/>success_count + 1"]
    UPS --> PROM{"seen in 5+ runs?"}
    PROM -->|yes| PACK["candidate for the knowledge-pack pitfalls<br/>(reviewed before the next release)"]
```

---

## 4. Step tracking

### 4.1 Node lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: created by compiler or patch
    pending --> ready: all dependencies succeeded or skipped
    ready --> running: job claimed (lease)
    running --> succeeded: output validated + saved
    running --> failed_retryable: transient error
    failed_retryable --> ready: backoff elapsed
    running --> failed: retries exhausted or non-retryable
    running --> ready: lease expired (worker died)
    pending --> skipped: patch skip_node
    ready --> skipped: patch skip_node
    pending --> superseded: patch reroute / split
    ready --> superseded: patch reroute / split
    failed --> superseded: patch reroute / split
    pending --> cancelled: run cancelled
    ready --> cancelled: run cancelled
    succeeded --> [*]
    failed --> [*]
    skipped --> [*]
    superseded --> [*]
    cancelled --> [*]
```

### 4.2 Tables

- **`nodes`:** the current state, used for scheduling.
  - Columns: `run_id, node_id, route, route_version, scene_id, status, attempts, pending_deps, input_keys, output_key, cost_usd, started_at, finished_at, last_error_class`.
- **`edges`:** `run_id, from_node, to_node, optional`.
- **`graph_events`:** append-only history, the source of truth for audit and replay.
  - Columns: `seq, run_id, at, kind, node_id, actor, data`.
  - `kind` is one of `node_created | node_ready | node_started | node_succeeded | node_failed | node_skipped | node_superseded | patch_proposed | patch_rejected | patch_applied | budget_updated | question_asked | question_answered`.
  - `actor` is one of `compiler | executor | supervisor | user | system`.

### 4.3 One node execution, end to end

```mermaid
sequenceDiagram
    autonumber
    participant Q as nodes table = queue (llm / render / io)
    participant X as Executor
    participant DB as Postgres
    participant CB as Context builder
    participant H as Route handler
    participant AI as Claude / sandbox / TTS
    participant BB as Blackboard (artifacts)

    Q->>X: claim ready node (SKIP LOCKED), lease 60 s renewed every 20 s
    X->>DB: load node, check status
    alt already succeeded or superseded
        X->>Q: ack (idempotent no-op)
    else ready
        X->>DB: TX: status running, event node_started
        X->>CB: build context (route recipe, input keys)
        CB->>BB: pull artifacts by key
        CB->>DB: fix_memory / dossier when the recipe asks
        CB-->>X: prompt blocks with cache breakpoints
        X->>X: budget check (estimate vs remaining)
        X->>H: run handler
        H->>AI: call (stream) or sandbox command
        AI-->>H: result + usage
        H->>H: validate output against schema
        H->>BB: save output (content-addressed key)
        X->>DB: TX: node succeeded + llm_calls cost + budget_updated<br/>+ decrement pending_deps of children + mark ready children
        X->>Q: ack
    end
    Note over X,DB: on error: classify, then TX failed_retryable (re-enqueue with backoff)<br/>or failed + event for the supervisor router
```

### 4.4 Guarantees

- **Exactly-once effects, at-least-once execution.** A job may run twice (lease expiry). Content-addressed outputs and the status check at the start make the second run harmless. Ledger writes use idempotency keys.
- **Atomic transitions.** Finishing a node, saving its cost, unlocking its children and enqueueing them happen in **one transaction**. The node rows are themselves the queue, so this is possible.
- **Crash recovery.** On restart nothing special runs. Expired leases re-deliver jobs, and `nodes` already holds the current state. `graph_events` can rebuild it if needed.
- **Concurrency.**
  - Queues per resource class: `llm` (for example 6 parallel), `render` (2, the sandbox slots), `io` (4).
  - Paid jobs carry a higher priority.
  - One run can't take all the slots: at most 3 of its jobs run at once.

### 4.5 Progress for the user (derived from tracking)

- **Progress** = Σ weight(succeeded nodes) / Σ weight(non-superseded nodes). Renders weigh more than LLM calls.
- **SSE events** come from `NOTIFY run_events`:
  - `scene s3: building (math route)`
  - `scene s3: preview ready` (with a thumbnail)
  - `scene s3: re-routed to template (simpler version)`
- The admin view shows the full graph with each node's status, attempts, cost and every patch with its reason.

---

## 5. Supervision

### 5.1 Event routing: code first, AI only when needed

```mermaid
flowchart TB
    EV["Event"] --> CL{"classify (code)"}
    CL -->|"transient: network, 429, 5xx, lease expiry"| RT["retry with backoff (code)"]
    CL -->|"first check or render failure of a scene"| FX["enqueue fix node (code)"]
    CL -->|"QA minor issues only"| AC["accept, log finding (code)"]
    CL -->|"second failure of the same scene"| SUP
    CL -->|"QA major issue (wrong meaning, unreadable)"| SUP
    CL -->|"budget below 25 percent"| SUP
    CL -->|"narration longer than allowed"| SUP
    CL -->|"user refine request / answer to a question"| SUP
    CL -->|"render OOM or timeout after lower-quality retry"| SUP
    SUP["Supervisor call (Sonnet)<br/>one per run at a time, events batched 5 s"]
    SUP --> GV{"guardrails valid?"}
    GV -->|yes| AP["apply patch in one TX<br/>supersede / create / skip nodes, enqueue ready"]
    GV -->|"no, first time"| SUP2["re-ask once with the violations"]
    SUP2 --> GV2{"valid?"}
    GV2 -->|yes| AP
    GV2 -->|no| DF["code default: accept_degraded for affected scenes"]
```

### 5.2 Supervisor call, technically

- **Model:** Sonnet 5.5, effort medium. Structured output with the `Patch` schema.
- **Single flight per run:** an advisory lock on the run, `pg_advisory_xact_lock(runId)`. Events that arrive within 5 s are batched into one call, so three failing scenes cost one supervisor call, not three.
- **Input (section 3.3 recipe):**
  - The triggering events.
  - The dossier of each affected scene: spec, attempts with error classes and one-line summaries, last probe report, QA findings, cost so far.
  - Remaining budget, limits left (patches per scene, supervisor calls per run), user tier.
  - The route catalog and the **allowed actions for this event type**.
- **Output:**

```ts
type Patch = {
  reason: string;                       // shown in the admin trace
  actions: Array<
    | { type: "reroute_scene"; scene: string; route: RouteName; hint?: string }
    | { type: "split_scene"; scene: string; into: SceneSpecDraft[] }   // max 3
    | { type: "simplify_scene"; scene: string; changes: string }
    | { type: "escalate_fix"; scene: string }                          // fix.expert (Opus)
    | { type: "renarrate_scene"; scene: string; maxSeconds: number }
    | { type: "accept_degraded"; scene: string }
    | { type: "skip_node"; node: string }                              // only optional nodes
    | { type: "ask_user"; question: string; options?: string[] }
  >;
};
```

### 5.3 Guardrails (validated in code before applying)

| Rule | Example rejection |
|---|---|
| Action allowed for this event type | `split_scene` in response to a network error |
| Route exists and is allowed for the tier | `scene.3d` for a free user |
| Cost fits the remaining budget (registry estimates) | `escalate_fix` with 3% budget left |
| Limits: 3 patches per scene, 10 supervisor calls per run, 60 nodes per run, 3 sub-scenes per split | a 4th patch on s3 |
| Approved content is protected | dropping or rewriting an approved scene's meaning without `ask_user` |
| Duration stays within the tier limit | splits that push a free video over 60 s |
| `skip_node` only on optional nodes | skipping `s2.check` |
| Graph stays acyclic | a patch creating `s4 -> s3 -> s4` |

### 5.4 The escalation ladder (default policy)

The supervisor is told about this ladder, and the guardrails enforce its order: Opus comes only after a cheaper re-route or simplification has been tried, and degrading is always available.

```mermaid
flowchart LR
    F1["1. fix (Sonnet)"] --> F2["2. supervisor: reroute / simplify / split"]
    F2 --> F3["3. fix.expert (Opus), once"]
    F3 --> F4["4. accept_degraded<br/>last rendered version or title card + narration,<br/>partial refund"]
```

### 5.5 Human in the loop (`ask_user`)

- A `questions` row is created, the run becomes `NEEDS_INPUT`, and an SSE prompt is sent (plus an email if nobody is watching).
- Other scenes **keep building**. Only the affected sub-graph waits.
- If the user hasn't answered after 48 h, a code default applies: the supervisor's suggested default option, or `accept_degraded`.

### 5.6 Worked example: scene s3 fails twice

```mermaid
sequenceDiagram
    autonumber
    participant X as Executor
    participant DB as Postgres
    participant SUP as Supervisor (Sonnet)
    participant G as Guardrails + compiler
    participant U as User (SSE)

    X->>DB: s3.check failed (LaTeX error) - event node_failed
    DB->>X: router: first failure of s3, enqueue s3.fix@v1 (code)
    X->>DB: s3.fix@v1 succeeded, s3.check re-run failed again (same signature)
    DB->>SUP: second failure of s3: dossier + budget 61 percent + allowed actions
    SUP-->>G: Patch: reroute_scene s3 -> scene.template (EquationSteps), reason "custom LaTeX keeps failing"
    G->>G: validate: route allowed, cost ok, 1 of 3 patches, approved meaning unchanged
    G->>DB: TX: s3.*@v1 superseded, create s3.build@v2 (template) ... s3.final@v2, events patch_applied
    DB-->>U: "Scene 3 switched to a simpler equation layout"
    X->>DB: s3.build@v2 ... s3.final@v2 succeeded
    X->>DB: assemble becomes ready (all scenes final)
```

---

## 6. Refinements after delivery (same machinery)

A user request such as *"slow down scene 2 and add a graph after it"*:

1. **Supervisor in refine mode** (Sonnet). It gets the request, the plan outline and the affected specs, and returns a patch: `simplify_scene s2 (pace)` and `split_scene s2 -> s2, s2b (scene.graph)`.
2. **Estimate and confirm.** Guardrails estimate the cost, and the user sees "~12 credits" and confirms. Credits are reserved.
3. **Rebuild only what changed.** The compiler creates nodes only for s2 and s2b, plus `narrate.s2b` and `assemble`. Every other scene reuses its cached `final` render (cache by code hash).
4. **Settle and deliver.** A new version of the video is delivered, at 3x the actual cost.

---

## 7. Where each concern lives (as built, milestone 5)

| Module | Responsibility |
|---|---|
| `services/studio/schemas.ts` | Brief, scene spec, plan, QA verdict, supervisor patch, refine edits (structured outputs) |
| `services/studio/registry.ts` | Steps (queue, retries, cost profile) and scene routes (base class, knowledge section, catalog text) |
| `services/studio/compiler.ts` | Scene chains, build rounds, fix-and-recheck patches, step ids |
| `services/studio/guardrails.ts` | Plan and supervisor-patch validation, limits, safe default patch |
| `services/studio/steps/*.ts` | Handlers: `planning` (intake, research, plan), `scene` (narrate, build, check, fix, render, qa, degrade), `supervise`, `deliver` (assemble, qafinal, deliver), `refine` |
| `services/studio/db.ts` | `plans`, `scenes` (one row per version), `questions`, `fix_memory` |
| `services/studio/runs.ts` | API: create, answer, edit / regenerate / approve plan, cancel, discard, refine, view |
| `services/studio/templateScript.ts` | `TemplateScene` scripts (SPEC as a Python literal), title-card fallback |
| `services/knowledge/scene-*.md` | One-scene contract and route notes, joined with the shared guide sections |
| `services/orchestrator/store.ts` | Graph patches, dependency recount, scene-failure escalation |
| `python/.../vv_components/template.py` | `TemplateScene`, safe formula parsing; `VVScene3D` in `scene.py` |

### As built: differences from the design above

- No separate 480p preview render: `render` renders the final quality once and `qa` checks two
  frames of it (middle and end). Major findings go to the supervisor.
- Node ids: `narrate.s3.v1`, `build.s3.v1`, `check.s3.v1.1`, `fix.s3.v1.1`, `render.s3.v1`,
  `qa.s3.v1`, `supervise.s3.1`, `degrade.s3.v2`, `assemble.r0`, `qafinal.r0`, `deliver.r0`.
  A node's `route` is its handler; the scene route (`scene.math`, ...) lives on the scene row.
- A scene step that fails for good does not fail the run: the store creates a `supervise` step
  for the scene, and the run's failure status ignores escalated scene steps.
- Check: the first error adds a `fix` and a new `check` in front of the render; a second failure
  goes to the supervisor. Quality problems (layout, still time, overrun) get one fix; if that fix
  breaks the script, the last clean script is rendered.
- Supervisor: one action per scene, validated (allowed per trigger, at most 3 changes per scene,
  10 calls per run, budget, length, 60 active steps, expert fix only after a cheaper action). An
  invalid answer is sent back once, then `accept_degraded` is used. If even the title-card
  fallback fails, the scene is left out and reported.
- Each scene clip carries its own narration (padded with silence), so assembly is a plain
  concat; captions are timed per scene from the real audio length.
- A worker running the fake AI only runs test runs (`fakeAi`), and real workers refuse them.

### Original module plan

| Module | Responsibility |
|---|---|
| `services/orchestrator/registry.ts` | `RouteDef`s, route catalog text, cost estimates |
| `services/orchestrator/compiler.ts` | Plan or patch → nodes and edges (recipes, superseding, version ids) |
| `services/orchestrator/guardrails.ts` | Validation of plans and patches (section 5.3) |
| `services/orchestrator/executor.ts` | Workers per resource class, leases, retries, watchdog (built in milestone 3) |
| `services/orchestrator/context.ts` | Context recipes, layer assembly, cache breakpoints, truncation |
| `services/orchestrator/router.ts` | Event classification (section 5.1), batching, single flight |
| `services/orchestrator/supervisor.ts` | Dossier building, supervisor call, patch retry, code defaults |
| `services/orchestrator/store.ts` | `runs` / `nodes` / `edges` / `graph_events` writes, claiming, transitions (built in milestone 3) |
| `services/orchestrator/routes/*` | One handler per route (`intake`, `plan`, `scene.math`, ...) |
| `services/memory/fixMemory.ts` | Error signatures, pg_trgm retrieval, upsert, promotion report |
| `services/llm/claude.ts` (existing) | Model calls, structured output, usage → `llm_calls` |
| `services/pipeline/render.ts` → `SandboxRunner` | All sandbox execution (local and docker backends) |

---

## 8. Why this design (trade-offs)

| Choice | Alternative | Why this one |
|---|---|---|
| AI picks routes, code compiles the graph | AI writes the whole graph | Always valid graphs, fewer tokens, consistent steps |
| Event-driven supervisor (short calls) | One long-running agent loop | Survives crashes (state is in the DB), cheaper (called only on exceptions), easy to bound |
| Pull context by reference, fresh prompt per node | Shared growing chat history | Flat cost, cacheable, reproducible, no stale context |
| Code-first event routing | Supervisor sees every event | Most events are routine; skipping the LLM saves cost and time |
| Postgres engine (node rows are the queue) | pg-boss / Temporal / Inngest | Zero extra services on the free VM; step state and queue can never disagree; can be swapped later behind the `Workflow` interface |
