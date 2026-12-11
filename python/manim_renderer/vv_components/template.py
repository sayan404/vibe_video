"""TemplateScene: a scene built from a JSON spec with no generated code.

The `scene.template` route (and the degraded fallback of every other route) writes
a tiny script:

    from manim import *
    from vv_components import *

    class Scene_s3(TemplateScene):
        SPEC = {...}

SPEC (all keys optional except seconds):

    {
      "title": "Adding unlike fractions",      # heading in the TITLE zone
      "seconds": 12.5,                          # scene length (from the narration)
      "items": [                                # at most 2 visual items: main, or left + right
        {"type": "FractionBar", "args": {"numerator": 1, "denominator": 2}},
        {"type": "StepEquation", "args": {"steps": ["\\frac12+\\frac13", "=\\frac56"]}}
      ],
      "caption": "Make the denominators equal first"   # key point in a CaptionBar
    }

Animations are spread over the scene's seconds: each item is revealed in beats
(one bullet, one equation step, one ray...), with short emphasis beats added when
there would otherwise be a long still stretch.
"""

from __future__ import annotations

import ast
import math
from typing import Any, Callable

from manim import (
    DOWN, LEFT, RIGHT, UP, YELLOW, Animation, Circumscribe, Create, FadeIn, Indicate, Transform, VGroup, Write,
)

from . import components as C
from .layout import MAIN, Zone, fit_in, place_in
from .scene import END_FADE_SECONDS, VVScene

__all__ = ["TemplateScene", "safe_function", "TEMPLATE_TYPES"]

_FUNCS: dict[str, Callable[..., float]] = {
    "sin": math.sin, "cos": math.cos, "tan": math.tan, "asin": math.asin, "acos": math.acos,
    "atan": math.atan, "sinh": math.sinh, "cosh": math.cosh, "tanh": math.tanh,
    "exp": math.exp, "log": math.log, "ln": math.log, "log10": math.log10, "sqrt": math.sqrt,
    "abs": abs, "floor": math.floor, "ceil": math.ceil,
}
_CONSTS = {"pi": math.pi, "e": math.e}
_ALLOWED = (ast.Expression, ast.BinOp, ast.UnaryOp, ast.Call, ast.Name, ast.Load, ast.Constant,
            ast.Add, ast.Sub, ast.Mult, ast.Div, ast.Pow, ast.Mod, ast.USub, ast.UAdd)


def safe_function(expr: str) -> Callable[[float], float]:
    """f(x) from a formula string such as "x**2 - 2*x + 1" or "sin(x)/x" (no other code allowed)."""
    src = str(expr).replace("^", "**").strip()
    tree = ast.parse(src, mode="eval")
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED):
            raise ValueError(f"not allowed in a formula: {type(node).__name__}")
        if isinstance(node, ast.Name) and node.id not in _FUNCS and node.id not in _CONSTS and node.id != "x":
            raise ValueError(f"unknown name in formula: {node.id}")
        if isinstance(node, ast.Call) and not (isinstance(node.func, ast.Name) and node.func.id in _FUNCS):
            raise ValueError("only simple function calls like sin(x) are allowed")
        if isinstance(node, ast.Constant) and not isinstance(node.value, (int, float)):
            raise ValueError("only numbers are allowed as constants")
    code = compile(tree, "<formula>", "eval")
    env = {"__builtins__": {}, **_FUNCS, **_CONSTS}

    def f(x: float) -> float:
        return float(eval(code, env, {"x": x}))  # noqa: S307 - AST checked above

    f(0.5)  # fail early on a formula that cannot be evaluated at all
    return f


Beat = Callable[[], list[Animation]]


def _beats_title_card(m: C.TitleCard) -> list[Beat]:
    beats: list[Beat] = [lambda: [Write(m.title)]]
    rest = [m.underline] + ([m.subtitle] if m.subtitle is not None else [])
    beats.append(lambda: [Create(m.underline)] + ([FadeIn(m.subtitle, shift=UP * 0.2)] if m.subtitle is not None else []))
    _ = rest
    return beats


