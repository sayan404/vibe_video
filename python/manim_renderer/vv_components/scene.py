"""VVScene: the base class every generated storyboard scene extends.

Frame contract (checked by the TS validator and the probe):

    # Frame 3: Newton's second law
    self.begin_frame(3, 9.5)
    ... animations ...
    self.end_frame()

begin_frame records the planned duration (it comes from the narration). end_frame
waits out whatever time the animations did not use, checks the layout, fades the
frame's objects out and records the real timing. The timeline (planned vs real
times, how long the picture stood still, layout problems) is written as JSON to
$VV_TIMELINE_PATH when the scene finishes, and read back by the pipeline for
subtitles and quality checks.
"""

from __future__ import annotations

import json
import os
from typing import Any, Iterable

from manim import (
    DecimalNumber, FadeOut, Integer, MarkupText, MathTex, Mobject, Paragraph, Scene,
    SingleStringMathTex, Tex, Text, ThreeDScene, config,
)

from .layout import CAPTION

__all__ = ["VVScene", "VVScene3D", "TIMELINE_ENV"]

TIMELINE_ENV = "VV_TIMELINE_PATH"
END_FADE_SECONDS = 0.5
_TEXT_TYPES = (Text, MarkupText, Paragraph, MathTex, Tex, SingleStringMathTex, DecimalNumber, Integer)
_OFFSCREEN_TOL = 0.08
_CAPTION_TOL = 0.12
_OVERLAP_MIN_SHARE = 0.18


def _family_has_points(mob: Mobject) -> bool:
    return any(m.has_points() for m in mob.get_family())


def _visible(mob: Mobject) -> bool:
    for m in mob.get_family():
        if not m.has_points():
            continue
        try:
            if m.get_fill_opacity() > 0.02 or m.get_stroke_opacity() > 0.02:
                return True
        except Exception:
            return True  # images and other non-vector mobjects
    return False


def _bbox(mob: Mobject) -> tuple[float, float, float, float]:
    return (float(mob.get_left()[0]), float(mob.get_right()[0]),
            float(mob.get_bottom()[1]), float(mob.get_top()[1]))


def _describe(mob: Mobject) -> str:
    name = type(mob).__name__
    text = getattr(mob, "text", None) or getattr(mob, "tex_string", None)
    if isinstance(text, str) and text.strip():
        t = " ".join(text.split())
        return f'{name} "{t[:40]}{"..." if len(t) > 40 else ""}"'
    texts = _text_leaves([mob]) if not isinstance(mob, _TEXT_TYPES) else []
    if texts:
        return f"{name} containing {_describe(texts[0])}"
    return name


def _text_leaves(mobs: Iterable[Mobject]) -> list[Mobject]:
    """Top-most text-like mobjects (a MathTex counts once, not per glyph)."""
    out: list[Mobject] = []

    def walk(m: Mobject) -> None:
        if isinstance(m, _TEXT_TYPES):
            out.append(m)
            return
        for sub in m.submobjects:
            walk(sub)

    for m in mobs:
        walk(m)
    return out


