"""Tested building blocks for school Math and Physics explainers.

Every component is a VGroup: position it with layout.fit_in / place_in (or the
usual next_to / move_to) and animate it with Create, Write, FadeIn, etc. Helper
methods return Animations so they can go straight into self.play(...).
"""

from __future__ import annotations

import math
from typing import Callable, Iterable, Sequence

import numpy as np
from manim import (
    BLUE, BLUE_E, DOWN, GREEN, GREY_B, GREY_C, LEFT, ORANGE, ORIGIN, PI, RED, RIGHT, TAU,
    UP, WHITE, YELLOW, Angle, Animation, Arrow, Axes, Circumscribe, Create, CurvedArrow,
    DashedLine, Dot, FadeIn, Indicate, Line, NumberLine, Polygon, Rectangle, RightAngle,
    RoundedRectangle, Square, SurroundingRectangle, Text, ValueTracker, VGroup, VMobject,
    Write, always_redraw,
)

from .layout import CAPTION, MAIN, fit_in, place_in, zone
from .tex import Formula, Label, latex_available

__all__ = [
    "Header", "TitleCard", "StepEquation", "NumberLineDiagram", "FractionBar",
    "LabeledTriangle", "FunctionGraph", "ForceArrow", "FreeBodyDiagram",
    "LensRayDiagram", "RefractionDiagram", "FormulaBox", "CaptionBar",
    "BulletList", "TextBlock", "CodeWalkthrough",
]


def _unit(v) -> np.ndarray:
    v = np.array(v, dtype=float)
    n = np.linalg.norm(v)
    return v / n if n > 1e-9 else np.array([1.0, 0.0, 0.0])


def _p(x: float, y: float) -> np.ndarray:
    return np.array([float(x), float(y), 0.0])


def _number_label_constructor():
    """NumberLine/Axes tick labels: MathTex with LaTeX, Text without."""
    from manim import MathTex
    return MathTex if latex_available() else Text


# ---- 1. Title card and header --------------------------------------------------

def Header(text: str, font_size: float = 40, color=WHITE) -> Text:
    """A frame heading placed in the TITLE zone."""
    t = Text(text, font_size=font_size, color=color, weight="BOLD")
    return place_in(t, "title", ORIGIN, buff=0.05)


class TitleCard(VGroup):
    """Opening card: big title, optional subtitle (e.g. 'CBSE Class 9 · Physics'), underline."""

    def __init__(self, title: str, subtitle: str | None = None, color=YELLOW, **kwargs):
        super().__init__(**kwargs)
        self.title = Text(title, font_size=60, color=color, weight="BOLD")
        parts: list = [self.title]
        self.underline = Line(LEFT, RIGHT, color=color, stroke_width=4)
        self.underline.width = min(self.title.width, 9)
        parts.append(self.underline)
        self.subtitle = None
        if subtitle:
            self.subtitle = Text(subtitle, font_size=32, color=GREY_B)
            parts.append(self.subtitle)
        self.add(*parts)
        self.arrange(DOWN, buff=0.3)
        fit_in(self, "main", buff=0.4)


# ---- 2. Step-by-step equation ---------------------------------------------------

class StepEquation(VGroup):
    """Worked solution shown one line at a time.

    steps: LaTeX strings, e.g. [r"\\frac{1}{2}+\\frac{1}{3}", r"=\\frac{3}{6}+\\frac{2}{6}", r"=\\frac{5}{6}"]
    notes: optional short words shown to the right of each step (same length as steps).
    """

    def __init__(self, steps: Sequence[str], notes: Sequence[str] | None = None, where="main",
                 font_size: float = 44, color=WHITE, note_color=GREY_B, **kwargs):
        super().__init__(**kwargs)
        self.lines = VGroup()
        for i, s in enumerate(steps):
            row = VGroup(Formula(s, font_size=font_size, color=color))
            if notes and i < len(notes) and notes[i]:
                row.add(Text(notes[i], font_size=font_size * 0.55, color=note_color))
                row.arrange(RIGHT, buff=0.5)
            self.lines.add(row)
        self.lines.arrange(DOWN, aligned_edge=LEFT, buff=0.35)
        self.add(self.lines)
        fit_in(self, where, buff=0.2)

    def step(self, i: int, run_time: float = 1.2) -> Animation:
        return Write(self.lines[i], run_time=run_time)

    def steps(self, run_time_each: float = 1.2) -> list[Animation]:
        return [self.step(i, run_time_each) for i in range(len(self.lines))]

    def highlight(self, i: int, color=YELLOW) -> Animation:
        return Circumscribe(self.lines[i], color=color)