def _build_item(item: dict[str, Any], where) -> tuple[Any, list[Beat], list[Any]]:
    """(mobject, beats, emphasis targets) for one spec item."""
    kind = str(item.get("type", ""))
    a = dict(item.get("args") or {})

    if kind == "TitleCard":
        m = C.TitleCard(str(a.get("title", "")), a.get("subtitle"))
        return m, _beats_title_card(m), [m.title]

    if kind == "BulletList":
        m = C.BulletList([str(s) for s in a.get("items", [])][:6], where=where)
        return m, [(lambda i=i: [m.reveal(i)]) for i in range(len(m.items))], list(m.items)

    if kind == "TextBlock":
        m = C.TextBlock(str(a.get("text", "")), where=where)
        return m, [(lambda line=line: [Write(line)]) for line in m.lines], [m]

    if kind == "StepEquation":
        steps = [str(s) for s in a.get("steps", [])][:6]
        m = C.StepEquation(steps, notes=a.get("notes"), where=where)
        beats: list[Beat] = [(lambda i=i: [m.step(i)]) for i in range(len(m.lines))]
        return m, beats, [m.lines[-1]] if len(m.lines) else [m]

    if kind == "FormulaBox":
        m = C.FormulaBox(str(a.get("formula", "")), title=a.get("title"))
        fit_in(m, where, buff=0.3)
        first = [Create(m.box), Write(m.formula)] + ([FadeIn(m.title)] if m.title is not None else [])
        return m, [lambda: first], [m.formula]

    if kind == "NumberLineDiagram":
        xr = a.get("x_range", [-5, 5, 1])
        m = C.NumberLineDiagram(x_range=tuple(xr), where=where)
        beats = [lambda: [Create(m.line)]]
        for mk in a.get("marks", [])[:5]:
            beats.append(lambda mk=mk: [FadeIn(m.mark(float(mk.get("x", 0)), mk.get("label")))])
        for jp in a.get("jumps", [])[:4]:
            beats.append(lambda jp=jp: [Create(m.jump(float(jp.get("a", 0)), float(jp.get("b", 1)), jp.get("label")))])
        return m, beats, [m.marks]

    if kind == "FractionBar":
        m = C.FractionBar(int(a.get("numerator", 1)), int(a.get("denominator", 2)))
        fit_in(m, where, buff=0.3)
        beats = [lambda: [FadeIn(m.parts)] + ([Write(m.label)] if m.label is not None else [])]
        if a.get("shade"):
            beats.append(lambda: [m.shade(int(a["shade"]))])
        if a.get("split"):
            def split_beat() -> list[Animation]:
                target = m.split(int(a["split"]))
                return [Transform(m, target)]
            beats.append(split_beat)
        return m, beats, [m.parts]

    if kind == "LabeledTriangle":
        angle_labels = {int(k): v for k, v in (a.get("angle_labels") or {}).items()}
        m = C.LabeledTriangle(
            points=tuple(tuple(p) for p in a.get("points", [(0, 0), (4, 0), (0, 3)])),
            labels=tuple(a.get("labels", ("A", "B", "C"))), side_labels=a.get("side_labels"),
            right_angle_at=a.get("right_angle_at"), angle_labels=angle_labels, where=where,
        )
        return m, [(lambda an=an: [an]) for an in m.build()], [m.triangle]

    if kind == "FunctionGraph":
        func = safe_function(a.get("expr", "x"))
        m = C.FunctionGraph(func, x_range=tuple(a.get("x_range", (-3, 3, 1))),
                            y_range=tuple(a.get("y_range", (-2, 6, 1))), label=a.get("label"), where=where)
        beats = [lambda: [Create(m.axes)],
                 lambda: [Create(m.graph)] + ([FadeIn(m.graph_label)] if m.graph_label is not None else [])]
        tan = a.get("tangent")
        if isinstance(tan, dict) and "from" in tan:
            holder: dict[str, Any] = {}

            def tan_in() -> list[Animation]:
                holder["t"] = m.tangent(float(tan["from"]))
                return [FadeIn(holder["t"])]
            beats.append(tan_in)
            if "to" in tan:
                beats.append(lambda: [m.move_tangent(float(tan["to"]))])
        return m, beats, [m.graph]

    if kind == "FreeBodyDiagram":
        forces = [(f.get("label"), (float(f.get("dx", 0)), float(f.get("dy", 0)))) for f in a.get("forces", [])][:5]
        m = C.FreeBodyDiagram(forces, body_label=a.get("body_label", "m"), where=where)
        body = VGroup(*[s for s in m.submobjects if s is not m.forces])
        return m, [lambda: [FadeIn(body)]] + [(lambda an=an: [an]) for an in m.force_anims()], [m.body]

    if kind == "LensRayDiagram":
        m = C.LensRayDiagram(focal_length=float(a.get("focal_length", 2)),
                             object_distance=float(a.get("object_distance", 4.5)),
                             object_height=float(a.get("object_height", 1.2)),
                             kind=str(a.get("kind", "convex")), where=where)
        return m, [lambda: m.build()] + [(lambda an=an: [an]) for an in m.ray_anims()], [m.lens]

    if kind == "RefractionDiagram":
        media = a.get("media", ("Air", "Glass"))
        m = C.RefractionDiagram(incidence_deg=float(a.get("incidence_deg", 40)), n1=float(a.get("n1", 1.0)),
                                n2=float(a.get("n2", 1.5)), media=tuple(media), where=where)
        rays = {id(m.incident), id(m.outgoing)}
        angles = [s for s in m.submobjects if s in (getattr(m, "angle_i", None), getattr(m, "angle_i_label", None),
                                                     getattr(m, "angle_r", None), getattr(m, "angle_r_label", None))]
        base = VGroup(*[s for s in m.submobjects if id(s) not in rays and s not in angles])
        beats = [lambda: [FadeIn(base)]] + [(lambda an=an: [an]) for an in m.ray_anims()]
        if angles:
            beats.append(lambda: [FadeIn(VGroup(*angles))])
        return m, beats, [m.outgoing]

    if kind == "CodeWalkthrough":
        m = C.CodeWalkthrough(str(a.get("code", "")), language=str(a.get("language", "python")),
                              steps=a.get("steps", []), where=where)
        beats = [lambda: [FadeIn(m.code)]] + [(lambda s=s: [m.highlight(*s)]) for s in m.steps]
        return m, beats, [m.code]

    raise ValueError(f"unknown template item type {kind!r}")


