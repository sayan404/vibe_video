"""Tests for the milestone 5 additions: TemplateScene, safe formulas, VVScene3D, new components."""

from __future__ import annotations

import json
import os
import sys
import textwrap

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import vv_components as vv  # noqa: E402
from vv_components.lint import lint_script  # noqa: E402
from vv_components.probe import run_probe  # noqa: E402
from vv_components.template import TEMPLATE_TYPES, safe_function  # noqa: E402

BS = "\\"  # one backslash, spelled out so LaTeX in specs survives any tooling


def _template_script(tmp_path, spec: dict, name: str = "Scene_s1") -> str:
    # The TypeScript side writes SPEC as a Python literal; JSON is one for these specs.
    src = f"from manim import *\nfrom vv_components import *\n\n\nclass {name}(TemplateScene):\n" \
          f"    SPEC = {json.dumps(spec)}\n"
    p = tmp_path / f"{name}.py"
    p.write_text(src, encoding="utf-8")
    return str(p)


def _probe(path: str, tmp_path, scene: str = "Scene_s1") -> dict:
    return run_probe(path, scene, str(tmp_path / "media"))


# ---- safe formulas ------------------------------------------------------------------------

@pytest.mark.parametrize("expr, x, y", [
    ("x**2", 3, 9), ("x^2 - 2*x + 1", 1, 0), ("sin(x)", 0, 0), ("sqrt(x) + pi", 4, 2 + 3.141592653589793),
    ("exp(0*x)", 5, 1), ("-x", 2, -2),
])
def test_safe_function_evaluates(expr, x, y):
    assert safe_function(expr)(x) == pytest.approx(y)


@pytest.mark.parametrize("expr", [
    "__import__('os').system('x')", "x.__class__", "open('f')", "[x for x in ()]", "lambda: 1", "y + 1", "'a'",
])
def test_safe_function_rejects_code(expr):
    with pytest.raises((ValueError, SyntaxError)):
        safe_function(expr)


# ---- new components -----------------------------------------------------------------------

def test_bullet_list_and_text_block_fit():
    b = vv.BulletList(["first point", "second point", "third point"])
    assert len(b.items) == 3 and vv.MAIN.contains(b)
    t = vv.TextBlock("word " * 60)
    assert len(t.lines) > 3 and vv.MAIN.contains(t)


def test_code_walkthrough_steps_clamp_to_lines():
    c = vv.CodeWalkthrough("a = 1\nb = 2\nprint(a + b)", steps=[(1, 2), (3, 9)])
    assert c.n_lines == 3
    assert len(c.step_anims()) == 2


# ---- TemplateScene ----------------------------------------------------------------------

FULL_SPEC = {
    "title": "Adding unlike fractions",
    "seconds": 9,
    "items": [
        {"type": "FractionBar", "args": {"numerator": 1, "denominator": 2, "split": 3}},
        {"type": "StepEquation", "args": {"steps": [f"{BS}frac{{1}}{{2}}+{BS}frac{{1}}{{3}}", f"={BS}frac{{5}}{{6}}"]}},
    ],
    "caption": "Make the denominators equal first",
}


def test_template_scene_runs_cleanly_and_fills_its_time(tmp_path):
    r = _probe(_template_script(tmp_path, FULL_SPEC), tmp_path)
    assert r["lint"]["errors"] == [] and r["runtimeError"] is None
    t = r["timeline"]
    assert t["totalDuration"] == pytest.approx(9, abs=0.05)
    assert t["staticShare"] <= 0.3
    assert t["longestStill"]["seconds"] <= 3.5
    assert t["issues"] == []