# ---- 3. Number line ---------------------------------------------------------------

class NumberLineDiagram(VGroup):
    """Number line with tick numbers, plus marked points and jump arrows."""

    def __init__(self, x_range=(-5, 5, 1), length: float = 11, where="main",
                 include_numbers: bool = True, font_size: float = 30, **kwargs):
        super().__init__(**kwargs)
        self.line = NumberLine(
            x_range=list(x_range), length=length, include_numbers=include_numbers,
            include_tip=False, font_size=font_size, label_constructor=_number_label_constructor(),
        )
        self.add(self.line)
        fit_in(self, where, buff=0.3)
        self.marks = VGroup()
        self.add(self.marks)

    def n2p(self, x: float) -> np.ndarray:
        return self.line.number_to_point(x)

    def mark(self, x: float, label: str | None = None, color=YELLOW) -> VGroup:
        """Dot at x with an optional label above it; returns the new mark (add/animate it)."""
        g = VGroup(Dot(self.n2p(x), color=color, radius=0.09))
        if label:
            g.add(Formula(label, font_size=34, color=color).next_to(g[0], UP, buff=0.25))
        self.marks.add(g)
        return g

    def jump(self, a: float, b: float, label: str | None = None, color=ORANGE) -> VGroup:
        """Curved arrow above the line from a to b (e.g. 'add 3' as a hop)."""
        start, end = self.n2p(a) + UP * 0.15, self.n2p(b) + UP * 0.15
        arc = CurvedArrow(start, end, angle=-PI / 2 if b >= a else PI / 2, color=color)
        g = VGroup(arc)
        if label:
            g.add(Formula(label, font_size=30, color=color).next_to(arc, UP, buff=0.12))
        self.marks.add(g)
        return g


# ---- 4. Fraction bar ----------------------------------------------------------------

class FractionBar(VGroup):
    """A bar split into `denominator` equal parts with `numerator` parts shaded."""

    def __init__(self, numerator: int, denominator: int, width: float = 6, height: float = 0.7,
                 color=BLUE, show_label: bool = True, **kwargs):
        super().__init__(**kwargs)
        if denominator <= 0 or numerator < 0:
            raise ValueError("FractionBar needs denominator > 0 and numerator >= 0")
        self.numerator, self.denominator = numerator, denominator
        part_w = width / denominator
        self.parts = VGroup(*[
            Rectangle(width=part_w, height=height, stroke_color=WHITE, stroke_width=2,
                      fill_color=color, fill_opacity=0.85 if i < numerator else 0.0)
            for i in range(denominator)
        ]).arrange(RIGHT, buff=0)
        self.add(self.parts)
        self.label = None
        if show_label:
            self.label = Formula(rf"\frac{{{numerator}}}{{{denominator}}}", font_size=40, color=color)
            self.label.next_to(self.parts, LEFT, buff=0.4)
            self.add(self.label)

    def shade(self, k: int, color=GREEN) -> Animation:
        """Animate shading the first k parts in another colour."""
        from manim import AnimationGroup
        return AnimationGroup(*[p.animate.set_fill(color, opacity=0.85) for p in self.parts[:k]], lag_ratio=0.15)

    def split(self, factor: int, color=BLUE) -> "FractionBar":
        """The same amount drawn with `factor` times more parts (equivalent fraction)."""
        bar = FractionBar(self.numerator * factor, self.denominator * factor,
                          width=self.parts.width, height=self.parts.height, color=color,
                          show_label=self.label is not None)
        bar.move_to(self)
        return bar


# ---- 5. Labelled triangle with angle marks -------------------------------------------