TEMPLATE_TYPES = [
    "TitleCard", "BulletList", "TextBlock", "StepEquation", "FormulaBox", "NumberLineDiagram", "FractionBar",
    "LabeledTriangle", "FunctionGraph", "FreeBodyDiagram", "LensRayDiagram", "RefractionDiagram", "CodeWalkthrough",
]

# Target share of the scene spent animating, and the longest pause between beats.
_ANIMATED_SHARE = 0.75
_MAX_PAUSE = 3.0


class TemplateScene(VVScene):
    """One-frame scene assembled from SPEC (see the module docstring)."""

    SPEC: dict[str, Any] = {}

    def construct(self) -> None:
        spec = dict(self.SPEC or {})
        seconds = max(3.0, float(spec.get("seconds", 8)))
        items = [i for i in (spec.get("items") or []) if isinstance(i, dict)][:2]
        caption = spec.get("caption")
        title = spec.get("title")
        has_title_card = any(i.get("type") == "TitleCard" for i in items)

        self.begin_frame(1, seconds)
        beats: list[Beat] = []
        emphasis: list[Any] = []

        if title and not has_title_card:
            header = C.Header(str(title))
            beats.append(lambda: [Write(header)])

        bottom = MAIN.bottom + (0.9 if caption else 0.0)
        if len(items) == 2:
            zones = [Zone("left", MAIN.left, -0.15, bottom, MAIN.top), Zone("right", 0.15, MAIN.right, bottom, MAIN.top)]
        else:
            zones = [Zone("main", MAIN.left, MAIN.right, bottom, MAIN.top)]

        for item, z in zip(items, zones):
            try:
                mob, item_beats, targets = _build_item(item, z)
                fit_in(mob, z, buff=0.2)
                # Small items (a short code listing, a lone bar) grow to use their zone, up to 1.5x.
                grow = min((z.width - 0.4) / max(mob.width, 1e-6), (z.height - 0.4) / max(mob.height, 1e-6), 1.5)
                if grow > 1.15:
                    mob.scale(grow).move_to(z.center)
            except Exception as e:  # a bad spec item degrades to its text, never crashes the scene
                self._issue("template", f"{item.get('type')} could not be built ({e}); shown as text")
                fallback = str((item.get("args") or {}).get("text") or item.get("fallback") or title or "")
                mob = C.TextBlock(fallback or " ", where=z)
                item_beats, targets = [(lambda line=line: [Write(line)]) for line in mob.lines], [mob]
            beats.extend(item_beats)
            emphasis.extend(targets)

        if caption:
            bar = C.CaptionBar(str(caption))
            beats.append(lambda: [FadeIn(bar, shift=UP * 0.2)])

        self._play_beats(beats, emphasis, seconds - END_FADE_SECONDS - 0.05)
        self.end_frame()

    def _play_beats(self, beats: list[Beat], emphasis: list[Any], available: float) -> None:
        if not beats:
            return
        # Add emphasis beats (Indicate / Circumscribe) while pauses would be too long.
        extra = 0
        while emphasis and extra < 4:
            n = len(beats) + extra
            run = min(2.5, max(0.6, available * _ANIMATED_SHARE / n))
            pause = (available - n * run) / n
            if pause <= _MAX_PAUSE:
                break
            extra += 1
        n = len(beats) + extra
        run = min(2.5, max(0.5, available * _ANIMATED_SHARE / n))
        if n * run > available:
            run = max(0.3, available / n)
        pause = max(0.0, (available - n * run) / n)

        for beat in beats:
            anims = beat()
            if anims:
                self.play(*anims, run_time=run)
            if pause > 0.05:
                self.wait(pause)
        for k in range(extra):
            target = emphasis[k % len(emphasis)]
            anim = Circumscribe(target, color=YELLOW) if k % 2 else Indicate(target, color=YELLOW)
            self.play(anim, run_time=run)
            if pause > 0.05:
                self.wait(pause)


_ = (DOWN, LEFT, RIGHT, place_in)