class _VVFrames:
    """Narration-driven frame timing, a layout probe and a timeline report (mixed into a Scene)."""

    def setup(self) -> None:
        super().setup()
        self._vv_frames: list[dict[str, Any]] = []
        self._vv_issues: list[dict[str, Any]] = []
        self._vv_issue_keys: set[tuple] = set()
        self._vv_errors: list[str] = []
        self._vv_current: dict[str, Any] | None = None
        self._vv_in_wait = False
        self._vv_still_run = 0.0
        self._vv_longest_still = {"seconds": 0.0, "frameId": 0}
        self._vv_static_total = 0.0
        self._vv_keep: list[Mobject] = []

    # ---- frame contract -------------------------------------------------------

    def begin_frame(self, frame_id: int, duration: float) -> None:
        if self._vv_current is not None:
            self._vv_errors.append(
                f"begin_frame({frame_id}) called while frame {self._vv_current['frameId']} is still open "
                "(missing self.end_frame())"
            )
            self.end_frame(clear=False)
        expected = len(self._vv_frames) + 1
        if frame_id != expected:
            self._vv_errors.append(f"begin_frame({frame_id}) out of order: expected frame {expected}")
        self._vv_current = {
            "frameId": int(frame_id),
            "planned": float(duration),
            "start": float(self.time),
            "animated": 0.0,
            "static": 0.0,
            "longestStill": 0.0,
        }
        self._vv_still_run = 0.0

    def end_frame(self, clear: bool = True, keep: Iterable[Mobject] = ()) -> None:
        """Pad to the planned duration, check the layout, then fade out the frame's objects.

        keep: mobjects that stay on screen into the next frame (they are not faded).
        """
        cur = self._vv_current
        if cur is None:
            self._vv_errors.append("end_frame() called without a matching begin_frame()")
            return
        keep_list = list(keep) + self._vv_keep
        keep_family = {id(f) for k in keep_list for f in k.get_family()}
        to_clear = [m for m in self.mobjects if id(m) not in keep_family and _visible(m)] if clear else []
        fade = END_FADE_SECONDS if to_clear else 0.0

        remaining = cur["planned"] - (self.time - cur["start"]) - fade
        if remaining > 0.01:
            self.wait(remaining)
        self._check_layout()

        if to_clear:
            for m in to_clear:
                m.clear_updaters()
            self.play(*[FadeOut(m) for m in to_clear], run_time=fade)
        if clear:
            leftovers = [m for m in self.mobjects if id(m) not in keep_family]
            if leftovers:
                self.remove(*leftovers)

        cur["end"] = float(self.time)
        cur["actual"] = cur["end"] - cur["start"]
        cur["overrun"] = max(0.0, cur["actual"] - cur["planned"])
        if cur["overrun"] > 0.05:
            self._issue("overrun", f"animations take {cur['actual']:.1f}s but the narration allows {cur['planned']:.1f}s")
        self._vv_frames.append(cur)
        self._vv_current = None

    def wait_until(self, t: float) -> None:
        """Wait until `t` seconds into the current frame (a narration sentence's start).

        Does nothing if that time has passed; never waits into the frame's fade out.
        """
        cur = self._vv_current
        if cur is None:
            return
        limit = cur["planned"] - END_FADE_SECONDS
        remaining = min(float(t), limit) - (self.time - cur["start"])
        if remaining > 0.01:
            self.wait(remaining)

    def keep_on_screen(self, *mobs: Mobject) -> None:
        """Keep these mobjects across all later end_frame() calls (e.g. a running header)."""
        self._vv_keep.extend(mobs)

    # ---- time accounting ------------------------------------------------------

    def play(self, *args, **kwargs):
        t0 = self.time
        result = super().play(*args, **kwargs)
        if not self._vv_in_wait:
            self._note(animated=self.time - t0)
            self._check_layout()
        return result

    def wait(self, duration=1.0, stop_condition=None, frozen_frame=None):
        t0 = self.time
        moving = any(m.has_time_based_updater() for m in self.get_mobject_family_members())
        self._vv_in_wait = True
        try:
            result = super().wait(duration, stop_condition=stop_condition, frozen_frame=frozen_frame)
        finally:
            self._vv_in_wait = False
        dt = self.time - t0
        if moving and frozen_frame is not True:
            self._note(animated=dt)
        else:
            self._note(static=dt)
        return result

    def _note(self, animated: float = 0.0, static: float = 0.0) -> None:
        cur = self._vv_current
        if animated > 0:
            self._vv_still_run = 0.0
            if cur is not None:
                cur["animated"] += animated
        if static > 0:
            self._vv_static_total += static
            self._vv_still_run += static
            if cur is not None:
                cur["static"] += static
                cur["longestStill"] = max(cur["longestStill"], self._vv_still_run)
            if self._vv_still_run > self._vv_longest_still["seconds"]:
                self._vv_longest_still = {
                    "seconds": self._vv_still_run,
                    "frameId": cur["frameId"] if cur else 0,
                }

    # ---- layout probe ---------------------------------------------------------

    def _issue(self, kind: str, message: str, key: tuple | None = None) -> None:
        frame_id = self._vv_current["frameId"] if self._vv_current else 0
        k = (frame_id, kind, key if key is not None else message)
        if k in self._vv_issue_keys:
            return
        self._vv_issue_keys.add(k)
        self._vv_issues.append({"frameId": frame_id, "kind": kind, "message": message})

    def _check_layout(self) -> None:
        if os.environ.get("VV_LAYOUT_CHECK", "1") == "0":
            return
        half_w, half_h = config.frame_width / 2, config.frame_height / 2
        visible = [m for m in self._layout_mobjects() if _family_has_points(m) and _visible(m)]
        for m in visible:
            left, right, bottom, top = _bbox(m)
            if left < -half_w - _OFFSCREEN_TOL or right > half_w + _OFFSCREEN_TOL \
                    or bottom < -half_h - _OFFSCREEN_TOL or top > half_h + _OFFSCREEN_TOL:
                self._issue("offscreen",
                            f"{_describe(m)} goes off screen (x {left:.1f}..{right:.1f}, y {bottom:.1f}..{top:.1f}; "
                            f"visible area is x ±{half_w:.1f}, y ±{half_h:.1f})", key=("off", _describe(m)))
            elif bottom < CAPTION.top - _CAPTION_TOL:
                self._issue("caption_zone",
                            f"{_describe(m)} reaches y={bottom:.2f}, into the subtitle area (keep y > {CAPTION.top})",
                            key=("cap", _describe(m)))
        texts = [t for t in _text_leaves(visible) if _visible(t) and t.width > 0 and t.height > 0]
        for i in range(len(texts)):
            a = texts[i]
            al, ar, ab, at = _bbox(a)
            for j in range(i + 1, len(texts)):
                b = texts[j]
                bl, br, bb, bt = _bbox(b)
                ix = min(ar, br) - max(al, bl)
                iy = min(at, bt) - max(ab, bb)
                if ix <= 0 or iy <= 0:
                    continue
                smaller = min((ar - al) * (at - ab), (br - bl) * (bt - bb))
                if smaller > 0 and ix * iy / smaller >= _OVERLAP_MIN_SHARE:
                    self._issue("overlap", f"{_describe(a)} overlaps {_describe(b)}",
                                key=("ov", _describe(a), _describe(b)))

    def _layout_mobjects(self) -> list[Mobject]:
        return list(self.mobjects)

    # ---- report ---------------------------------------------------------------

    def vv_report(self) -> dict[str, Any]:
        total = float(self.time)
        if self._vv_current is not None:
            self._vv_errors.append(f"frame {self._vv_current['frameId']} was never closed with self.end_frame()")
        return {
            "version": 1,
            "frames": self._vv_frames,
            "issues": self._vv_issues,
            "errors": self._vv_errors,
            "totalDuration": total,
            "staticSeconds": self._vv_static_total,
            "staticShare": (self._vv_static_total / total) if total > 0 else 0.0,
            "longestStill": self._vv_longest_still,
        }

    def tear_down(self) -> None:
        super().tear_down()
        path = os.environ.get(TIMELINE_ENV)
        if path:
            with open(path, "w", encoding="utf-8") as f:
                json.dump(self.vv_report(), f, indent=2)


class VVScene(_VVFrames, Scene):
    """Scene with narration-driven frame timing, a layout probe and a timeline report."""


class VVScene3D(_VVFrames, ThreeDScene):
    """VVScene for 3D content (camera orientation, surfaces, 3D axes).

    Text that must stay readable is added with self.add_fixed_in_frame_mobjects(...),
    so it does not rotate with the camera. The layout probe checks only those
    fixed-in-frame objects: 3D objects are projected by the camera, so their world
    coordinates do not tell whether they are on screen.
    """

    def _layout_mobjects(self) -> list[Mobject]:
        fixed = getattr(self.renderer.camera, "fixed_in_frame_mobjects", set())
        return [m for m in self.mobjects if m in fixed]

