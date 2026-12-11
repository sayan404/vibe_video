"""Static checks on a generated scene script, before anything runs.

Errors stop the render (the script goes back for repair); warnings are reported only.
"""

from __future__ import annotations

import ast
import builtins
import re
from typing import Any

__all__ = ["lint_script", "ALLOWED_IMPORTS"]

ALLOWED_IMPORTS = {"manim", "vv_components", "math", "numpy", "typing", "itertools", "functools", "__future__"}
BANNED_CALLS = {"open", "exec", "eval", "compile", "__import__", "input", "breakpoint", "globals", "locals", "vars"}
POSITIONING_METHODS = {"move_to", "next_to", "shift", "align_to", "put_start_and_end_on"}
FRAME_MARKER = re.compile(r"^\s*#\s*Frame\s+(\d+)\s*:?\s*(.*)$", re.M)
LATEX_CLASSES = {"MathTex", "Tex", "SingleStringMathTex"}
# Devanagari (Hindi) and Bengali: LaTeX in the render image cannot typeset them.
INDIC_TEXT = re.compile(r"[ऀ-৿]")


def _known_names(tree: ast.AST) -> set[str]:
    import manim
    import vv_components

    names = set(dir(builtins)) | set(dir(manim)) | set(vv_components.__all__)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.arg):
            names.add(node.arg)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            names.add(node.id)
        elif isinstance(node, ast.alias):
            names.add((node.asname or node.name).split(".")[0])
        elif isinstance(node, ast.ExceptHandler) and node.name:
            names.add(node.name)
        elif isinstance(node, ast.ImportFrom) and any(a.name == "*" for a in node.names) and node.module:
            try:
                mod = __import__(node.module, fromlist=["*"])
                names |= set(getattr(mod, "__all__", dir(mod)))
            except Exception:
                pass
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            names |= set(node.names)
    return names


def _rate_functions() -> set[str]:
    from manim.utils import rate_functions

    return {n for n in dir(rate_functions) if not n.startswith("_")}


def _is_get_method_ref(node: ast.AST) -> bool:
    return isinstance(node, ast.Attribute) and node.attr.startswith("get_")


def lint_script(source: str, scene_name: str = "StoryboardScene") -> dict[str, Any]:
    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    def err(line: int | None, msg: str) -> None:
        errors.append({"line": line, "message": msg})

    def warn(line: int | None, msg: str) -> None:
        warnings.append({"line": line, "message": msg})

    try:
        tree = ast.parse(source)
    except SyntaxError as e:
        err(e.lineno, f"SyntaxError: {e.msg}")
        return {"errors": errors, "warnings": warnings, "usesVVScene": False}

    # Imports
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.split(".")[0] not in ALLOWED_IMPORTS:
                    err(node.lineno, f"import of '{a.name}' is not allowed (allowed: manim, vv_components, math, numpy)")
        elif isinstance(node, ast.ImportFrom):
            mod = (node.module or "").split(".")[0]
            if node.level or mod not in ALLOWED_IMPORTS:
                err(node.lineno, f"import from '{node.module}' is not allowed (allowed: manim, vv_components, math, numpy)")

    # Scene class
    scene_cls = next((n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == scene_name), None)
    uses_vv = False
    is_template = False
    if scene_cls is None:
        err(None, f"no class named {scene_name}")
    else:
        bases = {b.id if isinstance(b, ast.Name) else getattr(b, "attr", "") for b in scene_cls.bases}
        is_template = "TemplateScene" in bases
        uses_vv = bool(bases & {"VVScene", "VVScene3D", "TemplateScene"})
        if not uses_vv:
            warn(scene_cls.lineno, f"{scene_name} should extend VVScene (got {', '.join(sorted(bases)) or 'nothing'})")
        if is_template and not any(isinstance(s, ast.Assign) and any(getattr(t, "id", "") == "SPEC" for t in s.targets)
                                   for s in scene_cls.body):
            err(scene_cls.lineno, f"{scene_name} extends TemplateScene but sets no SPEC")

    known = _known_names(tree)
    rate_funcs = _rate_functions()
    begin_ids: list[tuple[int, int]] = []
    end_count = 0
    reported_names: set[str] = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id not in known:
            if node.id not in reported_names:
                reported_names.add(node.id)
                err(node.lineno, f"name '{node.id}' is not defined (not part of Manim 0.19 or vv_components)")
        if isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name) and f.id in BANNED_CALLS:
                err(node.lineno, f"call to '{f.id}' is not allowed")
            if isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name) and f.value.id == "self":
                if f.attr == "begin_frame":
                    if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, int):
                        begin_ids.append((node.args[0].value, node.lineno))
                    else:
                        err(node.lineno, "self.begin_frame needs a literal frame number as its first argument")
                    if len(node.args) < 2 or not isinstance(node.args[1], ast.Constant) \
                            or not isinstance(node.args[1].value, (int, float)):
                        err(node.lineno, "self.begin_frame needs a literal duration as its second argument")
                elif f.attr == "end_frame":
                    end_count += 1
            fname = f.id if isinstance(f, ast.Name) else (f.attr if isinstance(f, ast.Attribute) else "")
            if fname in LATEX_CLASSES:
                for a in node.args:
                    if isinstance(a, ast.Constant) and isinstance(a.value, str) and INDIC_TEXT.search(a.value):
                        err(node.lineno, f"{fname} cannot typeset Hindi/Bengali text: put the words in Text(...) "
                                         "and keep only the formula in MathTex")
                        break
            if isinstance(f, ast.Attribute) and f.attr in POSITIONING_METHODS:
                for a in node.args:
                    if _is_get_method_ref(a):
                        err(node.lineno, f"'{a.attr}' is used without parentheses: write {a.attr}()")
            for kw in node.keywords:
                if kw.arg == "rate_func" and isinstance(kw.value, ast.Name) and kw.value.id not in rate_funcs \
                        and kw.value.id not in known - set(dir(builtins)):
                    err(node.lineno, f"unknown rate function '{kw.value.id}'")
        if isinstance(node, ast.BinOp):
            for side in (node.left, node.right):
                if _is_get_method_ref(side):
                    err(node.lineno, f"'{side.attr}' is used without parentheses: write {side.attr}()")

    if uses_vv and not is_template:
        if not begin_ids:
            err(None, "the scene has no self.begin_frame(...) / self.end_frame() frame")
        markers = [int(m.group(1)) for m in FRAME_MARKER.finditer(source)]
        ids = [i for i, _ in begin_ids]
        if ids != list(range(1, len(ids) + 1)):
            err(None, f"self.begin_frame calls must number frames 1..N in order (found {ids})")
        if markers and sorted(markers) != sorted(ids):
            err(None, f"'# Frame N:' comments {markers} do not match begin_frame calls {ids}")
        if end_count < len(ids):
            err(None, f"{len(ids)} begin_frame calls but only {end_count} end_frame calls")

    return {"errors": errors, "warnings": warnings, "usesVVScene": uses_vv}
