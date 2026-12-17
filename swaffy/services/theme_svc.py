"""Dynamic White-Label Brand Theme Engine & Automatic Logo Palette Extractor."""
from __future__ import annotations

import colorsys
import io
import math
import re
from datetime import datetime, timezone
from typing import Any

from PIL import Image as PILImage

HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
SHORT_HEX_RE = re.compile(r"^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$")
RGB_FUNC_RE = re.compile(r"rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)", re.IGNORECASE)
ANY_HEX_RE = re.compile(r"#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b")

STANDARD_PRIMARY_HEX = "#0085fe"
STANDARD_SECONDARY_HEX = "#1b2432"
STANDARD_ACCENT_HEX = "#0ea5e9"

SAFE_FALLBACK_PRIMARY_HEX = "#1d4ed8"
SAFE_FALLBACK_SECONDARY_HEX = "#0f172a"
SAFE_FALLBACK_ACCENT_HEX = "#0284c7"


def normalize_hex(color: str | None, fallback: str = STANDARD_PRIMARY_HEX) -> str:
    raw = str(color or "").strip()
    if HEX_COLOR_RE.match(raw):
        return raw.lower()
    m = SHORT_HEX_RE.match(raw)
    if m:
        r, g, b = m.groups()
        return f"#{r}{r}{g}{g}{b}{b}".lower()
    return fallback.lower()


def _hex_to_rgb(hex_str: str) -> tuple[int, int, int]:
    h = normalize_hex(hex_str).lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def _rgb_to_hex(r: float, g: float, b: float) -> str:
    ri = max(0, min(255, int(round(r))))
    gi = max(0, min(255, int(round(g))))
    bi = max(0, min(255, int(round(b))))
    return f"#{ri:02x}{gi:02x}{bi:02x}"


def _mix_hex(hex_a: str, hex_b: str, weight_a: float) -> str:
    """Blend hex_a (weight_a in 0..1) into hex_b (1 - weight_a)."""
    w = max(0.0, min(1.0, float(weight_a)))
    ar, ag, ab = _hex_to_rgb(hex_a)
    br, bg, bb = _hex_to_rgb(hex_b)
    return _rgb_to_hex(ar * w + br * (1.0 - w), ag * w + bg * (1.0 - w), ab * w + bb * (1.0 - w))


def _relative_luminance(rgb: tuple[int, int, int]) -> float:
    def _chan(v: int) -> float:
        c = v / 255.0
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    r, g, b = rgb
    return 0.2126 * _chan(r) + 0.7152 * _chan(g) + 0.0722 * _chan(b)


def contrast_ratio(hex_a: str, hex_b: str) -> float:
    la = _relative_luminance(_hex_to_rgb(hex_a))
    lb = _relative_luminance(_hex_to_rgb(hex_b))
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def pick_accessible_fg(bg_hex: str) -> str:
    c_white = contrast_ratio(bg_hex, "#ffffff")
    c_dark = contrast_ratio(bg_hex, "#09090b")
    return "#ffffff" if c_white >= c_dark else "#09090b"


def _tune_primary_for_ui(r: int, g: int, b: int) -> str:
    """Keep brand hue faithful while guaranteeing clean SaaS contrast on buttons/nav."""
    h, l, s = colorsys.rgb_to_hls(r / 255.0, g / 255.0, b / 255.0)
    if s < 0.14:
        return SAFE_FALLBACK_PRIMARY_HEX
    # Clamp lightness into sweet-spot where brand buttons look crisp and authoritative
    l_clamped = max(0.26, min(0.46, l))
    s_clamped = max(0.42, min(0.88, s))
    nr, ng, nb = colorsys.hls_to_rgb(h, l_clamped, s_clamped)
    candidate = _rgb_to_hex(nr * 255, ng * 255, nb * 255)
    # Ensure white button text achieves >= 4.5:1 (or darken slightly until it does)
    for step in range(10):
        if contrast_ratio(candidate, "#ffffff") >= 4.5:
            break
        l_clamped = max(0.20, l_clamped - 0.03)
        nr, ng, nb = colorsys.hls_to_rgb(h, l_clamped, s_clamped)
        candidate = _rgb_to_hex(nr * 255, ng * 255, nb * 255)
    return candidate


