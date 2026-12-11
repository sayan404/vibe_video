"""Tests for vv_components: components, layout, lint and the dry-run probe.

Run from python/manim_renderer:  python -m pytest tests -q
"""

from __future__ import annotations

import os
import sys
import textwrap

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from manim import Text, config  # noqa: E402

import vv_components as vv  # noqa: E402
from vv_components.layout import CAPTION, MAIN, TITLE, fit_in, place_in  # noqa: E402
from vv_components.lint import lint_script  # noqa: E402
from vv_components.probe import run_probe  # noqa: E402
from vv_components.tex import tex_to_plain  # noqa: E402

FIXTURE = os.path.join(HERE, "fixtures", "all_components.py")


def _scene(tmp_path, body: str, name: str = "scene.py") -> str:
    src = "from manim import *\nfrom vv_components import *\n\n\nclass StoryboardScene(VVScene):\n" \
          "    def construct(self):\n" + textwrap.indent(textwrap.dedent(body), " " * 8)
    p = tmp_path / name
    p.write_text(src, encoding="utf-8")
    return str(p)


def _probe(path: str, tmp_path) -> dict:
    return run_probe(path, "StoryboardScene", str(tmp_path / "media"))


# ---- components ------------------------------------------------------------------

def _inside_frame(mob, tol=0.05) -> bool:
    hw, hh = config.frame_width / 2, config.frame_height / 2
    return (mob.get_left()[0] >= -hw - tol and mob.get_right()[0] <= hw + tol
            and mob.get_bottom()[1] >= CAPTION.top - tol and mob.get_top()[1] <= hh + tol)


@pytest.mark.parametrize("make", [
    lambda: vv.TitleCard("Pythagoras theorem", "ICSE Class 10 · Mathematics"),
    lambda: vv.StepEquation([r"a^2+b^2=c^2", r"3^2+4^2=c^2", r"c=5"], notes=["", "substitute", "solve"]),
    lambda: vv.NumberLineDiagram(x_range=(-3, 3, 1)),
    lambda: vv.FractionBar(2, 5),
    lambda: vv.LabeledTriangle(side_labels=["a", "b", "c"], right_angle_at=0, angle_labels={1: r"\theta"}),
    lambda: vv.FunctionGraph(lambda x: x ** 2, x_range=(-2, 2, 1), y_range=(0, 4, 1), label="y=x^2"),
    lambda: vv.FreeBodyDiagram([("F", (2, 0)), ("mg", (0, -1.5))]),
    lambda: vv.LensRayDiagram(focal_length=2, object_distance=3.5),
    lambda: vv.LensRayDiagram(focal_length=2, object_distance=1.2),  # virtual image
    lambda: vv.LensRayDiagram(focal_length=2, object_distance=3, kind="concave"),
    lambda: vv.LensRayDiagram(focal_length=2, object_distance=2),  # object at F: image at infinity
    lambda: vv.RefractionDiagram(40),
    lambda: vv.RefractionDiagram(60, n1=1.5, n2=1.0),  # total internal reflection
    lambda: vv.FormulaBox(r"F = m a", title="Newton's second law"),
    lambda: vv.CaptionBar("Force equals mass times acceleration"),
])
def test_component_builds_inside_the_safe_area(make):
    mob = make()
    assert mob.width > 0 and mob.height > 0
    assert _inside_frame(mob), (mob.get_left(), mob.get_right(), mob.get_bottom(), mob.get_top())


def test_header_sits_in_title_zone():
    h = vv.Header("A very long heading that would not fit across the frame at this size at all")
    assert TITLE.contains(h)


def test_lens_formula():
    d = vv.LensRayDiagram(focal_length=2, object_distance=3)
    assert d.v == pytest.approx(6.0)  # 1/v = 1/f + 1/u = 1/2 - 1/3
    assert d.magnification == pytest.approx(-2.0)
    v = vv.LensRayDiagram(focal_length=2, object_distance=1)
    assert v.v == pytest.approx(-2.0)  # virtual, same side as the object


def test_refraction_angles():
    d = vv.RefractionDiagram(30, n1=1.0, n2=1.5)
    assert d.refraction_deg == pytest.approx(19.47, abs=0.01)
    assert vv.RefractionDiagram(60, n1=1.5, n2=1.0).total_internal_reflection


