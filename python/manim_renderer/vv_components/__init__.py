"""Vibe Video component library for generated Manim scenes.

Generated scripts start with:

    from manim import *
    from vv_components import *

    class StoryboardScene(VVScene):
        def construct(self):
            ...

The second import also replaces MathTex/Tex with a Text-based stand-in when
LaTeX is not installed, so the same script renders with or without LaTeX.
"""

from .components import *  # noqa: F401,F403
from .components import __all__ as _components_all
from .layout import CAPTION, LEFT_ZONE, MAIN, RIGHT_ZONE, TITLE, ZONES, Zone, fit_in, place_in
from .scene import VVScene, VVScene3D
from .template import TemplateScene, safe_function
from .tex import Formula, Label, latex_available, plain_math_class, tex_to_plain

__version__ = "1.1.0"

__all__ = [
    *_components_all,
    "VVScene", "VVScene3D", "TemplateScene", "safe_function", "Formula", "Label", "latex_available", "tex_to_plain",
    "Zone", "ZONES", "TITLE", "MAIN", "LEFT_ZONE", "RIGHT_ZONE", "CAPTION", "fit_in", "place_in",
]

# `from manim import *` leaves out the ease_* rate functions (they live in
# manim.rate_functions); export them so `rate_func=ease_out_cubic` just works.
from manim.utils import rate_functions as _rf

_EASE = [n for n in dir(_rf) if n.startswith("ease_") and callable(getattr(_rf, n))]
globals().update({n: getattr(_rf, n) for n in _EASE})
__all__ += _EASE

if not latex_available():
    MathTex = plain_math_class()
    Tex = plain_math_class()
    __all__ += ["MathTex", "Tex"]