def _derive_secondary_deep(primary_hex: str, seed_secondary: tuple[int, int, int] | None = None) -> str:
    """Derive a deep, high-contrast complementary header/document color (>= 7:1 on white)."""
    if seed_secondary:
        h, l, s = colorsys.rgb_to_hls(seed_secondary[0] / 255.0, seed_secondary[1] / 255.0, seed_secondary[2] / 255.0)
        l_deep = min(0.22, max(0.11, l))
        s_deep = min(0.55, max(0.25, s))
    else:
        pr, pg, pb = _hex_to_rgb(primary_hex)
        h, _, s = colorsys.rgb_to_hls(pr / 255.0, pg / 255.0, pb / 255.0)
        # Slight cool slate shift toward rich navy-slate harmonized with primary hue
        h = (h + 0.04) % 1.0
        l_deep = 0.16
        s_deep = min(0.45, max(0.24, s * 0.55))
    nr, ng, nb = colorsys.hls_to_rgb(h, l_deep, s_deep)
    return _rgb_to_hex(nr * 255, ng * 255, nb * 255)


def _derive_accent(primary_hex: str, seed_accent: tuple[int, int, int] | None = None) -> str:
    if seed_accent:
        r, g, b = seed_accent
        h, l, s = colorsys.rgb_to_hls(r / 255.0, g / 255.0, b / 255.0)
        l_clamped = max(0.36, min(0.54, l))
        s_clamped = max(0.45, min(0.88, s))
    else:
        pr, pg, pb = _hex_to_rgb(primary_hex)
        h, l, s = colorsys.rgb_to_hls(pr / 255.0, pg / 255.0, pb / 255.0)
        h = (h + 0.09) % 1.0
        l_clamped = max(0.38, min(0.52, l + 0.06))
        s_clamped = max(0.50, min(0.85, s))
    nr, ng, nb = colorsys.hls_to_rgb(h, l_clamped, s_clamped)
    return _rgb_to_hex(nr * 255, ng * 255, nb * 255)


def _color_distance(c1: tuple[int, int, int], c2: tuple[int, int, int]) -> float:
    return math.sqrt((c1[0] - c2[0]) ** 2 + (c1[1] - c2[1]) ** 2 + (c1[2] - c2[2]) ** 2) / 441.67


def _extract_svg_samples(raw_bytes: bytes) -> list[tuple[tuple[int, int, int], float]]:
    text = raw_bytes.decode("utf-8", errors="ignore")
    counts: dict[tuple[int, int, int], float] = {}

    for m in ANY_HEX_RE.finditer(text):
        hx = m.group(1)
        if len(hx) == 3:
            hx = "".join(ch * 2 for ch in hx)
        rgb = (int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16))
        counts[rgb] = counts.get(rgb, 0.0) + 1.0

    for m in RGB_FUNC_RE.finditer(text):
        rgb = tuple(max(0, min(255, int(m.group(i)))) for i in (1, 2, 3))
        counts[rgb] = counts.get(rgb, 0.0) + 1.0

    return list(counts.items())


def _extract_raster_samples(raw_bytes: bytes) -> list[tuple[tuple[int, int, int], float]]:
    img = PILImage.open(io.BytesIO(raw_bytes)).convert("RGBA")
    img.thumbnail((96, 96))
    pixels = list(img.get_flattened_data()) if hasattr(img, "get_flattened_data") else list(img.getdata())
    # Quantize into 16x16x16 color buckets so slight anti-aliasing merges cleanly
    buckets: dict[tuple[int, int, int], list[int]] = {}
    for r, g, b, a in pixels:
        if a < 80:
            continue
        key = (r >> 4, g >> 4, b >> 4)
        entry = buckets.get(key)
        if entry is None:
            buckets[key] = [r, g, b, 1]
        else:
            entry[0] += r
            entry[1] += g
            entry[2] += b
            entry[3] += 1

    out: list[tuple[tuple[int, int, int], float]] = []
    for r_sum, g_sum, b_sum, cnt in buckets.values():
        out.append(((int(r_sum / cnt), int(g_sum / cnt), int(b_sum / cnt)), float(cnt)))
    return out


