## 8. Route notes (each scene names its route)

### scene.math (equations and proofs)
- Use `StepEquation` for worked solutions; reveal one line per narration sentence and
  `highlight(i)` the line being discussed. Box the final answer (`SurroundingRectangle` or
  `FormulaBox`).
- Colour the same quantity the same way in every line (`Formula(...).set_color_by_tex`
  only works with LaTeX installed: prefer colouring whole lines or using separate
  `Formula` pieces arranged with `arrange(RIGHT, buff=0.15)`).
- For geometric proofs, draw the figure in `LEFT_ZONE` and the algebra in `RIGHT_ZONE`; link
  them with `Indicate` on the part of the figure each step talks about.
- Prefer `Transform`/`ReplacementTransform` between consecutive steps over writing a wall
  of equations; keep at most 4 lines on screen.

### scene.graph (plots and motion graphs)
- Choose axis ranges that fit the data with a little margin; label axes with quantity and
  unit (`Text("t (s)", font_size=24)` next to the axis end). Use `FunctionGraph` for a
  formula with a moving tangent.
- Draw axes first, then the curve with `Create(graph, run_time=2)`, then the point of
  interest. Move along the curve with a `ValueTracker` + `always_redraw` dot and a live
  `DecimalNumber` readout.
- Areas: `axes.get_area(graph, x_range=[a, b], color=BLUE, opacity=0.4)`; Riemann sums:
  `axes.get_riemann_rectangles(graph, x_range=[a, b], dx=0.5)`.
- v-t graphs: slope = acceleration (show rise/run with a `Brace` or dashed lines); area =
  displacement. s-t graphs: slope = velocity.

### scene.diagram (physics and geometry diagrams)
- Draw the situation before any equation: objects, then labelled vectors (`ForceArrow`,
  `FreeBodyDiagram`), rays (`LensRayDiagram`, `RefractionDiagram`) or constructions.
- Scale vectors consistently (bigger force = longer arrow) and label them with value and
  unit. Animate motion that the narration describes (a block sliding, a ray bending).
- Keep labels outside shapes and away from arrows; check `fit_in` after building.

### scene.code (code walkthroughs)
- Show code only with `CodeWalkthrough` (Python unless told otherwise), at most 12 lines.
  Step the highlight through the lines in the order the narration explains them.
- Show the program's output in a box beside or below the code
  (`Text(output, font="DejaVu Sans Mono", font_size=26)` inside a `SurroundingRectangle`),
  revealed when the narration reaches it. Track changing variables in a small table if useful.
- Code on the left (`LEFT_ZONE`), explanation or output on the right (`RIGHT_ZONE`).

### scene.3d (solids, surfaces, 3D vectors)
- `class Scene_<id>(VVScene3D)`. Start with
  `self.set_camera_orientation(phi=70 * DEGREES, theta=-45 * DEGREES)`.
- 3D objects: `ThreeDAxes`, `Cube`, `Prism`, `Sphere`, `Cylinder`, `Cone`, `Torus`,
  `Arrow3D`, `Line3D`, `Dot3D`, `Surface(lambda u, v: axes.c2p(u, v, f(u, v)), u_range=..., v_range=..., resolution=(16, 16))`.
  Keep `resolution` at or below (24, 24): renders are slow.
- ALL text (headers, labels, formulas) must be added with `self.add_fixed_in_frame_mobjects(mob)`
  BEFORE animating it, so it stays readable and is layout-checked. Place it in TITLE or the
  edges of MAIN, never over the 3D object's centre.
- Camera motion counts as motion: `self.begin_ambient_camera_rotation(rate=0.2)` ...
  `self.stop_ambient_camera_rotation()`, or `self.move_camera(phi=..., theta=..., run_time=2)`.
- Use semi-transparent fills (`fill_opacity=0.5-0.7`) so edges inside stay visible.

### scene.custom
- Anything else: follow the general rules above and prefer components where they fit.
