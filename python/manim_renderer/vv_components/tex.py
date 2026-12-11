"""Math text that uses LaTeX when it is installed and falls back to plain Text.

The render image always has LaTeX. A developer machine may not, so every
component builds its formulas through `Formula` and works either way.
"""

from __future__ import annotations

import os
import re
import shutil
from functools import lru_cache

from manim import DOWN, RIGHT, WHITE, MathTex, Text, VGroup

__all__ = ["latex_available", "Formula", "Label", "tex_to_plain", "PLAIN_FONT_SCALE"]

# Text renders larger than MathTex at the same font_size; this keeps them alike.
PLAIN_FONT_SCALE = 0.8


@lru_cache(maxsize=1)
def latex_available() -> bool:
    """Whether MathTex works here.

    VV_LATEX=1/0 forces the answer (the render image sets 1). Otherwise latex and
    dvisvgm must be on PATH and a tiny formula must actually compile: some installs
    have both programs but cannot convert DVI to SVG. The result of that test is
    cached in a temp file per install so it costs time only once.
    """
    forced = os.environ.get("VV_LATEX", "").strip().lower()
    if forced in ("1", "true", "yes"):
        return True
    if forced in ("0", "false", "no"):
        return False
    latex, dvisvgm = shutil.which("latex"), shutil.which("dvisvgm")
    if not (latex and dvisvgm):
        return False
    import json
    import tempfile

    key = f"{latex}|{os.path.getmtime(latex)}|{dvisvgm}|{os.path.getmtime(dvisvgm)}"
    cache = os.path.join(tempfile.gettempdir(), "vv_latex_check.json")
    try:
        with open(cache, "r", encoding="utf-8") as f:
            saved = json.load(f)
        if saved.get("key") == key:
            return bool(saved.get("ok"))
    except (OSError, ValueError):
        pass
    try:
        MathTex("x")
        ok = True
    except Exception:
        ok = False
    try:
        with open(cache, "w", encoding="utf-8") as f:
            json.dump({"key": key, "ok": ok}, f)
    except OSError:
        pass
    return ok


_SYMBOLS = {
    r"\times": "×", r"\cdot": "·", r"\div": "÷", r"\pm": "±", r"\mp": "∓",
    r"\leq": "≤", r"\le": "≤", r"\geq": "≥", r"\ge": "≥", r"\neq": "≠", r"\ne": "≠",
    r"\approx": "≈", r"\propto": "∝", r"\infty": "∞", r"\to": "→", r"\rightarrow": "→",
    r"\Rightarrow": "⇒", r"\leftarrow": "←", r"\degree": "°", r"\circ": "°",
    r"\angle": "∠", r"\triangle": "△", r"\perp": "⊥", r"\parallel": "∥",
    r"\alpha": "α", r"\beta": "β", r"\gamma": "γ", r"\delta": "δ", r"\Delta": "Δ",
    r"\theta": "θ", r"\lambda": "λ", r"\mu": "μ", r"\pi": "π", r"\rho": "ρ",
    r"\sigma": "σ", r"\Sigma": "Σ", r"\omega": "ω", r"\Omega": "Ω", r"\phi": "φ",
    r"\varphi": "φ", r"\epsilon": "ε", r"\varepsilon": "ε", r"\tau": "τ", r"\eta": "η",
    r"\,": " ", r"\;": " ", r"\:": " ", r"\!": "", r"\quad": "  ", r"\qquad": "    ",
    r"\left": "", r"\right": "", r"\displaystyle": "", r"\%": "%",
}
_SUPERSCRIPTS = str.maketrans("0123456789+-=()n", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿ")
_SUBSCRIPTS = str.maketrans("0123456789+-=()", "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎")


def _script(body: str, table: dict, marker: str) -> str:
    converted = body.translate(table)
    if all(ch in "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿ₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎" for ch in converted):
        return converted
    return f"{marker}({body})" if len(body) > 1 else f"{marker}{body}"


def tex_to_plain(tex: str) -> str:
    """Best-effort conversion of simple LaTeX math to readable Unicode text."""
    s = tex
    # \frac{a}{b} -> (a)/(b), innermost first.
    frac = re.compile(r"\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}")
    while frac.search(s):
        s = frac.sub(lambda m: f"{_wrap(m.group(1))}/{_wrap(m.group(2))}", s)
    s = re.sub(r"\\sqrt\{([^{}]*)\}", lambda m: f"√{_wrap(m.group(1))}", s)
    s = re.sub(r"\\(?:text|mathrm|mathbf|operatorname|vec|overline|hat)\{([^{}]*)\}", r"\1", s)
    for k in sorted(_SYMBOLS, key=len, reverse=True):
        s = s.replace(k, _SYMBOLS[k])
    s = re.sub(r"\^\{([^{}]*)\}", lambda m: _script(m.group(1), _SUPERSCRIPTS, "^"), s)
    s = re.sub(r"\^(\w)", lambda m: _script(m.group(1), _SUPERSCRIPTS, "^"), s)
    s = re.sub(r"_\{([^{}]*)\}", lambda m: _script(m.group(1), _SUBSCRIPTS, "_"), s)
    s = re.sub(r"_(\w)", lambda m: _script(m.group(1), _SUBSCRIPTS, "_"), s)
    s = re.sub(r"\\(sin|cos|tan|log|ln|exp|lim)\b", r"\1", s)
    s = s.replace("{", "").replace("}", "").replace("\\", "")
    return re.sub(r"\s+", " ", s).strip()


def _wrap(part: str) -> str:
    part = part.strip()
    return part if re.fullmatch(r"[\w.\\]+", part) else f"({part})"


class _PlainMath(VGroup):
    """Stand-in for MathTex without LaTeX: one Text per tex string, side by side."""

    def __init__(self, *tex_strings: str, font_size: float = 48, color=WHITE, **kwargs):
        kwargs.pop("tex_template", None)
        kwargs.pop("substrings_to_isolate", None)
        kwargs.pop("tex_to_color_map", None)
        kwargs.pop("arg_separator", None)
        parts = [
            Text(tex_to_plain(s) or " ", font_size=font_size * PLAIN_FONT_SCALE, color=color)
            for s in tex_strings
        ]
        super().__init__(*parts, **kwargs)
        self.arrange(RIGHT, buff=0.12)
        self.tex_strings = list(tex_strings)


def Formula(*tex_strings: str, font_size: float = 44, color=WHITE, **kwargs):
    """MathTex when LaTeX is available, otherwise a Text rendering of the same math."""
    if latex_available():
        return MathTex(*tex_strings, font_size=font_size, color=color, **kwargs)
    return _PlainMath(*tex_strings, font_size=font_size, color=color)


def Label(text: str, font_size: float = 30, color=WHITE, **kwargs) -> Text:
    """Short plain-text label (words, not math)."""
    return Text(text, font_size=font_size, color=color, **kwargs)


def plain_math_class():
    """MathTex/Tex replacement exported by the package when LaTeX is missing."""
    return _PlainMath


# Keep DOWN imported for callers that arrange Formula groups vertically.
_ = DOWN
