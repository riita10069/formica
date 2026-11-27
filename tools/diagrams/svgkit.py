"""Tiny SVG helpers for the formica diagrams, rendered with headless Chromium."""
import html
import unicodedata

FONT = "Inter, 'Noto Sans CJK JP', sans-serif"


def tw(s, size):
    """Approximate rendered width of s at font size."""
    total = 0.0
    for c in s:
        if unicodedata.east_asian_width(c) in "WF":
            total += 1.0
        elif c == " ":
            total += 0.28
        elif c.isupper():
            total += 0.66
        else:
            total += 0.56
    return total * size


class Svg:
    def __init__(self, w, h, bg="#F8FAFC"):
        self.w, self.h = w, h
        self.parts = [f'<rect width="{w}" height="{h}" fill="{bg}"/>']
        self.over = []  # arrows and their labels, drawn above every box

    def rect(self, x, y, w, h, fill="#fff", stroke="#CBD5E1", rx=10, sw=1.5, dash=None, shadow=False):
        d = f' stroke-dasharray="{dash}"' if dash else ""
        f = ' filter="url(#sh)"' if shadow else ""
        self.parts.append(
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" '
            f'stroke="{stroke}" stroke-width="{sw}"{d}{f}/>')

    def text(self, x, y, s, size=13, weight=400, fill="#334155", anchor="start"):
        self.parts.append(
            f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" fill="{fill}" '
            f'text-anchor="{anchor}">{html.escape(s)}</text>')

    def lines(self, x, y, items, size=12.5, gap=19, fill="#475569", weight=400, anchor="start"):
        for i, s in enumerate(items):
            self.text(x, y + i * gap, s, size, weight, fill, anchor)

    def card(self, x, y, w, h, title, sub=(), fill="#fff", stroke="#CBD5E1", tcol="#0F172A",
             scol="#475569", tsize=15, ssize=12.5, center=False, shadow=True):
        self.rect(x, y, w, h, fill, stroke, shadow=shadow)
        sub = list(sub)
        block = tsize + 8 + len(sub) * (ssize + 6)
        ty = y + (h - block) / 2 + tsize
        if center:
            cx = x + w / 2
            self.text(cx, ty, title, tsize, 700, tcol, "middle")
            self.lines(cx, ty + 8 + ssize + 2, sub, ssize, ssize + 6, scol, anchor="middle")
        else:
            self.text(x + 14, ty, title, tsize, 700, tcol)
            self.lines(x + 14, ty + 8 + ssize + 2, sub, ssize, ssize + 6, scol)

    def pill(self, x, y, s, size=12, fill="#EEF2FF", stroke="#A5B4FC", col="#3730A3", h=26):
        w = tw(s, size) + 22
        self.rect(x, y, w, h, fill, stroke, rx=h / 2, sw=1.2)
        self.text(x + w / 2, y + h / 2 + size * 0.36, s, size, 600, col, "middle")
        return w

    def arrow(self, pts, color="#64748B", sw=2, dash=None, head=True):
        d = "M " + " L ".join(f"{x} {y}" for x, y in pts)
        da = f' stroke-dasharray="{dash}"' if dash else ""
        mk = f' marker-end="url(#ah-{color[1:]})"' if head else ""
        self._marker(color)
        self.over.append(
            f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{sw}" '
            f'stroke-linejoin="round"{da}{mk}/>')

    _markers = None

    def _marker(self, color):
        if self._markers is None:
            self._markers = {}
        if color not in self._markers:
            self._markers[color] = (
                f'<marker id="ah-{color[1:]}" viewBox="0 0 10 10" refX="8.5" refY="5" '
                f'markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
                f'<path d="M0 0 L10 5 L0 10 z" fill="{color}"/></marker>')

    def label(self, x, y, s, size=11.5, col="#475569", bg="#F8FAFC", anchor="middle", weight=600):
        w = tw(s, size) + 10
        x0 = x - w / 2 if anchor == "middle" else (x if anchor == "start" else x - w)
        self.over.append(f'<rect x="{x0}" y="{y - size - 2}" width="{w}" height="{size + 8}" rx="4" fill="{bg}"/>')
        self.over.append(f'<text x="{x0 + w / 2}" y="{y + 1}" font-size="{size}" font-weight="{weight}" '
                         f'fill="{col}" text-anchor="middle">{html.escape(s)}</text>')

    def icon(self, x, y, name, size=36):
        """tools/diagrams/icons の PNG を埋め込む。"""
        import base64
        from pathlib import Path
        data = base64.b64encode((Path(__file__).parent / "icons" / f"{name}.png").read_bytes()).decode()
        self.parts.append(f'<image x="{x}" y="{y}" width="{size}" height="{size}" href="data:image/png;base64,{data}"/>')

    def html(self):
        defs = ('<defs><filter id="sh" x="-10%" y="-10%" width="120%" height="130%">'
                '<feDropShadow dx="0" dy="1.5" stdDeviation="2" flood-color="#0F172A" flood-opacity="0.08"/>'
                '</filter>' + "".join((self._markers or {}).values()) + '</defs>')
        svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" '
               f'viewBox="0 0 {self.w} {self.h}" font-family="{FONT}">{defs}{"".join(self.parts)}{"".join(self.over)}</svg>')
        page = ('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0}'
                '</style></head><body>' + svg + '</body></html>')
        return svg, page