def extract_palette_from_logo_bytes(raw_bytes: bytes | None) -> dict[str, Any]:
    """Analyze PNG/JPG/WEBP/SVG logo bytes and extract harmonious primary, secondary & accent colors."""
    if not raw_bytes:
        return {
            "primary": SAFE_FALLBACK_PRIMARY_HEX,
            "secondary": SAFE_FALLBACK_SECONDARY_HEX,
            "accent": SAFE_FALLBACK_ACCENT_HEX,
            "swatches": [SAFE_FALLBACK_PRIMARY_HEX, SAFE_FALLBACK_SECONDARY_HEX, SAFE_FALLBACK_ACCENT_HEX],
            "fallbackUsed": True,
            "sourceNote": "No image data supplied; using safe fallback brand palette.",
        }

    head = raw_bytes.lstrip()[:1024].lower()
    samples: list[tuple[tuple[int, int, int], float]] = []
    try:
        if head.startswith(b"<svg") or (head.startswith(b"<?xml") and b"<svg" in head):
            samples = _extract_svg_samples(raw_bytes)
        else:
            samples = _extract_raster_samples(raw_bytes)
    except Exception:
        samples = []

    if not samples:
        return {
            "primary": SAFE_FALLBACK_PRIMARY_HEX,
            "secondary": SAFE_FALLBACK_SECONDARY_HEX,
            "accent": SAFE_FALLBACK_ACCENT_HEX,
            "swatches": [SAFE_FALLBACK_PRIMARY_HEX, SAFE_FALLBACK_SECONDARY_HEX, SAFE_FALLBACK_ACCENT_HEX],
            "fallbackUsed": True,
            "sourceNote": "Could not decode image colors; applied safe fallback brand palette.",
        }

    total_weight = sum(w for _, w in samples) or 1.0
    scored: list[tuple[float, tuple[int, int, int]]] = []
    for rgb, w in samples:
        r, g, b = rgb
        h, l, s = colorsys.rgb_to_hls(r / 255.0, g / 255.0, b / 255.0)
        # Filter white/near-white background & pure black ink unless no chromatic pixels exist
        if l > 0.90 or l < 0.08:
            continue
        if s < 0.12:
            continue
        frac = w / total_weight
        lum_weight = 1.0 if 0.16 <= l <= 0.78 else 0.45
        score = (frac ** 0.60) * (0.35 + s * 1.25) * lum_weight
        scored.append((score, rgb))

    if not scored:
        return {
            "primary": SAFE_FALLBACK_PRIMARY_HEX,
            "secondary": SAFE_FALLBACK_SECONDARY_HEX,
            "accent": SAFE_FALLBACK_ACCENT_HEX,
            "swatches": [SAFE_FALLBACK_PRIMARY_HEX, SAFE_FALLBACK_SECONDARY_HEX, SAFE_FALLBACK_ACCENT_HEX],
            "fallbackUsed": True,
            "sourceNote": "Monochrome/low-saturation logo detected; applied high-contrast slate-cobalt palette.",
        }

    scored.sort(key=lambda item: item[0], reverse=True)
    primary_seed = scored[0][1]
    primary_hex = _tune_primary_for_ui(*primary_seed)

    distinct: list[tuple[int, int, int]] = [primary_seed]
    for _, rgb in scored[1:]:
        if all(_color_distance(rgb, prev) >= 0.20 for prev in distinct):
            distinct.append(rgb)
        if len(distinct) >= 4:
            break

    secondary_seed = distinct[1] if len(distinct) >= 2 else None
    accent_seed = distinct[2] if len(distinct) >= 3 else (distinct[1] if len(distinct) >= 2 else None)

    secondary_hex = _derive_secondary_deep(primary_hex, secondary_seed)
    accent_hex = _derive_accent(primary_hex, accent_seed)
    raw_swatches = [primary_hex, secondary_hex, accent_hex]
    for rgb in distinct:
        hx = _rgb_to_hex(*rgb)
        if hx not in raw_swatches:
            raw_swatches.append(hx)

    return {
        "primary": primary_hex,
        "secondary": secondary_hex,
        "accent": accent_hex,
        "swatches": raw_swatches[:5],
        "fallbackUsed": False,
        "sourceNote": "Automatically extracted and balanced for SaaS contrast from company logo.",
    }


