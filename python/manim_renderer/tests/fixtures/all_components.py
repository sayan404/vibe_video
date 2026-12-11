from manim import *
from vv_components import *


class StoryboardScene(VVScene):
    def construct(self):
        # Frame 1: Title
        self.begin_frame(1, 4)
        card = TitleCard("Adding Fractions", "CBSE Class 6 · Mathematics")
        self.play(Write(card.title), Create(card.underline), run_time=1.5)
        self.play(FadeIn(card.subtitle), run_time=1.0)
        self.end_frame()

        # Frame 2: Fraction bars
        self.begin_frame(2, 6)
        header = Header("Unlike denominators")
        half = FractionBar(1, 2, width=5).move_to(UP * 1.2)
        third = FractionBar(1, 3, width=5, color=GREEN).move_to(DOWN * 0.4)
        self.play(FadeIn(header), Create(half), run_time=1.5)
        self.play(Create(third), run_time=1.5)
        sixths = half.split(3)
        self.play(Transform(half, sixths), run_time=1.5)
        self.end_frame()

        # Frame 3: Steps
        self.begin_frame(3, 6)
        eq = StepEquation([r"\frac{1}{2}+\frac{1}{3}", r"=\frac{3}{6}+\frac{2}{6}", r"=\frac{5}{6}"],
                          notes=["", "common denominator 6", "add numerators"])
        for a in eq.steps(1.2):
            self.play(a)
        self.play(eq.highlight(2))
        self.end_frame()

        # Frame 4: Number line
        self.begin_frame(4, 5)
        nl = NumberLineDiagram(x_range=(0, 6, 1))
        self.play(Create(nl.line), run_time=1.5)
        m = nl.mark(2, "2")
        j = nl.jump(2, 5, "+3")
        self.play(FadeIn(m), Create(j), run_time=1.5)
        self.end_frame()

        # Frame 5: Triangle
        self.begin_frame(5, 5)
        tri = LabeledTriangle(side_labels=["a", "b", "c"], right_angle_at=0, angle_labels={1: r"\theta"})
        for a in tri.build(1.5):
            self.play(a)
        self.end_frame()

        # Frame 6: Graph with moving tangent
        self.begin_frame(6, 6)
        fg = FunctionGraph(lambda x: x ** 2, x_range=(-2, 2, 1), y_range=(0, 4, 1), label="y=x^2")
        self.play(Create(fg.axes), Create(fg.graph), run_time=1.5)
        t = fg.tangent(-1.5)
        self.play(FadeIn(t), run_time=0.5)
        self.play(fg.move_tangent(1.5, run_time=3))
        self.end_frame()

        # Frame 7: Forces
        self.begin_frame(7, 4)
        fbd = FreeBodyDiagram([("F", (2, 0)), ("f", (-1, 0)), ("N", (0, 1.5)), ("mg", (0, -1.5))])
        self.play(FadeIn(fbd.body), run_time=0.5)
        self.play(*fbd.force_anims(1.0))
        self.end_frame()

        # Frame 8: Lens
        self.begin_frame(8, 6)
        lens = LensRayDiagram(focal_length=2, object_distance=3.5)
        for a in lens.build(1.0):
            self.play(a)
        for a in lens.ray_anims(1.0):
            self.play(a)
        self.end_frame()

        # Frame 9: Refraction
        self.begin_frame(9, 4)
        rd = RefractionDiagram(40)
        self.play(FadeIn(rd), run_time=1)
        self.play(*rd.ray_anims(1.0))
        self.end_frame()

        # Frame 10: Formula box and caption bar
        self.begin_frame(10, 4)
        box = FormulaBox(r"F = m a", title="Newton's second law")
        bar = CaptionBar("Force equals mass times acceleration")
        self.play(Create(box.box), Write(box.formula), run_time=1.5)
        self.play(FadeIn(bar), box.emphasize(), run_time=1.0)
        self.end_frame()