@pytest.mark.parametrize("item", [
    {"type": "TitleCard", "args": {"title": "Refraction", "subtitle": "CBSE Class 10"}},
    {"type": "BulletList", "args": {"items": ["a", "b", "c"]}},
    {"type": "TextBlock", "args": {"text": "Light bends when it changes medium."}},
    {"type": "FormulaBox", "args": {"formula": "F = ma", "title": "Newton's second law"}},
    {"type": "NumberLineDiagram", "args": {"x_range": [-2, 4, 1], "marks": [{"x": 1, "label": "1"}],
                                           "jumps": [{"a": 0, "b": 3, "label": "+3"}]}},
    {"type": "LabeledTriangle", "args": {"side_labels": ["a", "b", "c"], "right_angle_at": 0,
                                         "angle_labels": {"1": "x"}}},
    {"type": "FunctionGraph", "args": {"expr": "x^2/2", "x_range": [-2, 2, 1], "y_range": [0, 3, 1],
                                       "tangent": {"from": -1, "to": 1}}},
    {"type": "FreeBodyDiagram", "args": {"forces": [{"label": "F", "dx": 2, "dy": 0}, {"label": "W", "dx": 0, "dy": -1.5}]}},
    {"type": "LensRayDiagram", "args": {"focal_length": 2, "object_distance": 3.5}},
    {"type": "RefractionDiagram", "args": {"incidence_deg": 35}},
    {"type": "CodeWalkthrough", "args": {"code": "v = u + a*t\nprint(v)", "steps": [[1, 1], [2, 2]]}},
])
def test_every_template_type_builds(tmp_path, item):
    assert item["type"] in TEMPLATE_TYPES
    r = _probe(_template_script(tmp_path, {"title": "T", "seconds": 7, "items": [item]}), tmp_path)
    assert r["runtimeError"] is None, r["runtimeError"]
    issues = [i for i in r["timeline"]["issues"] if i["kind"] != "overlap"]
    assert issues == [], issues


def test_template_bad_item_degrades_to_text(tmp_path):
    spec = {"title": "T", "seconds": 5, "items": [{"type": "FunctionGraph", "args": {"expr": "import os"},
                                                   "fallback": "y equals x squared"}]}
    r = _probe(_template_script(tmp_path, spec), tmp_path)
    assert r["runtimeError"] is None
    assert [i["kind"] for i in r["timeline"]["issues"]] == ["template"]


def test_lint_requires_spec_on_template_scene():
    src = "from manim import *\nfrom vv_components import *\n\nclass Scene_s1(TemplateScene):\n    pass\n"
    assert any("SPEC" in e["message"] for e in lint_script(src, "Scene_s1")["errors"])


def test_lint_requires_a_frame_in_vvscene():
    src = "from manim import *\nfrom vv_components import *\n\nclass Scene_s1(VVScene):\n" \
          "    def construct(self):\n        self.play(FadeIn(Square()))\n"
    assert any("no self.begin_frame" in e["message"] for e in lint_script(src, "Scene_s1")["errors"])


# ---- VVScene3D ------------------------------------------------------------------------

def test_3d_scene_probe_checks_only_fixed_text(tmp_path):
    body = textwrap.dedent("""\
        from manim import *
        from vv_components import *


        class Scene_s1(VVScene3D):
            def construct(self):
                # Frame 1: Cube
                self.begin_frame(1, 5)
                self.set_camera_orientation(phi=70 * DEGREES, theta=-45 * DEGREES)
                big = ThreeDAxes(x_range=[-9, 9], y_range=[-9, 9], z_range=[-3, 3])
                title = Text("A cube", font_size=36).to_edge(UP)
                self.add_fixed_in_frame_mobjects(title)
                self.play(Create(big), FadeIn(Cube()), Write(title))
                self.begin_ambient_camera_rotation(rate=0.4)
                self.wait(2.5)
                self.stop_ambient_camera_rotation()
                self.end_frame()
    """)
    p = tmp_path / "s3d.py"
    p.write_text(body, encoding="utf-8")
    r = _probe(str(p), tmp_path)
    assert r["lint"]["errors"] == [] and r["runtimeError"] is None
    t = r["timeline"]
    assert t["totalDuration"] == pytest.approx(5, abs=0.05)
    assert t["issues"] == []  # the oversized 3D axes are not reported as off screen
    # Camera rotation counts as motion, not as a still picture.
    assert t["longestStill"]["seconds"] < 2