def test_fraction_bar_rejects_bad_input():
    with pytest.raises(ValueError):
        vv.FractionBar(1, 0)


def test_function_graph_slope():
    g = vv.FunctionGraph(lambda x: x ** 2)
    assert g.slope_at(1.5) == pytest.approx(3.0, abs=1e-3)


# ---- layout and tex -----------------------------------------------------------------

def test_fit_in_scales_down_and_centres():
    t = Text("x" * 200, font_size=48)
    fit_in(t, "main")
    assert MAIN.contains(t)
    place_in(t, "left", direction=[0, 1, 0])
    assert vv.LEFT_ZONE.contains(t)


def test_unknown_zone():
    with pytest.raises(ValueError):
        fit_in(Text("a"), "middle")


@pytest.mark.parametrize("tex,plain", [
    (r"\frac{1}{2}+\frac{1}{3}", "1/2+1/3"),
    (r"a^2+b^2=c^2", "a²+b²=c²"),
    (r"F = m \times a", "F = m × a"),
    (r"\sin\theta", "sinθ"),
    (r"v_0 + a t", "v₀ + a t"),
    (r"\sqrt{x+1}", "√(x+1)"),
])
def test_tex_to_plain(tex, plain):
    assert tex_to_plain(tex) == plain


# ---- lint ---------------------------------------------------------------------------

GOOD = """from manim import *
from vv_components import *

class StoryboardScene(VVScene):
    def construct(self):
        # Frame 1: Intro
        self.begin_frame(1, 3)
        self.play(Write(Text("hi")), rate_func=smooth)
        self.end_frame()
"""


def test_lint_accepts_good_script():
    r = lint_script(GOOD)
    assert r["errors"] == [] and r["usesVVScene"]


@pytest.mark.parametrize("change,needle", [
    (("from manim import *", "import os\nfrom manim import *"), "import of 'os'"),
    (('Text("hi")', 'Textt("hi")'), "name 'Textt' is not defined"),
    (('Write(Text("hi"))', 'Write(Text("hi").move_to(c.get_center))'), "get_center"),
    (("rate_func=smooth", "rate_func=ease_sideways"), "ease_sideways"),
    (("        self.end_frame()\n", ""), "end_frame"),
    (("self.begin_frame(1, 3)", "self.begin_frame(2, 3)"), "1..N"),
    (("self.begin_frame(1, 3)", "self.begin_frame(1, d)"), "literal duration"),
    (('Write(Text("hi"))', 'Write(Text(open("x").read()))'), "'open'"),
    (("    def construct(self):", "    def construct(self)"), "SyntaxError"),
])
def test_lint_errors(change, needle):
    src = GOOD.replace(*change)
    errors = lint_script(src)["errors"]
    assert any(needle in e["message"] for e in errors), errors


def test_ease_rate_functions_are_available():
    # `from manim import *` does not export ease_*; vv_components does.
    assert lint_script(GOOD.replace("rate_func=smooth", "rate_func=ease_out_cubic"))["errors"] == []
    assert callable(vv.ease_in_out_sine)


def test_lint_warns_on_plain_scene():
    r = lint_script(GOOD.replace("(VVScene)", "(Scene)"))
    assert r["errors"] == [] and not r["usesVVScene"] and r["warnings"]


# ---- probe ----------------------------------------------------------------------------

def test_probe_runs_all_components_cleanly(tmp_path):
    r = _probe(FIXTURE, tmp_path)
    assert r["ok"], r["runtimeError"]
    t = r["timeline"]
    assert t["errors"] == [] and t["issues"] == []
    assert len(t["frames"]) == 10
    for f in t["frames"]:
        assert f["actual"] == pytest.approx(f["planned"], abs=0.01)
    assert t["totalDuration"] == pytest.approx(sum(f["planned"] for f in t["frames"]), abs=0.05)