def build_workspace_theme(
    *,
    mode: str = "standard",
    primary_hex: str | None = None,
    secondary_hex: str | None = None,
    accent_hex: str | None = None,
    extracted_swatches: list[str] | None = None,
    fallback_used: bool = False,
    source_logo_url: str | None = None,
) -> dict[str, Any]:
    """Build complete WCAG-balanced Light + Dark workspace UI color tokens."""
    clean_mode = "brand" if str(mode or "").strip().lower() == "brand" else "standard"

    if clean_mode == "standard":
        p_hex = STANDARD_PRIMARY_HEX
        s_hex = STANDARD_SECONDARY_HEX
        a_hex = STANDARD_ACCENT_HEX
        p_hover = "#006cd1"
        p_fg = "#ffffff"
        light_tokens = {
            "canvas": "#fafafa",
            "surface": "#ffffff",
            "inset": "#f4f4f5",
            "sidebarBg": "#ffffff",
            "headerBg": "#fafafa",
            "textPrimary": "#09090b",
            "textSecondary": "#71717a",
            "border": "#e4e4e7",
            "borderStrong": "#d4d4d8",
            "hoverBg": "#f4f4f5",
            "activeNavBg": "#eff6ff",
            "activeNavFg": "#006cd1",
        }
        dark_tokens = {
            "canvas": "#09090b",
            "surface": "#111114",
            "inset": "#18181b",
            "sidebarBg": "#0c0c0f",
            "headerBg": "#09090b",
            "textPrimary": "#fafafa",
            "textSecondary": "#a1a1aa",
            "border": "#27272a",
            "borderStrong": "#3f3f46",
            "hoverBg": "#18181b",
            "activeNavBg": "#172554",
            "activeNavFg": "#60a5fa",
        }
    else:
        p_hex = normalize_hex(primary_hex, SAFE_FALLBACK_PRIMARY_HEX)
        s_hex = normalize_hex(secondary_hex, "") or _derive_secondary_deep(p_hex)
        if not HEX_COLOR_RE.match(s_hex) or contrast_ratio(s_hex, "#ffffff") < 6.0:
            s_hex = _derive_secondary_deep(p_hex)
        a_hex = normalize_hex(accent_hex, "") or _derive_accent(p_hex)
        p_hover = _mix_hex(p_hex, "#09090b", 0.85)
        p_fg = pick_accessible_fg(p_hex)

        # Crisp white card/table surfaces + subtle brand-harmonized chrome & active states
        active_bg_light = _mix_hex(p_hex, "#ffffff", 0.11)
        active_fg_light = p_hex if contrast_ratio(p_hex, active_bg_light) >= 4.5 else _mix_hex(p_hex, "#09090b", 0.72)
        active_bg_dark = _mix_hex(p_hex, "#09090b", 0.22)
        active_fg_dark = _mix_hex(p_hex, "#ffffff", 0.42)
        if contrast_ratio(active_fg_dark, active_bg_dark) < 4.5:
            active_fg_dark = "#f8fafc"

        light_tokens = {
            "canvas": _mix_hex(p_hex, "#fafafa", 0.025),
            "surface": "#ffffff",
            "inset": _mix_hex(p_hex, "#f4f4f5", 0.045),
            "sidebarBg": _mix_hex(p_hex, "#ffffff", 0.03),
            "headerBg": _mix_hex(p_hex, "#fafafa", 0.035),
            "textPrimary": "#09090b",
            "textSecondary": "#52525b",
            "border": _mix_hex(p_hex, "#e4e4e7", 0.08),
            "borderStrong": _mix_hex(p_hex, "#d4d4d8", 0.12),
            "hoverBg": _mix_hex(p_hex, "#f4f4f5", 0.06),
            "activeNavBg": active_bg_light,
            "activeNavFg": active_fg_light,
        }
        dark_tokens = {
            "canvas": _mix_hex(p_hex, "#09090b", 0.04),
            "surface": _mix_hex(p_hex, "#111114", 0.045),
            "inset": _mix_hex(p_hex, "#18181b", 0.06),
            "sidebarBg": _mix_hex(p_hex, "#0c0c0f", 0.06),
            "headerBg": _mix_hex(p_hex, "#09090b", 0.05),
            "textPrimary": "#fafafa",
            "textSecondary": "#a1a1aa",
            "border": _mix_hex(p_hex, "#27272a", 0.10),
            "borderStrong": _mix_hex(p_hex, "#3f3f46", 0.14),
            "hoverBg": _mix_hex(p_hex, "#18181b", 0.08),
            "activeNavBg": active_bg_dark,
            "activeNavFg": active_fg_dark,
        }

    swatches = [normalize_hex(x) for x in (extracted_swatches or [p_hex, s_hex, a_hex]) if normalize_hex(x, "")][:5]
    return {
        "mode": clean_mode,
        "primary": p_hex,
        "primaryHover": p_hover,
        "primaryFg": p_fg,
        "secondary": s_hex,
        "accent": a_hex,
        "legacySidebarBg": s_hex if clean_mode == "brand" else "#1b2432",
        "extractedSwatches": swatches,
        "fallbackUsed": bool(fallback_used),
        "sourceLogoUrl": source_logo_url or "",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "status": {
            "success": "#16a34a",
            "warning": "#d97706",
            "error": "#dc2626",
            "info": a_hex if clean_mode == "brand" else "#0284c7",
        },
        "light": light_tokens,
        "dark": dark_tokens,
    }