class LabeledTriangle(VGroup):
    """Triangle with vertex labels, optional side labels, right-angle and angle marks.

    points: three (x, y) vertices in arbitrary units; the triangle is scaled to fit `where`.
    side_labels: labels for sides BC, CA, AB (opposite A, B, C), None to skip one.
    right_angle_at: vertex index (0, 1, 2) that gets a right-angle square.
    angle_labels: {vertex index: label} arcs, e.g. {1: r"\\theta"}.
    """

    def __init__(self, points=((0, 0), (4, 0), (0, 3)), labels=("A", "B", "C"),
                 side_labels: Sequence[str | None] | None = None, right_angle_at: int | None = None,
                 angle_labels: dict | None = None, where="main", color=BLUE, max_size: float = 4.5, **kwargs):
        super().__init__(**kwargs)
        pts = [_p(x, y) for x, y in points]
        span = max(max(abs(a - b) for a, b in zip(p, q)) for p in pts for q in pts) or 1
        k = max_size / span
        centre = sum(pts) / 3
        self.vertices_pts = [(p - centre) * k for p in pts]
        A, B, C = self.vertices_pts
        self.triangle = Polygon(A, B, C, color=color, stroke_width=4)
        self.add(self.triangle)
        centroid = (A + B + C) / 3

        self.vertex_labels = VGroup()
        for p, name in zip(self.vertices_pts, labels or ()):
            if name:
                lab = Formula(name, font_size=38)
                lab.move_to(p + _unit(p - centroid) * 0.45)
                self.vertex_labels.add(lab)
        self.add(self.vertex_labels)

        self.side_labels = VGroup()
        if side_labels:
            sides = [(B, C), (C, A), (A, B)]
            for (p, q), text in zip(sides, side_labels):
                if not text:
                    continue
                mid = (p + q) / 2
                lab = Formula(text, font_size=34, color=YELLOW)
                lab.move_to(mid + _unit(mid - centroid) * 0.45)
                self.side_labels.add(lab)
        self.add(self.side_labels)

        self.angle_marks = VGroup()
        if right_angle_at is not None:
            v, a, b = self._corner(right_angle_at)
            self.angle_marks.add(RightAngle(Line(v, a), Line(v, b), length=0.3, color=WHITE))
        for idx, text in (angle_labels or {}).items():
            v, a, b = self._corner(idx)
            arc = Angle(Line(v, a), Line(v, b), radius=0.55, color=ORANGE)
            self.angle_marks.add(arc)
            if text:
                bis = _unit(_unit(a - v) + _unit(b - v))
                self.angle_marks.add(Formula(text, font_size=30, color=ORANGE).move_to(v + bis * 0.95))
        self.add(self.angle_marks)
        fit_in(self, where, buff=0.3)

    def _corner(self, idx: int):
        v = self.vertices_pts[idx]
        a = self.vertices_pts[(idx + 1) % 3]
        b = self.vertices_pts[(idx + 2) % 3]
        # Angle() measures counter-clockwise from line1 to line2: order them for the interior angle.
        if np.cross(a - v, b - v)[2] < 0:
            a, b = b, a
        return v, a, b

    def build(self, run_time: float = 2.0) -> list[Animation]:
        """Draw the triangle, then labels, then marks."""
        anims: list[Animation] = [Create(self.triangle, run_time=run_time)]
        if len(self.vertex_labels):
            anims.append(FadeIn(self.vertex_labels, run_time=0.6))
        if len(self.side_labels):
            anims.append(FadeIn(self.side_labels, run_time=0.6))
        if len(self.angle_marks):
            anims.append(Create(self.angle_marks, run_time=0.8))
        return anims


# ---- 6. Function graph with a moving tangent -------------------------------------------

