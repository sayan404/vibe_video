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

1.  **Node.js** (v18+)
2.  **Python** (3.10+)
3.  **FFmpeg** (Required by Manim)
4.  **LaTeX** (Optional, but recommended for Manim text rendering)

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

## Running the App

### Start the Dashboard
```bash
npm run dev:web
```
Open [http://localhost:3000](http://localhost:3000).

### Generating a Video
1.  Go to the dashboard.
2.  Click **"New Run"**.
3.  Enter a topic (e.g., "Binary Search", "Photosynthesis").
4.  The pipeline will execute phases sequentially:
    - **Phase 1**: Research
    - **Phase 2**: Storyboard
    - **Phase 3**: CodeGen
    - **Phase 4**: Render (Self-Healing active)
    - **Phase 5**: Critique
    - **Phase 6**: Iteration (if needed)
    - **Phase 7**: Export

## Project Structure

- `apps/web`: Next.js frontend.
- `services/`: Core logic for each phase.
  - `llm/claude.ts`: Shared Claude client (streaming, adaptive thinking, refusal fallback).
  - `gemini/`: Research, CodeGen and refinement agents (folder name is historical; they call Claude).
  - `nanobanana/`: Storyboard agent.
  - `critique/`: Video analysis agent.
  - `iteration/`: Refinement & Repair agents.
  - `pipeline/`: Orchestratation logic (`export.ts`).
- `python/`: Manim renderer entrypoint.
- `runs/`: Output artifacts for every run (git-ignored).

## Troubleshooting

- **Manim Render Error**: The pipeline has a self-healing loop (Phase 4). Check `runs/<id>/phase4.repair.log` or the dashboard status.
- **FFmpeg not found**: Ensure `ffmpeg` is in your system PATH.
