"""Dry run of a generated scene: lint it, run construct() without drawing a single
frame, and report errors, timing and layout problems as JSON.

    python -m vv_components.probe --script scene.py --scene StoryboardScene --out probe.json

Running the scene this way takes seconds (no frames are rasterised or encoded),
so mistakes are caught before the real render.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import tempfile
import time
import traceback
from typing import Any


def _runtime_error(exc: BaseException, script_path: str, source_lines: list[str]) -> dict[str, Any]:
    tb = traceback.extract_tb(exc.__traceback__)
    line = None
    code = None
    script_abs = os.path.abspath(script_path)
    for fr in tb:
        if os.path.abspath(fr.filename) == script_abs:
            line = fr.lineno
            code = source_lines[fr.lineno - 1].strip() if fr.lineno and fr.lineno <= len(source_lines) else fr.line
    formatted = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    return {
        "message": f"{type(exc).__name__}: {exc}",
        "line": line,
        "code": code,
        "traceback": formatted[-4000:],
    }


def run_probe(script_path: str, scene_name: str, media_dir: str | None = None) -> dict[str, Any]:
    from manim import config

    from vv_components.lint import lint_script

    started = time.time()
    with open(script_path, "r", encoding="utf-8") as f:
        source = f.read()
    report: dict[str, Any] = {"ok": False, "mode": "probe", "lint": None, "runtimeError": None, "timeline": None}

    lint = lint_script(source, scene_name)
    report["lint"] = lint
    if lint["errors"]:
        report["elapsedSeconds"] = time.time() - started
        return report

    config.write_to_movie = False
    config.save_last_frame = False
    config.disable_caching = True
    config.verbosity = "ERROR"
    config.progress_bar = "none"
    config.media_dir = media_dir or tempfile.mkdtemp(prefix="vv-probe-")

    scene = None
    try:
        spec = importlib.util.spec_from_file_location("vv_probe_scene", script_path)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load {script_path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cls = getattr(module, scene_name)
        scene = cls(skip_animations=True)
        scene.render()
    except BaseException as e:  # noqa: BLE001 - the script is untrusted; report everything
        if isinstance(e, KeyboardInterrupt):
            raise
        report["runtimeError"] = _runtime_error(e, script_path, source.splitlines())

    if scene is not None and hasattr(scene, "vv_report"):
        try:
            report["timeline"] = scene.vv_report()
        except Exception as e:  # report is best effort after a crash
            report["timeline"] = None
            report.setdefault("notes", []).append(f"timeline unavailable: {e}")
    report["ok"] = report["runtimeError"] is None
    report["elapsedSeconds"] = time.time() - started
    return report


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--script", required=True)
    ap.add_argument("--scene", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--media_dir", default=None)
    args = ap.parse_args()

    script_dir = os.path.dirname(os.path.abspath(args.script))
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    report = run_probe(args.script, args.scene, args.media_dir)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(report, f)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