class FunctionGraph(VGroup):
    """Axes + plotted function, with an optional tangent that slides along the curve."""

    def __init__(self, func: Callable[[float], float], x_range=(-3, 3, 1), y_range=(-2, 6, 1),
                 x_length: float = 7, y_length: float = 4.6, label: str | None = None, where="main",
                 color=BLUE, include_numbers: bool = True, **kwargs):
        super().__init__(**kwargs)
        self.func = func
        self.axes = Axes(
            x_range=list(x_range), y_range=list(y_range), x_length=x_length, y_length=y_length,
            tips=False,
            axis_config={"include_numbers": include_numbers, "font_size": 24,
                         "label_constructor": _number_label_constructor()},
        )
        self.graph = self.axes.plot(func, color=color, x_range=[x_range[0], x_range[1]])
        self.add(self.axes, self.graph)
        self.graph_label = None
        if label:
            self.graph_label = Formula(label, font_size=34, color=color)
            self.graph_label.next_to(self.axes, UP, buff=0.1).align_to(self.axes, RIGHT)
            self.add(self.graph_label)
        fit_in(self, where, buff=0.2)
        self.x_tracker: ValueTracker | None = None

    def slope_at(self, x: float, h: float = 1e-4) -> float:
        return (self.func(x + h) - self.func(x - h)) / (2 * h)

    def tangent(self, x0: float, color=YELLOW, show_slope: bool = True) -> VGroup:
        """Tangent line + point at x0 that follows self.x_tracker; animate with move_tangent()."""
        self.x_tracker = ValueTracker(x0)
        tracker = self.x_tracker
        axes = self.axes
        x_min, x_max = axes.x_range[0], axes.x_range[1]

        y_min, y_max = axes.y_range[0], axes.y_range[1]

        def line():
            x = tracker.get_value()
            m = self.slope_at(x)
            dx = min(1.5, 1.5 / max(1.0, abs(m)))
            xa, xb = max(x_min, x - dx), min(x_max, x + dx)
            y0 = self.func(x)
            # Clip to the plot box so a steep or low tangent never leaves the axes.
            if abs(m) > 1e-9:
                lo, hi = sorted((x + (y_min - y0) / m, x + (y_max - y0) / m))
                xa, xb = max(xa, lo), min(xb, hi)
            return Line(axes.c2p(xa, y0 + m * (xa - x)), axes.c2p(xb, y0 + m * (xb - x)),
                        color=color, stroke_width=4)

        def dot():
            x = tracker.get_value()
            return Dot(axes.c2p(x, self.func(x)), color=color, radius=0.08)

        g = VGroup(always_redraw(line), always_redraw(dot))
        if show_slope:
            def slope_text():
                return Text(f"slope = {self.slope_at(tracker.get_value()):.2f}", font_size=28, color=color) \
                    .next_to(axes, UP, buff=0.1).align_to(axes, LEFT)
            g.add(always_redraw(slope_text))
        return g

    def move_tangent(self, x1: float, run_time: float = 3.0) -> Animation:
        if self.x_tracker is None:
            raise RuntimeError("call tangent() before move_tangent()")
        return self.x_tracker.animate(run_time=run_time).set_value(x1)


# ---- 7. Vectors and forces ---------------------------------------------------------------

class ForceArrow(VGroup):
    """Arrow for a force/velocity vector with a label at its tip."""

    def __init__(self, start, vector, label: str | None = None, color=RED, scale: float = 1.0, **kwargs):
        super().__init__(**kwargs)
        s = np.array(start, dtype=float)
        v = np.array(vector, dtype=float) * scale
        if len(s) == 2:
            s = np.append(s, 0.0)
        if len(v) == 2:
            v = np.append(v, 0.0)
        self.arrow = Arrow(s, s + v, buff=0, color=color, stroke_width=6,
                           max_tip_length_to_length_ratio=0.25)
        self.add(self.arrow)
        self.label = None
        if label:
            self.label = Formula(label, font_size=34, color=color)
            self.label.next_to(self.arrow.get_end(), _unit(v), buff=0.15)
            self.add(self.label)