def theme_css_variables_block(theme: dict[str, Any]) -> str:
    """Render deterministic CSS variable block injected into <head> to prevent theme flash."""
    lt = theme.get("light") or {}
    dk = theme.get("dark") or {}
    st = theme.get("status") or {}
    p = theme.get("primary") or STANDARD_PRIMARY_HEX
    ph = theme.get("primaryHover") or "#006cd1"
    pfg = theme.get("primaryFg") or "#ffffff"
    sec = theme.get("secondary") or STANDARD_SECONDARY_HEX
    acc = theme.get("accent") or STANDARD_ACCENT_HEX
    leg_sb = theme.get("legacySidebarBg") or "#1b2432"

    return (
        ":root {"
        f" --brand-accent: {p};"
        f" --brand-accent-hover: {ph};"
        f" --brand-primary-fg: {pfg};"
        f" --brand-navy: {sec};"
        f" --brand-highlight: {acc};"
        f" --swaffy-primary: {p};"
        f" --swaffy-primary-hover: {ph};"
        f" --swaffy-primary-fg: {pfg};"
        f" --swaffy-navy: {sec};"
        f" --swaffy-sidebar-bg: {leg_sb};"
        f" --sw-canvas: {lt.get('canvas', '#fafafa')};"
        f" --sw-surface: {lt.get('surface', '#ffffff')};"
        f" --sw-text: {lt.get('textPrimary', '#09090b')};"
        f" --sw-text-muted: {lt.get('textSecondary', '#71717a')};"
        f" --sw-border: {lt.get('border', '#e4e4e7')};"
        f" --swaffy-bg: {lt.get('canvas', '#fafafa')};"
        f" --swaffy-surface: {lt.get('surface', '#ffffff')};"
        f" --swaffy-text: {lt.get('textPrimary', '#09090b')};"
        f" --swaffy-border: {lt.get('border', '#e4e4e7')};"
        f" --adm-canvas: {lt.get('canvas', '#fafafa')};"
        f" --adm-surface: {lt.get('surface', '#ffffff')};"
        f" --adm-inset: {lt.get('inset', '#f4f4f5')};"
        f" --adm-rail-bg: {lt.get('sidebarBg', '#ffffff')};"
        f" --adm-header-bg: {lt.get('headerBg', '#fafafa')};"
        f" --adm-border: {lt.get('border', '#e4e4e7')};"
        f" --adm-border-strong: {lt.get('borderStrong', '#d4d4d8')};"
        f" --adm-text: {lt.get('textPrimary', '#09090b')};"
        f" --adm-text-muted: {lt.get('textSecondary', '#71717a')};"
        f" --adm-hover: {lt.get('hoverBg', '#f4f4f5')};"
        f" --adm-active-bg: {lt.get('activeNavBg', '#eff6ff')};"
        f" --adm-active-fg: {lt.get('activeNavFg', '#006cd1')};"
        f" --adm-success: {st.get('success', '#16a34a')};"
        f" --adm-warn: {st.get('warning', '#d97706')};"
        f" --adm-danger: {st.get('error', '#dc2626')};"
        f" --adm-info: {st.get('info', '#0284c7')};"
        " }"
        ' html[data-theme="dark"] {'
        f" --sw-canvas: {dk.get('canvas', '#09090b')};"
        f" --sw-surface: {dk.get('surface', '#111114')};"
        f" --sw-text: {dk.get('textPrimary', '#fafafa')};"
        f" --sw-text-muted: {dk.get('textSecondary', '#a1a1aa')};"
        f" --sw-border: {dk.get('border', '#27272a')};"
        f" --swaffy-bg: {dk.get('canvas', '#09090b')};"
        f" --swaffy-surface: {dk.get('surface', '#111114')};"
        f" --swaffy-text: {dk.get('textPrimary', '#fafafa')};"
        f" --swaffy-border: {dk.get('border', '#27272a')};"
        f" --adm-canvas: {dk.get('canvas', '#09090b')};"
        f" --adm-surface: {dk.get('surface', '#111114')};"
        f" --adm-inset: {dk.get('inset', '#18181b')};"
        f" --adm-rail-bg: {dk.get('sidebarBg', '#0c0c0f')};"
        f" --adm-header-bg: {dk.get('headerBg', '#09090b')};"
        f" --adm-border: {dk.get('border', '#27272a')};"
        f" --adm-border-strong: {dk.get('borderStrong', '#3f3f46')};"
        f" --adm-text: {dk.get('textPrimary', '#fafafa')};"
        f" --adm-text-muted: {dk.get('textSecondary', '#a1a1aa')};"
        f" --adm-hover: {dk.get('hoverBg', '#18181b')};"
        f" --adm-active-bg: {dk.get('activeNavBg', '#172554')};"
        f" --adm-active-fg: {dk.get('activeNavFg', '#60a5fa')};"
        " }"
    )


