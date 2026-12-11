"""Layout grid for a 16:9 Manim frame (14.22 x 8 units).

    +--------------------------------------------------+  y = 4.0
    |                     TITLE                        |
    +--------------------------------------------------+  y = 2.9
    |                                                  |
    |          MAIN  (LEFT half | RIGHT half)          |
    |                                                  |
    +--------------------------------------------------+  y = -3.0
    |       CAPTION (reserved for burned subtitles)    |
    +--------------------------------------------------+  y = -4.0

Nothing the scene draws should enter the CAPTION zone: subtitles are burned in
there after the render.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from manim import DOWN, LEFT, ORIGIN, RIGHT, UP, Mobject

__all__ = ["Zone", "ZONES", "TITLE", "MAIN", "LEFT_ZONE", "RIGHT_ZONE", "CAPTION",
           "SAFE_X", "fit_in", "place_in", "zone"]

SAFE_X = 6.75  # horizontal safe area: |x| <= SAFE_X


@dataclass(frozen=True)
class Zone:
    name: str
    left: float
    right: float
    bottom: float
    top: float

    @property
    def width(self) -> float:
        return self.right - self.left

    @property
    def height(self) -> float:
        return self.top - self.bottom

    @property
    def center(self) -> np.ndarray:
        return np.array([(self.left + self.right) / 2, (self.bottom + self.top) / 2, 0.0])

    def point(self, direction=ORIGIN) -> np.ndarray:
        """Point on the zone's box: ORIGIN is the centre, UL the top-left corner, etc."""
        d = np.array(direction, dtype=float)
        return self.center + np.array([d[0] * self.width / 2, d[1] * self.height / 2, 0.0])

    def contains(self, mob: Mobject, tol: float = 0.05) -> bool:
        return (
            mob.get_left()[0] >= self.left - tol and mob.get_right()[0] <= self.right + tol
            and mob.get_bottom()[1] >= self.bottom - tol and mob.get_top()[1] <= self.top + tol
        )


TITLE = Zone("title", -SAFE_X, SAFE_X, 2.9, 3.85)
MAIN = Zone("main", -SAFE_X, SAFE_X, -2.9, 2.75)
LEFT_ZONE = Zone("left", -SAFE_X, -0.15, -2.9, 2.75)
RIGHT_ZONE = Zone("right", 0.15, SAFE_X, -2.9, 2.75)
CAPTION = Zone("caption", -7.11, 7.11, -4.0, -3.0)

ZONES = {"title": TITLE, "main": MAIN, "left": LEFT_ZONE, "right": RIGHT_ZONE, "caption": CAPTION}


def zone(name_or_zone) -> Zone:
    if isinstance(name_or_zone, Zone):
        return name_or_zone
    try:
        return ZONES[str(name_or_zone).lower()]
    except KeyError:
        raise ValueError(f"Unknown zone {name_or_zone!r}; use one of {sorted(ZONES)}") from None


def fit_in(mob: Mobject, where="main", buff: float = 0.1, upscale: bool = False) -> Mobject:
    """Scale `mob` down (never up unless upscale=True) so it fits inside the zone, then centre it there."""
    z = zone(where)
    avail_w = max(z.width - 2 * buff, 0.1)
    avail_h = max(z.height - 2 * buff, 0.1)
    w, h = mob.width, mob.height
    if w > 0 and h > 0:
        factor = min(avail_w / w, avail_h / h)
        if factor < 1 or upscale:
            mob.scale(factor)
    mob.move_to(z.center)
    return mob


def place_in(mob: Mobject, where="main", direction=ORIGIN, buff: float = 0.1, fit: bool = True) -> Mobject:
    """Fit `mob` into the zone and align it to a side/corner of it (e.g. UP, LEFT, UL)."""
    z = zone(where)
    if fit:
        fit_in(mob, z, buff)
    d = np.array(direction, dtype=float)
    target = z.center.copy()
    if d[0] > 0:
        target[0] = z.right - buff - mob.width / 2
    elif d[0] < 0:
        target[0] = z.left + buff + mob.width / 2
    if d[1] > 0:
        target[1] = z.top - buff - mob.height / 2
    elif d[1] < 0:
        target[1] = z.bottom + buff + mob.height / 2
    mob.move_to(target)
    return mob


# Re-exported direction names are handy in generated code that only imports this package.
_ = (UP, DOWN, LEFT, RIGHT)