class FreeBodyDiagram(VGroup):
    """A body (box) with labelled force arrows starting at its edges.

    forces: list of (label, (dx, dy)) or (label, (dx, dy), color); length is in scene units.
    """

    def __init__(self, forces: Iterable, body_label: str | None = "m", body_size: float = 1.3,
                 where="main", **kwargs):
        super().__init__(**kwargs)
        self.body = Square(body_size, color=WHITE, fill_color=BLUE_E, fill_opacity=0.6)
        self.add(self.body)
        if body_label:
            self.add(Formula(body_label, font_size=40).move_to(self.body))
        self.forces = VGroup()
        palette = [RED, GREEN, YELLOW, ORANGE, BLUE]
        for i, f in enumerate(forces):
            label, vec = f[0], np.array(f[1], dtype=float)
            color = f[2] if len(f) > 2 else palette[i % len(palette)]
            u = _unit(np.append(vec, 0.0) if len(vec) == 2 else vec)
            edge = u * (body_size / 2) / max(abs(u[0]), abs(u[1]), 1e-6)
            self.forces.add(ForceArrow(edge, vec, label=label, color=color))
        self.add(self.forces)
        fit_in(self, where, buff=0.3)

    def force_anims(self, run_time: float = 0.8) -> list[Animation]:
        return [Create(f, run_time=run_time) for f in self.forces]


# ---- 8. Ray diagrams ---------------------------------------------------------------------

class LensRayDiagram(VGroup):
    """Thin lens on a principal axis with an object and principal rays (Cartesian sign convention).

    focal_length, object_distance, object_height in cm-like units (positive numbers).
    kind: "convex" or "concave". The image comes from 1/v - 1/u = 1/f.
    """

    def __init__(self, focal_length: float = 2.0, object_distance: float = 4.5, object_height: float = 1.2,
                 kind: str = "convex", where="main", show_labels: bool = True, **kwargs):
        super().__init__(**kwargs)
        if kind not in ("convex", "concave"):
            raise ValueError("kind must be 'convex' or 'concave'")
        f = focal_length if kind == "convex" else -focal_length
        u = -abs(object_distance)
        self.f, self.u = f, u
        inv = 1 / f + 1 / u
        self.v = None if abs(inv) < 1e-6 else 1 / inv
        self.magnification = None if self.v is None else self.v / u
        h = object_height
        far = 4 * abs(focal_length)
        image_at_infinity = self.v is None or abs(self.v) > far * 1.5

        reach = max(2.2 * abs(f), abs(u) + 0.8, 0 if image_at_infinity else abs(self.v) + 0.8)
        lens_h = max(2.6 * h, 3.0)
        self.axis = Line(_p(-reach, 0), _p(reach, 0), color=GREY_B, stroke_width=2)
        tip = 0.25 if kind == "convex" else -0.25
        self.lens = VGroup(
            Line(_p(0, -lens_h / 2), _p(0, lens_h / 2), color=BLUE, stroke_width=5),
            Line(_p(-0.2, lens_h / 2 - tip), _p(0, lens_h / 2), color=BLUE, stroke_width=5),
            Line(_p(0.2, lens_h / 2 - tip), _p(0, lens_h / 2), color=BLUE, stroke_width=5),
            Line(_p(-0.2, -lens_h / 2 + tip), _p(0, -lens_h / 2), color=BLUE, stroke_width=5),
            Line(_p(0.2, -lens_h / 2 + tip), _p(0, -lens_h / 2), color=BLUE, stroke_width=5),
        )
        self.add(self.axis, self.lens)

        self.focus_marks = VGroup()
        F = abs(f)
        for x, name in ((-F, "F_1"), (F, "F_2"), (-2 * F, "2F_1"), (2 * F, "2F_2")):
            if abs(x) <= reach:
                d = Dot(_p(x, 0), radius=0.05, color=WHITE)
                g = VGroup(d)
                if show_labels:
                    g.add(Formula(name, font_size=26, color=GREY_B).next_to(d, DOWN, buff=0.15))
                self.focus_marks.add(g)
        self.add(self.focus_marks)

        self.object_arrow = Arrow(_p(u, 0), _p(u, h), buff=0, color=GREEN, stroke_width=6)
        self.add(self.object_arrow)
        if show_labels:
            self.add(Label("Object", font_size=24, color=GREEN).next_to(self.object_arrow, UP, buff=0.1))

        top = _p(u, h)
        self.rays = VGroup()
        self.extensions = VGroup()
        # Ray 1: parallel to the axis, then (convex) through F2 / (concave) away from F1.
        hit1 = _p(0, h)
        dir1 = _unit(_p(f, 0) - hit1) if kind == "convex" else _unit(hit1 - _p(f, 0))
        self.rays.add(VGroup(Line(top, hit1, color=YELLOW), Line(hit1, hit1 + dir1 * self._ray_len(hit1, dir1, reach), color=YELLOW)))
        # Ray 2: straight through the optical centre.
        dir2 = _unit(-top)
        self.rays.add(Line(top, top + dir2 * self._ray_len(top, dir2, reach), color=ORANGE))

        self.image_arrow = None
        if not image_at_infinity:
            hi = self.magnification * h
            real = self.v > 0
            self.image_arrow = Arrow(_p(self.v, 0), _p(self.v, hi), buff=0, color=RED if real else RED,
                                     stroke_width=6)
            if not real:
                self.image_arrow.set_opacity(0.6)
                self.extensions.add(DashedLine(hit1, _p(self.v, hi), color=YELLOW, stroke_width=2))
                self.extensions.add(DashedLine(top, _p(self.v, hi), color=ORANGE, stroke_width=2))
            self.add(self.rays, self.extensions, self.image_arrow)
            if show_labels:
                self.add(Label("Image", font_size=24, color=RED)
                         .next_to(self.image_arrow, LEFT, buff=0.15))
        else:
            self.add(self.rays)
        fit_in(self, where, buff=0.3)

    @staticmethod
    def _ray_len(start, direction, reach) -> float:
        # Length until the ray leaves the drawing box x in [-reach, reach], |y| <= reach.
        best = 2 * reach
        for i in (0, 1):
            if abs(direction[i]) > 1e-9:
                for bound in (-reach, reach):
                    t = (bound - start[i]) / direction[i]
                    if t > 0:
                        best = min(best, t)
        return best

    def build(self, run_time: float = 1.0) -> list[Animation]:
        """Axis, lens, focal points and object (everything except rays and image)."""
        rest = [m for m in self.submobjects
                if m not in (self.rays, self.extensions, self.image_arrow, self.axis, self.lens)
                and not (isinstance(m, Text) and m.text == "Image")]
        return [Create(self.axis, run_time=run_time), FadeIn(self.lens, run_time=run_time / 2),
                FadeIn(VGroup(*rest), run_time=run_time / 2)]

    def ray_anims(self, run_time: float = 1.5) -> list[Animation]:
        """Each principal ray in turn, then the image (and its label)."""
        anims: list[Animation] = [Create(r, run_time=run_time) for r in self.rays]
        if len(self.extensions):
            anims.append(Create(self.extensions, run_time=run_time / 2))
        if self.image_arrow is not None:
            labels = [m for m in self.submobjects if isinstance(m, Text) and m.text == "Image"]
            anims.append(FadeIn(VGroup(self.image_arrow, *labels), run_time=0.6))
        return anims