def test_probe_pads_frames_to_narration_time(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Short
        self.begin_frame(1, 8)
        self.play(FadeIn(Text("a")), run_time=1)
        self.end_frame()
    """)
    t = _probe(p, tmp_path)["timeline"]
    f = t["frames"][0]
    assert f["actual"] == pytest.approx(8.0)
    assert f["static"] == pytest.approx(6.5)  # 8 - 1s fade in - 0.5s fade out
    assert t["longestStill"]["seconds"] == pytest.approx(6.5)
    assert t["staticShare"] == pytest.approx(6.5 / 8)


def test_wait_until_starts_a_sentence_on_time(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Beats
        self.begin_frame(1, 8)
        self.play(FadeIn(Text("a")), run_time=1)
        self.wait_until(4)
        self.play(FadeIn(Text("b").shift(DOWN)), run_time=1)
        self.wait_until(100)  # past the frame: never runs into the fade out
        self.end_frame()
    """)
    f = _probe(p, tmp_path)["timeline"]["frames"][0]
    assert f["actual"] == pytest.approx(8.0)
    assert f["overrun"] == pytest.approx(0.0)
    assert f["animated"] == pytest.approx(2.5)  # two 1 s fade-ins + the 0.5 s fade out


def test_hindi_and_bengali_text_render(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Languages
        self.begin_frame(1, 3)
        self.play(FadeIn(Text("भिन्नों को जोड़ना").shift(UP)), FadeIn(Text("ভগ্নাংশ যোগ")), run_time=1)
        self.end_frame()
    """)
    r = _probe(p, tmp_path)
    assert r["timeline"]["errors"] == []


def test_lint_rejects_indic_text_in_latex():
    hindi = GOOD.replace('Write(Text("hi"))', 'Write(MathTex("भिन्न = 1"))')
    assert any("cannot typeset Hindi/Bengali" in e["message"] for e in lint_script(hindi)["errors"])
    bengali = GOOD.replace('Write(Text("hi"))', 'Write(Tex("ভগ্নাংশ"))')
    assert any("cannot typeset" in e["message"] for e in lint_script(bengali)["errors"])
    ok = GOOD.replace('Write(Text("hi"))', 'Write(Text("भिन्न"))')
    assert lint_script(ok)["errors"] == []


def test_probe_reports_overrun(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Long
        self.begin_frame(1, 2)
        self.play(FadeIn(Text("a")), run_time=3)
        self.end_frame()
    """)
    t = _probe(p, tmp_path)["timeline"]
    assert t["frames"][0]["overrun"] == pytest.approx(1.5)
    assert any(i["kind"] == "overrun" for i in t["issues"])


def test_probe_reports_layout_problems(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Messy
        self.begin_frame(1, 3)
        a = Text("Overlapping one", font_size=40)
        b = Text("Overlapping two", font_size=40).move_to(a)
        c = Text("Far right", font_size=40).move_to(RIGHT * 8)
        d = Text("Too low", font_size=40).move_to(DOWN * 3.4)
        self.play(FadeIn(a), FadeIn(b), FadeIn(c), FadeIn(d))
        self.end_frame()
    """)
    issues = _probe(p, tmp_path)["timeline"]["issues"]
    kinds = {i["kind"] for i in issues}
    assert {"overlap", "offscreen", "caption_zone"} <= kinds, issues
    assert all(i["frameId"] == 1 for i in issues)


def test_probe_reports_runtime_error_with_line(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Broken
        self.begin_frame(1, 3)
        c = Circle()
        self.play(Create(c.not_a_method()))
        self.end_frame()
    """)
    r = _probe(p, tmp_path)
    assert not r["ok"]
    err = r["runtimeError"]
    assert "AttributeError" in err["message"] and "not_a_method" in err["code"]
    assert err["line"] == 11  # line of the failing call in the generated file


def test_probe_stops_at_lint_errors(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: Bad
        self.begin_frame(1, 3)
        self.play(Create(Circcle()))
        self.end_frame()
    """)
    r = _probe(p, tmp_path)
    assert not r["ok"] and r["lint"]["errors"] and r["timeline"] is None


def test_probe_reports_unclosed_frame(tmp_path):
    p = _scene(tmp_path, """
        # Frame 1: A
        self.begin_frame(1, 2)
        self.play(FadeIn(Text("a")))
        # Frame 2: B
        self.begin_frame(2, 2)
        self.play(FadeIn(Text("b")))
        self.end_frame()
        self.end_frame()
    """)
    t = _probe(p, tmp_path)["timeline"]
    assert any("still open" in e for e in t["errors"])