def resolve_company_theme(company, company_settings=None, business_profile=None) -> dict[str, Any]:
    """Resolve active company's persistent theme without cross-tenant leakage."""
    if not company:
        return build_workspace_theme(mode="standard")

    mode = (getattr(company_settings, "theme_mode", None) or "standard").strip().lower()
    if mode not in ("brand", "standard"):
        mode = "standard"

    saved = getattr(company_settings, "brand_palette_json", None)
    saved = saved if isinstance(saved, dict) else {}

    if mode == "standard":
        return build_workspace_theme(
            mode="standard",
            extracted_swatches=saved.get("extractedSwatches"),
            fallback_used=bool(saved.get("fallbackUsed", False)),
            source_logo_url=(getattr(company, "logo_url", None) or ""),
        )

    # Brand mode: rebuild from stored palette (or fallback cleanly to company.primary_color)
    stored_primary = saved.get("primary") or getattr(business_profile, "primary_color", None) or getattr(company, "primary_color", None) or STANDARD_PRIMARY_HEX
    stored_secondary = saved.get("secondary")
    stored_accent = saved.get("accent")
    return build_workspace_theme(
        mode="brand",
        primary_hex=stored_primary,
        secondary_hex=stored_secondary,
        accent_hex=stored_accent,
        extracted_swatches=saved.get("extractedSwatches"),
        fallback_used=bool(saved.get("fallbackUsed", False)),
        source_logo_url=saved.get("sourceLogoUrl") or getattr(company, "logo_url", None) or "",
    )