class RefractionDiagram(VGroup):
    """Light crossing a flat boundary between two media (Snell's law), with angle marks.

    incidence_deg: angle of incidence from the normal. Shows total internal reflection
    when sin(r) would exceed 1.
    """

    def __init__(self, incidence_deg: float = 40, n1: float = 1.0, n2: float = 1.5,
                 media=("Air", "Glass"), where="main", size: float = 3.0, **kwargs):
        super().__init__(**kwargs)
        i = math.radians(incidence_deg)
        s = n1 * math.sin(i) / n2
        self.total_internal_reflection = s > 1
        self.refraction_deg = None if self.total_internal_reflection else math.degrees(math.asin(s))
        L = size
        self.upper = Rectangle(width=2 * L + 1, height=L, stroke_width=0, fill_color=BLUE_E, fill_opacity=0.15) \
            .move_to(_p(0, L / 2))
        self.lower = Rectangle(width=2 * L + 1, height=L, stroke_width=0, fill_color=BLUE, fill_opacity=0.35) \
            .move_to(_p(0, -L / 2))
        self.boundary = Line(_p(-L - 0.5, 0), _p(L + 0.5, 0), color=WHITE, stroke_width=3)
        self.normal = DashedLine(_p(0, L * 0.95), _p(0, -L * 0.95), color=GREY_C)
        start = _p(-L * math.sin(i), L * math.cos(i)) * 0.9
        self.incident = Arrow(start, ORIGIN, buff=0, color=YELLOW, stroke_width=5)
        if self.total_internal_reflection:
            out_dir = _p(math.sin(i), math.cos(i))
            self.outgoing = Arrow(ORIGIN, out_dir * L * 0.9, buff=0, color=ORANGE, stroke_width=5)
        else:
            r = math.radians(self.refraction_deg)
            self.outgoing = Arrow(ORIGIN, _p(math.sin(r), -math.cos(r)) * L * 0.9, buff=0, color=ORANGE,
                                  stroke_width=5)
        self.add(self.upper, self.lower, self.boundary, self.normal, self.incident, self.outgoing)

        up_normal, down_normal = Line(ORIGIN, UP), Line(ORIGIN, DOWN)
        self.angle_i = Angle(up_normal, Line(ORIGIN, start), radius=0.8, color=YELLOW)
        self.angle_i_label = Formula("i", font_size=32, color=YELLOW).move_to(
            _unit(_unit(UP) + _unit(start)) * 1.15)
        self.add(self.angle_i, self.angle_i_label)
        if not self.total_internal_reflection:
            end = self.outgoing.get_end()
            self.angle_r = Angle(down_normal, Line(ORIGIN, end), radius=0.8, color=ORANGE)
            self.angle_r_label = Formula("r", font_size=32, color=ORANGE).move_to(
                _unit(_unit(DOWN) + _unit(end)) * 1.15)
            self.add(self.angle_r, self.angle_r_label)
        self.media_labels = VGroup(
            Text(f"{media[0]} (n = {n1:g})", font_size=26).move_to(_p(L * 0.75, L * 0.8)),
            Text(f"{media[1]} (n = {n2:g})", font_size=26).move_to(_p(-L * 0.75, -L * 0.8)),
        )
        self.add(self.media_labels)
        fit_in(self, where, buff=0.3)

    def ray_anims(self, run_time: float = 1.2) -> list[Animation]:
        anims: list[Animation] = [Create(self.incident, run_time=run_time), Create(self.outgoing, run_time=run_time)]
        return anims


# ---- 9. Formula box -----------------------------------------------------------------------

class FormulaBox(VGroup):
    """A key formula in a rounded box, with an optional small title above it."""

    def __init__(self, formula: str, title: str | None = None, color=YELLOW, font_size: float = 52, **kwargs):
        super().__init__(**kwargs)
        self.formula = Formula(formula, font_size=font_size)
        self.box = SurroundingRectangle(self.formula, color=color, buff=0.3, corner_radius=0.15, stroke_width=4)
        self.add(self.box, self.formula)
        self.title = None
        if title:
            self.title = Text(title, font_size=26, color=color).next_to(self.box, UP, buff=0.15)
            self.add(self.title)
        if self.width > MAIN.width - 0.4:
            self.scale_to_fit_width(MAIN.width - 0.4)

    def emphasize(self) -> Animation:
        return Indicate(self.formula, color=YELLOW)


# ---- 10. Caption bar (on-screen key point) ---------------------------------------------------

class CaptionBar(VGroup):
    """A one-line key point in a strip at the bottom of the MAIN zone.

    It sits just above the subtitle area, which stays free for the burned-in captions.
    """

    def __init__(self, text: str, color=YELLOW, font_size: float = 30, **kwargs):
        super().__init__(**kwargs)
        self.text = Text(text, font_size=font_size, color=WHITE)
        max_w = MAIN.width - 1.0
        if self.text.width > max_w:
            self.text.scale_to_fit_width(max_w)
        self.strip = RoundedRectangle(width=self.text.width + 0.8, height=self.text.height + 0.4,
                                      corner_radius=0.15, stroke_color=color, stroke_width=2,
                                      fill_color="#111111", fill_opacity=0.85)
        self.add(self.strip, self.text)
        self.move_to(_p(0, MAIN.bottom + self.height / 2 + 0.05))



# ---- 11. Bullet list -------------------------------------------------------------------------

class BulletList(VGroup):
    """Short points revealed one at a time (keep each under ~8 words)."""

    def __init__(self, items: Sequence[str], where="main", font_size: float = 34, color=WHITE,
                 bullet_color=YELLOW, **kwargs):
        super().__init__(**kwargs)
        self.items = VGroup()
        for text in items:
            dot = Dot(radius=0.07, color=bullet_color)
            t = Text(str(text), font_size=font_size, color=color)
            self.items.add(VGroup(dot, t).arrange(RIGHT, buff=0.3))
        self.items.arrange(DOWN, aligned_edge=LEFT, buff=0.4)
        self.add(self.items)
        fit_in(self, where, buff=0.3)

    def reveal(self, i: int, run_time: float = 0.8) -> Animation:
        return FadeIn(self.items[i], shift=RIGHT * 0.3, run_time=run_time)

    def reveals(self, run_time_each: float = 0.8) -> list[Animation]:
        return [self.reveal(i, run_time_each) for i in range(len(self.items))]


# ---- 12. Text block --------------------------------------------------------------------------

class TextBlock(VGroup):
    """A short paragraph, wrapped to fit the zone (for definitions or a key statement)."""

    def __init__(self, text: str, where="main", font_size: float = 34, color=WHITE,
                 max_chars_per_line: int = 42, **kwargs):
        super().__init__(**kwargs)
        words, lines, cur = str(text).split(), [], ""
        for w in words:
            if cur and len(cur) + 1 + len(w) > max_chars_per_line:
                lines.append(cur)
                cur = w
            else:
                cur = f"{cur} {w}".strip()
        if cur:
            lines.append(cur)
        self.lines = VGroup(*[Text(line, font_size=font_size, color=color) for line in lines or [""]])
        self.lines.arrange(DOWN, aligned_edge=LEFT, buff=0.22)
        self.add(self.lines)
        fit_in(self, where, buff=0.3)

    def write(self, run_time: float = 2.0) -> Animation:
        return Write(self.lines, run_time=run_time)


# ---- 13. Code walkthrough --------------------------------------------------------------------

class CodeWalkthrough(VGroup):
    """Syntax-highlighted code with a highlight box that steps through line ranges.

    steps: list of (first_line, last_line) pairs, 1-based and inclusive, e.g. [(1, 2), (4, 4)].
    """

    def __init__(self, code: str, language: str = "python", steps: Sequence[Sequence[int]] = (),
                 where="main", font_size: float = 22, highlight_color=YELLOW, **kwargs):
        super().__init__(**kwargs)
        from manim import Code
        self.code = Code(code_string=str(code).strip("\n"), language=language, formatter_style="monokai",
                         background="rectangle", add_line_numbers=True,
                         paragraph_config={"font": "DejaVu Sans Mono", "font_size": font_size})
        self.add(self.code)
        fit_in(self, where, buff=0.2)
        self.steps = [tuple(int(v) for v in s[:2]) for s in steps if len(s) >= 2]
        self.box: SurroundingRectangle | None = None

    @property
    def n_lines(self) -> int:
        return len(self.code.code_lines)

    def _lines(self, first: int, last: int) -> VGroup:
        first = max(1, min(first, self.n_lines))
        last = max(first, min(last, self.n_lines))
        return VGroup(*self.code.code_lines[first - 1:last])

    def highlight(self, first: int, last: int | None = None, run_time: float = 0.6) -> Animation:
        """Move (or create) the highlight box around lines first..last."""
        target = SurroundingRectangle(self._lines(first, last or first), color=YELLOW, buff=0.06,
                                      stroke_width=3, corner_radius=0.05)
        if self.box is None:
            self.box = target
            self.add(self.box)
            return Create(self.box, run_time=run_time)
        from manim import Transform
        return Transform(self.box, target, run_time=run_time)

    def step_anims(self, run_time_each: float = 0.6) -> list[Animation]:
        return [self.highlight(a, b, run_time_each) for a, b in self.steps]


_ = (TAU, CAPTION, zone, VMobject)
