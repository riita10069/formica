"""formica のロゴ、蟻の絵、README の動く図を SVG で書き出す。

    python3 -I tools/brand/brand.py docs/assets/brand

GitHub の README は SVG を img で読み、外のフォントを読み込まないので、ロゴの文字は字形を道で描き、本文の文字は
手元のフォントに任せる。動きは SVG の中の CSS と SMIL だけで付ける。
"""
import math
import sys
from pathlib import Path

FONT = "Inter, ui-sans-serif, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
AMBER, ORANGE, ROSE, VIOLET, CYAN = "#FBBF24", "#F97316", "#F43F5E", "#8B5CF6", "#22D3EE"
INK = "#05070F"

# ---------------------------------------------------------------- wordmark
# 字は x-height 64、線の太さ 15 の一筆の幾何学の字で描く。基準線は y=0。
STROKE = 15
GAP = 26


def _letters():
    """formica の各字の道と、i の点の位置。"""
    out, x = [], 0.0

    def put(d, adv):
        nonlocal x
        out.append(d(x))
        x += adv + GAP

    put(lambda x: f"M{x+12},0 V-72 A22,22 0 0 1 {x+34},-94 H{x+46} M{x},-64 H{x+36}", 46)
    put(lambda x: f"M{x},-32 A32,32 0 1 1 {x+64},-32 A32,32 0 1 1 {x},-32", 64)
    put(lambda x: f"M{x},0 V-64 M{x},-32 C{x},-54 {x+14},-64 {x+38},-64", 38)
    put(lambda x: f"M{x},0 V-64 M{x},-38 A21,21 0 0 1 {x+42},-38 V0 M{x+42},-38 A21,21 0 0 1 {x+84},-38 V0", 84)
    dot = (x, -96)
    put(lambda x: f"M{x},0 V-64", 0)
    c = 32 * math.cos(math.radians(42)), 32 * math.sin(math.radians(42))
    put(lambda x: f"M{x+32+c[0]:.1f},{-32-c[1]:.1f} A32,32 0 1 0 {x+32+c[0]:.1f},{-32+c[1]:.1f}", 32 + c[0])
    put(lambda x: f"M{x},-32 A32,32 0 1 1 {x+64},-32 A32,32 0 1 1 {x},-32 M{x+64},-64 V0", 64)
    return out, dot, x - GAP


LETTERS, IDOT, WORD_W = _letters()
WORD_TOP, WORD_BOTTOM = -96 - 11, STROKE / 2


def wordmark(gid, draw=False, delay=0.0, dot_glow=True):
    """formica の字。gid は線に塗る gradient の id。draw なら一字ずつ描いていく。"""
    paths = []
    for i, d in enumerate(LETTERS):
        anim = f' class="draw" style="animation-delay:{delay + i * 0.14:.2f}s"' if draw else ""
        paths.append(f'<path d="{d}" pathLength="1"{anim}/>')
    glow = (f'<circle cx="{IDOT[0]}" cy="{IDOT[1]}" r="20" fill="url(#{gid}-dot)" class="pulse"/>' if dot_glow else "")
    pop = f' class="pop" style="animation-delay:{delay + 1.2:.2f}s"' if draw else ""
    return (f'<g fill="none" stroke="url(#{gid})" stroke-width="{STROKE}" stroke-linecap="round" stroke-linejoin="round">'
            + "".join(paths) + "</g>"
            + f'<g{pop}>{glow}<circle cx="{IDOT[0]}" cy="{IDOT[1]}" r="10" fill="{AMBER}"/>'
            + f'<circle cx="{IDOT[0]-3}" cy="{IDOT[1]-3}" r="3.2" fill="#FFF7D6"/></g>')


def word_defs(gid, shimmer=True):
    # 字の全体で一つの gradient にする。字ごとの箱で塗ると、幅の無い i の縦線が塗られずに消える。
    move = (f'<animateTransform attributeName="gradientTransform" type="translate" values="{-WORD_W:.0f} 0; {WORD_W:.0f} 0; {-WORD_W:.0f} 0" '
            'dur="9s" repeatCount="indefinite"/>') if shimmer else ""
    return (f'<linearGradient id="{gid}" x1="0" y1="0" x2="{WORD_W:.0f}" y2="0" gradientUnits="userSpaceOnUse" spreadMethod="reflect">'
            f'<stop offset="0" stop-color="{AMBER}"/><stop offset="0.35" stop-color="{ORANGE}"/>'
            f'<stop offset="0.65" stop-color="{ROSE}"/><stop offset="1" stop-color="{VIOLET}"/>{move}</linearGradient>'
            f'<radialGradient id="{gid}-dot"><stop offset="0" stop-color="{AMBER}" stop-opacity="0.9"/>'
            f'<stop offset="1" stop-color="{AMBER}" stop-opacity="0"/></radialGradient>')


# ---------------------------------------------------------------- the ant
def ant_defs(aid):
    return (f'<linearGradient id="{aid}-body" x1="0" y1="0" x2="1" y2="1">'
            f'<stop offset="0" stop-color="{AMBER}"/><stop offset="0.5" stop-color="{ORANGE}"/><stop offset="1" stop-color="{ROSE}"/>'
            f'</linearGradient>'
            f'<radialGradient id="{aid}-shine" cx="0.35" cy="0.3" r="0.7"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.75"/>'
            f'<stop offset="0.45" stop-color="#FFFFFF" stop-opacity="0.08"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>'
            f'<linearGradient id="{aid}-leg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{ORANGE}"/>'
            f'<stop offset="1" stop-color="{ROSE}"/></linearGradient>')


# 脚の付け根 (胸の下) と、膝と足先。足先は y=58 の地面に着く。
LEGS = [((30, 6), (56, 22), (74, 58)), ((16, 8), (14, 34), (22, 58)), ((2, 6), (-26, 26), (-48, 58))]
# 三脚歩行。手前の前脚、奥の中脚、手前の後脚が同じ組で動く。
NEAR_PHASE, FAR_PHASE = [0, 1, 0], [1, 0, 1]


def _leg(root, knee, foot, phase, stroke, width, walk):
    d = f"M{root[0]},{root[1]} Q{knee[0]},{knee[1]-6} {knee[0]},{knee[1]} T{foot[0]},{foot[1]}"
    cls = f' class="leg{"b" if phase else "a"}" style="transform-origin:{root[0]}px {root[1]}px"' if walk else ""
    return (f'<path d="{d}" fill="none" stroke="{stroke}" stroke-width="{width}" stroke-linecap="round" '
            f'stroke-linejoin="round"{cls}/>')


def ant(aid, walk=True, cargo=False):
    """横から見た、右を向いて歩く蟻。原点は胸のあたりで、長さはおよそ 250。"""
    far = "".join(_leg(r, k, f, p, "#9A3412", 5.5, walk) for (r, k, f), p in zip(LEGS, FAR_PHASE))
    near = "".join(_leg(r, k, f, p, f"url(#{aid}-leg)", 7, walk) for (r, k, f), p in zip(LEGS, NEAR_PHASE))
    antenna = (f'<g class="{"antenna" if walk else ""}" style="transform-origin:78px -34px">'
               f'<path d="M78,-34 Q86,-66 98,-80 Q116,-84 132,-70" fill="none" stroke="{ORANGE}" stroke-width="5" stroke-linecap="round"/>'
               f'<circle cx="132" cy="-70" r="5" fill="{AMBER}"/></g>'
               f'<g class="{"antenna2" if walk else ""}" style="transform-origin:72px -36px">'
               f'<path d="M72,-36 Q74,-70 84,-88 Q100,-96 114,-88" fill="none" stroke="#C2410C" stroke-width="4" stroke-linecap="round" opacity="0.85"/>'
               f'<circle cx="114" cy="-88" r="4" fill="{ORANGE}"/></g>')
    body = (
        # 腹
        f'<ellipse cx="-62" cy="-6" rx="50" ry="34" transform="rotate(-12 -62 -6)" fill="url(#{aid}-body)"/>'
        f'<path d="M-96,-18 Q-62,-34 -28,-22" fill="none" stroke="#FFFFFF" stroke-opacity="0.22" stroke-width="3" stroke-linecap="round"/>'
        f'<path d="M-102,0 Q-64,-14 -24,-4" fill="none" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="3" stroke-linecap="round"/>'
        f'<ellipse cx="-62" cy="-6" rx="50" ry="34" transform="rotate(-12 -62 -6)" fill="url(#{aid}-shine)"/>'
        # 腹柄
        f'<ellipse cx="-8" cy="-4" rx="10" ry="9" fill="url(#{aid}-body)"/>'
        # 胸
        f'<ellipse cx="22" cy="-10" rx="30" ry="16" transform="rotate(-14 22 -10)" fill="url(#{aid}-body)"/>'
        f'<ellipse cx="22" cy="-10" rx="30" ry="16" transform="rotate(-14 22 -10)" fill="url(#{aid}-shine)"/>'
        # 頭
        f'<ellipse cx="74" cy="-22" rx="25" ry="22" fill="url(#{aid}-body)"/>'
        f'<ellipse cx="74" cy="-22" rx="25" ry="22" fill="url(#{aid}-shine)"/>'
        # 大顎
        f'<path d="M94,-8 Q108,-4 104,8 Q98,2 90,0" fill="#C2410C"/>'
        # 目
        f'<circle cx="84" cy="-27" r="7.5" fill="{INK}"/>'
        f'<circle cx="86.5" cy="-29.5" r="2.6" fill="#FFFFFF"/>'
        f'<circle cx="81.5" cy="-24" r="1.2" fill="#FFFFFF" opacity="0.7"/>'
    )
    load = ""
    if cargo:
        # 背に載せた、組み上げたばかりのコードの塊。
        load = (f'<g class="{"cargo" if walk else ""}">'
                f'<rect x="-10" y="-82" width="62" height="40" rx="10" fill="#0B1020" stroke="url(#{aid}-body)" stroke-width="3"/>'
                f'<text x="21" y="-55" font-family="{MONO}" font-size="19" font-weight="700" fill="{AMBER}" text-anchor="middle">&lt;/&gt;</text>'
                f'</g>')
    return f'<g class="{"bob" if walk else ""}">{far}{antenna}{body}{near}{load}</g>'


ANT_CSS = """
.bob{animation:bob .42s ease-in-out infinite alternate}
.lega{animation:stepa .42s ease-in-out infinite alternate}
.legb{animation:stepb .42s ease-in-out infinite alternate}
.antenna{animation:feel 1.6s ease-in-out infinite alternate}
.antenna2{animation:feel 1.9s ease-in-out infinite alternate-reverse}
.cargo{animation:sway .84s ease-in-out infinite alternate}
@keyframes bob{from{transform:translateY(0)}to{transform:translateY(-3px)}}
@keyframes stepa{from{transform:rotate(-13deg)}to{transform:rotate(13deg)}}
@keyframes stepb{from{transform:rotate(13deg)}to{transform:rotate(-13deg)}}
@keyframes feel{from{transform:rotate(-6deg)}to{transform:rotate(8deg)}}
@keyframes sway{from{transform:rotate(-2deg) translateY(0)}to{transform:rotate(2deg) translateY(-2px)}}
"""

SPARKLE = "M0,-10 C1,-2 2,-1 10,0 C2,1 1,2 0,10 C-1,2 -2,1 -10,0 C-2,-1 -1,-2 0,-10 Z"


def sparkles(points, color="#FFFFFF"):
    out = []
    for i, (x, y, s) in enumerate(points):
        out.append(f'<g transform="translate({x} {y}) scale({s})"><path d="{SPARKLE}" fill="{color}" class="twinkle" '
                   f'style="animation-delay:{(i * 0.37) % 3:.2f}s;animation-duration:{2.4 + (i % 5) * 0.5:.1f}s"/></g>')
    return "".join(out)


SPARKLE_CSS = """
.twinkle{transform-box:fill-box;transform-origin:center;animation:twinkle 3s ease-in-out infinite;opacity:0}
@keyframes twinkle{0%,100%{opacity:0;transform:scale(.2) rotate(0)}50%{opacity:.95;transform:scale(1) rotate(45deg)}}
"""


def svg(w, h, body, css="", defs="", label="formica"):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" role="img" aria-label="{label}">'
            f'<title>{label}</title><defs>{defs}</defs><style>{css}</style>{body}</svg>\n')


def hexagon(cx, cy, r, rot=30):
    pts = [(cx + r * math.cos(math.radians(rot + 60 * i)), cy + r * math.sin(math.radians(rot + 60 * i))) for i in range(6)]
    return "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in pts) + " Z"


# ---------------------------------------------------------------- hero
def hero():
    w, h = 1280, 640
    scale = 1.28
    wx = (w - WORD_W * scale) / 2
    wy = 300
    css = ANT_CSS + SPARKLE_CSS + """
.blob{animation:drift 18s ease-in-out infinite alternate}
.blob2{animation:drift2 22s ease-in-out infinite alternate}
.blob3{animation:drift 26s ease-in-out infinite alternate-reverse}
@keyframes drift{from{transform:translate(0,0)}to{transform:translate(140px,60px)}}
@keyframes drift2{from{transform:translate(0,0)}to{transform:translate(-160px,40px)}}
.draw{stroke-dasharray:1;stroke-dashoffset:1;animation:draw 1.5s cubic-bezier(.65,0,.35,1) forwards}
@keyframes draw{to{stroke-dashoffset:0}}
.pop{transform-box:fill-box;transform-origin:center;opacity:0;animation:pop .7s cubic-bezier(.34,1.56,.64,1) forwards}
@keyframes pop{from{opacity:0;transform:scale(0)}to{opacity:1;transform:scale(1)}}
.pulse{transform-box:fill-box;transform-origin:center;animation:pulse 2.4s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1.25)}}
.rise{opacity:0;animation:rise 1s ease-out forwards}
@keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}
.walk{animation:walk 16s linear infinite}
@keyframes walk{from{transform:translateX(-260px)}to{transform:translateX(1560px)}}
.trail{stroke-dasharray:2 16;animation:trail 1.2s linear infinite}
@keyframes trail{to{stroke-dashoffset:-18}}
.grid{animation:gridfade 6s ease-in-out infinite alternate}
@keyframes gridfade{from{opacity:.35}to{opacity:.8}}
.scan{animation:scan 7s ease-in-out infinite}
@keyframes scan{0%{transform:translateX(-400px)}100%{transform:translateX(1680px)}}
"""
    defs = (word_defs("wm") + ant_defs("ant")
            + '<filter id="blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="70"/></filter>'
            + '<filter id="glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="10" result="b"/>'
              '<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
            + f'<pattern id="hex" width="56" height="97" patternUnits="userSpaceOnUse" patternTransform="scale(0.9)">'
              f'<path d="{hexagon(28, 16, 32, 30)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.045" stroke-width="1.2"/>'
              f'<path d="{hexagon(0, 64.5, 32, 30)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.045" stroke-width="1.2"/>'
              f'<path d="{hexagon(56, 64.5, 32, 30)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.045" stroke-width="1.2"/></pattern>'
            + '<linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#05070F" stop-opacity="0"/>'
              '<stop offset="1" stop-color="#05070F" stop-opacity="1"/></linearGradient>'
            + '<linearGradient id="beam" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0"/>'
              '<stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0.07"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>'
            + '<linearGradient id="tag" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#FFFFFF"/>'
              '<stop offset="1" stop-color="#C7D2FE"/></linearGradient>'
            + '<clipPath id="frame"><rect width="1280" height="640" rx="28"/></clipPath>')
    pills = ["Kubernetes-native agents", "Temporal + Pi Durable", "Amazon EKS · Bedrock", "Self-improving harness"]
    pw = [len(p) * 8.6 + 40 for p in pills]
    px = (w - sum(pw) - 14 * (len(pills) - 1)) / 2
    pill_svg = []
    for i, (p, pwi) in enumerate(zip(pills, pw)):
        pill_svg.append(
            f'<g class="rise" style="animation-delay:{2.1 + i * 0.12:.2f}s">'
            f'<rect x="{px:.1f}" y="474" width="{pwi:.1f}" height="36" rx="18" fill="#FFFFFF" fill-opacity="0.05" stroke="#FFFFFF" stroke-opacity="0.14"/>'
            f'<circle cx="{px + 18:.1f}" cy="492" r="4" fill="{[AMBER, ORANGE, ROSE, VIOLET][i]}"/>'
            f'<text x="{px + 30:.1f}" y="497" font-family="{FONT}" font-size="14.5" font-weight="600" fill="#E2E8F0">{p}</text></g>')
        px += pwi + 14
    stars = sparkles([(120, 90, 1.1), (210, 420, .6), (330, 150, .5), (480, 80, .8), (620, 560, .5), (760, 70, .6),
                      (905, 140, 1.0), (1040, 420, .7), (1170, 110, .8), (1200, 300, .5), (80, 300, .55), (560, 210, .45),
                      (980, 250, .5), (1110, 520, .6), (400, 520, .65), (700, 120, .4)])
    body = (
        '<g clip-path="url(#frame)">'
        f'<rect width="{w}" height="{h}" fill="{INK}"/>'
        f'<g filter="url(#blur)" opacity="0.85"><circle class="blob" cx="260" cy="140" r="260" fill="{VIOLET}" fill-opacity="0.55"/>'
        f'<circle class="blob2" cx="1060" cy="120" r="240" fill="{ROSE}" fill-opacity="0.40"/>'
        f'<circle class="blob3" cx="700" cy="640" r="300" fill="{ORANGE}" fill-opacity="0.32"/></g>'
        f'<rect class="grid" width="{w}" height="{h}" fill="url(#hex)"/>'
        f'<rect class="scan" x="0" y="0" width="400" height="{h}" fill="url(#beam)" transform="skewX(-18)"/>'
        f'<rect y="380" width="{w}" height="260" fill="url(#fade)" opacity="0.55"/>'
        f'{stars}'
        f'<g transform="translate({wx:.1f} {wy}) scale({scale})" filter="url(#glow)">{wordmark("wm", draw=True, delay=0.2)}</g>'
        f'<g class="rise" style="animation-delay:1.5s"><text x="{w/2}" y="388" font-family="{FONT}" font-size="34" font-weight="800" '
        f'letter-spacing="-0.5" fill="url(#tag)" text-anchor="middle">The software factory that improves itself.</text></g>'
        f'<g class="rise" style="animation-delay:1.8s"><text x="{w/2}" y="430" font-family="{FONT}" font-size="18" font-weight="500" '
        f'fill="#94A3B8" text-anchor="middle">Agents triage, plan, build, verify and ship on GitHub and Slack. Humans write only the vision and the rules.</text></g>'
        + "".join(pill_svg)
        + f'<path d="M-20,602 H1300" stroke="{AMBER}" stroke-opacity="0.55" stroke-width="3" stroke-linecap="round" class="trail"/>'
        f'<g class="walk"><g transform="translate(0 545) scale(0.42)">{ant("ant", walk=True, cargo=True)}</g></g>'
        f'<g class="walk" style="animation-delay:-5.5s"><g transform="translate(0 557) scale(0.3)" opacity="0.75">{ant("ant", walk=True)}</g></g>'
        f'<g class="walk" style="animation-delay:-10.5s"><g transform="translate(0 552) scale(0.36)" opacity="0.9">{ant("ant", walk=True, cargo=True)}</g></g>'
        f'<rect x="1" y="1" width="{w-2}" height="{h-2}" rx="27" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="2"/>'
        '</g>')
    return svg(w, h, body, css, defs, "formica — the software factory that improves itself")


# ---------------------------------------------------------------- logo and mark
def mark(size=256, animate=True):
    css = ANT_CSS + SPARKLE_CSS + """
.ring{transform-origin:128px 128px;animation:spin 24s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
"""
    if not animate:
        css = ""
    defs = (ant_defs("mk") + f'<linearGradient id="mk-edge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{AMBER}"/>'
            f'<stop offset="0.5" stop-color="{ROSE}"/><stop offset="1" stop-color="{VIOLET}"/></linearGradient>'
            f'<radialGradient id="mk-bg" cx="0.5" cy="0.35" r="0.75"><stop offset="0" stop-color="#1E1B4B"/><stop offset="1" stop-color="{INK}"/></radialGradient>')
    body = (f'<path d="{hexagon(128, 128, 118, 30)}" fill="url(#mk-bg)" stroke="url(#mk-edge)" stroke-width="8" stroke-linejoin="round"/>'
            f'<path class="ring" d="{hexagon(128, 128, 100, 30)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="2" stroke-dasharray="6 10"/>'
            + (sparkles([(62, 70, .55), (196, 64, .45), (204, 186, .5)]) if animate else "")
            + f'<path d="M48,190 H208" stroke="{AMBER}" stroke-opacity="0.35" stroke-width="3" stroke-linecap="round" stroke-dasharray="2 12"/>'
            f'<g transform="translate(126 156) scale(0.56)">{ant("mk", walk=animate)}</g>')
    return svg(size, size, f'<g transform="scale({size/256})">{body}</g>', css, defs, "formica")


def logo():
    """mark と字を並べた横長のロゴ。背景は透かす。"""
    h, scale = 200, 0.95
    w = int(200 + 30 + WORD_W * scale + 30)
    css = ANT_CSS + SPARKLE_CSS + """
.pulse{transform-box:fill-box;transform-origin:center;animation:pulse 2.4s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1.25)}}
"""
    defs = word_defs("lg") + ant_defs("lga") + (
        f'<linearGradient id="lg-edge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{AMBER}"/>'
        f'<stop offset="0.5" stop-color="{ROSE}"/><stop offset="1" stop-color="{VIOLET}"/></linearGradient>'
        f'<radialGradient id="lg-bg" cx="0.5" cy="0.35" r="0.75"><stop offset="0" stop-color="#1E1B4B"/><stop offset="1" stop-color="{INK}"/></radialGradient>')
    m = (f'<g transform="translate(10 10) scale(0.703)">'
         f'<path d="{hexagon(128, 128, 118, 30)}" fill="url(#lg-bg)" stroke="url(#lg-edge)" stroke-width="8" stroke-linejoin="round"/>'
         f'<path d="M48,190 H208" stroke="{AMBER}" stroke-opacity="0.35" stroke-width="3" stroke-linecap="round" stroke-dasharray="2 12"/>'
         f'<g transform="translate(126 156) scale(0.56)">{ant("lga")}</g></g>')
    word = f'<g transform="translate(230 {100 + (-WORD_TOP - WORD_BOTTOM) * scale / 2 - 4:.1f}) scale({scale})">{wordmark("lg")}</g>'
    return svg(w, h, m + word, css, defs, "formica")


# ---------------------------------------------------------------- icons
# 24 の升に描く線の絵。外のフォントの記号に頼らない。
ICONS = {
    "signals": "M12,13 m-2,0 a2,2 0 1 0 4,0 a2,2 0 1 0 -4,0 M7.5,8.5 a6.4,6.4 0 0 0 0,9 M16.5,8.5 a6.4,6.4 0 0 1 0,9 M4.6,5.6 a10.5,10.5 0 0 0 0,14.8 M19.4,5.6 a10.5,10.5 0 0 1 0,14.8",
    "triage": "M3,5 H21 L14,13 V19 L10,21 V13 Z",
    "pm": "M8,4 H16 V7 H8 Z M6,5.5 H5 V21 H19 V5.5 H18 M8.5,12 L10.5,14 L15.5,9.5 M8.5,17.5 H15.5",
    "planner": "M9,6 H20 M9,12 H20 M9,18 H20 M4.5,6 h0.01 M4.5,12 h0.01 M4.5,18 h0.01",
    "qa": "M12,3 L19.5,6 V11.5 C19.5,16 16.5,19.6 12,21 C7.5,19.6 4.5,16 4.5,11.5 V6 Z M8.8,12 L11,14.2 L15.4,9.8",
    "builder": "M14.7,6.3 a4,4 0 0 0 -5.4,5.4 L3.5,17.5 a2.1,2.1 0 0 0 3,3 L12.3,14.7 a4,4 0 0 0 5.4,-5.4 L15.2,11.8 L12.2,8.8 Z",
    "judge": "M12,3 V21 M7,21 H17 M4,7 H20 M4,7 L1.5,13 a2.5,2.5 0 0 0 5,0 Z M20,7 L17.5,13 a2.5,2.5 0 0 0 5,0 Z",
    "merged": "M6,3 v12 M6,21 m-2.5,0 a2.5,2.5 0 1 0 5,0 a2.5,2.5 0 1 0 -5,0 M18,9 m-2.5,0 a2.5,2.5 0 1 0 5,0 a2.5,2.5 0 1 0 -5,0 M18,11.5 C18,16 13,16 6,18.5",
}


def icon(name, x, y, color, size=26):
    k = size / 24
    return (f'<g transform="translate({x - size/2:.1f} {y - size/2:.1f}) scale({k:.3f})"><path d="{ICONS[name]}" fill="none" '
            f'stroke="{color}" stroke-width="{2/k*0.95:.2f}" stroke-linecap="round" stroke-linejoin="round"/></g>')


# ---------------------------------------------------------------- inner loop flow
def flow():
    w, h = 1280, 420
    nodes = [("signals", "GitHub · Slack", "Sentry · CloudWatch", "#64748B"), ("triage", "is it work?", "", "#0EA5E9"),
             ("PM", "spec + WIP", "", "#6366F1"), ("planner", "plan the steps", "", "#8B5CF6"),
             ("QA", "holdout scenarios", "", "#EAB308"), ("builder", "build until green", "", ORANGE),
             ("judge", "verify for real", "", ROSE), ("merged", "ruleset gate", "", "#10B981")]
    signals = ["issue / alert", "formica:triaged", "spec · ready", "plan", "scenarios", "PR + mark", "approve"]
    x0, x1, y = 90, 1190, 162
    step = (x1 - x0) / (len(nodes) - 1)
    xs = [x0 + i * step for i in range(len(nodes))]
    dur = 9.0
    css = """
.node{transform-box:fill-box;transform-origin:center}
.halo{transform-box:fill-box;transform-origin:center;animation:halo 9s ease-out infinite;opacity:0}
@keyframes halo{0%{opacity:0;transform:scale(.7)}3%{opacity:.9;transform:scale(1)}14%{opacity:0;transform:scale(1.7)}100%{opacity:0}}
.wire{stroke-dasharray:4 10;animation:wire 1s linear infinite}
@keyframes wire{to{stroke-dashoffset:-14}}
.back{stroke-dasharray:6 8;animation:wire2 1.2s linear infinite}
@keyframes wire2{to{stroke-dashoffset:14}}
.fade{opacity:0;animation:fade .8s ease-out forwards}
@keyframes fade{to{opacity:1}}
"""
    defs = ('<filter id="fl-glow" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="6" result="b"/>'
            '<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
            f'<linearGradient id="fl-wire" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#64748B"/>'
            f'<stop offset="0.5" stop-color="{VIOLET}"/><stop offset="1" stop-color="#10B981"/></linearGradient>'
            '<radialGradient id="fl-bg" cx="0.5" cy="0" r="1"><stop offset="0" stop-color="#151A33"/><stop offset="1" stop-color="#05070F"/></radialGradient>')
    path = f"M{x0},{y} H{x1}"
    parts = [f'<rect width="{w}" height="{h}" rx="24" fill="url(#fl-bg)"/>',
             f'<rect x="1" y="1" width="{w-2}" height="{h-2}" rx="23" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="2"/>',
             f'<text x="40" y="52" font-family="{FONT}" font-size="22" font-weight="800" fill="#F8FAFC">Inner Loop</text>',
             f'<text x="168" y="52" font-family="{FONT}" font-size="15" font-weight="500" fill="#94A3B8">every hand-off is a label, a review or a status on GitHub — no hidden channel between agents</text>',
             f'<path d="{path}" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="10" stroke-linecap="round"/>',
             f'<path d="{path}" stroke="url(#fl-wire)" stroke-width="3" stroke-linecap="round" class="wire"/>']
    # 講評で builder に戻る道。
    bx, jx = xs[5], xs[6]
    back = f"M{jx},{y+112} C{jx},{y+150} {bx},{y+150} {bx},{y+112}"
    parts.append(f'<path d="{back}" fill="none" stroke="{ROSE}" stroke-opacity="0.8" stroke-width="2.5" class="back"/>')
    parts.append(f'<path d="M{bx-6},{y+120} L{bx},{y+111} L{bx+6},{y+120}" fill="none" stroke="{ROSE}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>')
    parts.append(f'<text x="{(bx+jx)/2}" y="{y+164}" font-family="{FONT}" font-size="13" font-weight="600" fill="{ROSE}" text-anchor="middle">changes requested → the critique goes back</text>')
    for i, (name, sub, sub2, color) in enumerate(nodes):
        x = xs[i]
        begin = i / (len(nodes) - 1) * dur * 0.78
        parts.append(f'<circle cx="{x}" cy="{y}" r="44" fill="{color}" class="halo" style="animation-delay:{begin:.2f}s"/>')
        parts.append(f'<circle cx="{x}" cy="{y}" r="32" fill="#0B1020" stroke="{color}" stroke-width="3"/>')
        parts.append(f'<circle cx="{x}" cy="{y}" r="24" fill="{color}" fill-opacity="0.16"/>')
        parts.append(icon(["signals", "triage", "pm", "planner", "qa", "builder", "judge", "merged"][i], x, y, color))
        parts.append(f'<text x="{x}" y="{y+68}" font-family="{FONT}" font-size="16" font-weight="800" fill="#F8FAFC" text-anchor="middle">{name}</text>')
        parts.append(f'<text x="{x}" y="{y+88}" font-family="{FONT}" font-size="12.5" font-weight="500" fill="#94A3B8" text-anchor="middle">{sub}</text>')
        if sub2:
            parts.append(f'<text x="{x}" y="{y+104}" font-family="{FONT}" font-size="12.5" font-weight="500" fill="#94A3B8" text-anchor="middle">{sub2}</text>')
    for i, sig in enumerate(signals):
        mx = (xs[i] + xs[i + 1]) / 2
        tw = len(sig) * 7.2 + 18
        parts.append(f'<rect x="{mx - tw/2:.1f}" y="{y-66}" width="{tw:.1f}" height="24" rx="12" fill="#FFFFFF" fill-opacity="0.06" stroke="#FFFFFF" stroke-opacity="0.12"/>')
        parts.append(f'<text x="{mx}" y="{y-49}" font-family="{MONO}" font-size="12" fill="#CBD5E1" text-anchor="middle">{sig}</text>')
    # 流れていく仕事の粒。
    for k in range(3):
        b = -k * dur / 3
        parts.append(f'<circle r="7" fill="{AMBER}" filter="url(#fl-glow)"><animateMotion dur="{dur}s" begin="{b:.2f}s" repeatCount="indefinite" path="{path}" '
                     f'keyPoints="0;1;1" keyTimes="0;0.78;1" calcMode="linear"/>'
                     f'<animate attributeName="opacity" values="0;1;1;0;0" keyTimes="0;0.03;0.76;0.8;1" dur="{dur}s" begin="{b:.2f}s" repeatCount="indefinite"/></circle>')
    parts.append(f'<circle r="5" fill="{ROSE}" filter="url(#fl-glow)"><animateMotion dur="2.6s" repeatCount="indefinite" path="{back}"/></circle>')
    parts.append(f'<text x="{w/2}" y="{h-24}" font-family="{FONT}" font-size="13.5" font-weight="500" fill="#64748B" text-anchor="middle">'
                 f'judge re-runs the rig and the hidden holdout in a fresh sandbox — builder never sees the scenarios it is scored on</text>')
    return svg(w, h, "".join(parts), css, defs, "formica Inner Loop")


# ---------------------------------------------------------------- three loops
def loops():
    w, h = 1280, 580
    cx, cy = 640, 290
    orbits = [(160, 78, "Inner Loop", "ships the product", "triage → PM → planner → QA → builder → judge", ORANGE, 8),
              (262, 130, "Outer Loop", "tunes prompts, skills and tool config", "a new version must win the benchmark first", VIOLET, 14),
              (364, 182, "Harness Improvement Loop", "rewrites formica's own code, weekly", "scored by replaying a real week, gated by Rego", CYAN, 22)]
    css = """
.flowa{animation:dash 3s linear infinite}
.flowb{animation:dash 4.5s linear infinite reverse}
@keyframes dash{to{stroke-dashoffset:-48}}
.core{transform-origin:640px 290px;animation:core 3.6s ease-in-out infinite}
@keyframes core{0%,100%{transform:scale(1)}50%{transform:scale(1.045)}}
.halo{transform-origin:640px 290px;animation:halo 3.6s ease-out infinite}
@keyframes halo{0%{opacity:.55;transform:scale(1)}100%{opacity:0;transform:scale(1.9)}}
"""
    defs = ('<filter id="lp-glow" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="5" result="b"/>'
            '<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
            '<radialGradient id="lp-bg" cx="0.5" cy="0.5" r="0.7"><stop offset="0" stop-color="#17163A"/><stop offset="1" stop-color="#05070F"/></radialGradient>'
            '<radialGradient id="lp-core" cx="0.5" cy="0.4" r="0.6"><stop offset="0" stop-color="#2A2560"/><stop offset="1" stop-color="#0B1020"/></radialGradient>'
            f'<linearGradient id="lp-edge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{AMBER}"/><stop offset="0.5" stop-color="{ROSE}"/>'
            f'<stop offset="1" stop-color="{VIOLET}"/></linearGradient>')
    parts = [f'<rect width="{w}" height="{h}" rx="24" fill="url(#lp-bg)"/>',
             f'<rect x="1" y="1" width="{w-2}" height="{h-2}" rx="23" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="2"/>']
    for i, (rx, ry, name, what, how, color, dur) in enumerate(orbits):
        d = f"M{cx-rx},{cy} A{rx},{ry} 0 1 1 {cx+rx},{cy} A{rx},{ry} 0 1 1 {cx-rx},{cy}"
        parts.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-opacity="0.10" stroke-width="14"/>')
        parts.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-opacity="0.6" stroke-width="2" stroke-dasharray="4 12" class="{"flowa" if i % 2 == 0 else "flowb"}"/>')
        for k in range(3):
            parts.append(f'<circle r="{6.5 - i}" fill="{color}" filter="url(#lp-glow)"><animateMotion dur="{dur}s" begin="{-k * dur / 3:.1f}s" '
                         f'repeatCount="indefinite" path="{d}"/></circle>')
    parts.append(f'<circle cx="{cx}" cy="{cy}" r="74" fill="none" stroke="url(#lp-edge)" stroke-width="2" class="halo"/>')
    parts.append(f'<g class="core"><circle cx="{cx}" cy="{cy}" r="74" fill="url(#lp-core)" stroke="url(#lp-edge)" stroke-width="3"/>'
                 f'<text x="{cx}" y="{cy-16}" font-family="{FONT}" font-size="17" font-weight="800" fill="#F8FAFC" text-anchor="middle">Fixed layer</text>'
                 f'<text x="{cx}" y="{cy+5}" font-family="{FONT}" font-size="12" font-weight="700" fill="{AMBER}" text-anchor="middle">written by humans only</text>'
                 f'<text x="{cx}" y="{cy+25}" font-family="{FONT}" font-size="11.5" fill="#A5B4FC" text-anchor="middle">vision · tenets · KPIs</text>'
                 f'<text x="{cx}" y="{cy+41}" font-family="{FONT}" font-size="11.5" fill="#A5B4FC" text-anchor="middle">trust policy · rig · holdout</text></g>')
    cards = [(40, 52, orbits[0][2:6]), (40, 424, orbits[1][2:6]), (940, 52, orbits[2][2:6]),
             (940, 424, ("Humans", "review PRs, file issues, edit the fixed layer", "never prompt an agent directly", AMBER))]
    for x, yy, (name, what, how, color) in cards:
        parts.append(f'<rect x="{x}" y="{yy}" width="300" height="104" rx="16" fill="#0B1020" fill-opacity="0.88" stroke="{color}" stroke-opacity="0.6"/>')
        parts.append(f'<circle cx="{x+22}" cy="{yy+28}" r="6" fill="{color}"/>')
        parts.append(f'<text x="{x+38}" y="{yy+33}" font-family="{FONT}" font-size="16" font-weight="800" fill="#F8FAFC">{name}</text>')
        parts.append(f'<text x="{x+20}" y="{yy+60}" font-family="{FONT}" font-size="13.5" font-weight="600" fill="#E2E8F0">{what}</text>')
        parts.append(f'<text x="{x+20}" y="{yy+82}" font-family="{FONT}" font-size="12" fill="#94A3B8">{how}</text>')
    return svg(w, h, "".join(parts), css, defs, "formica's three loops around the fixed layer")


# ---------------------------------------------------------------- divider with marching ants
def divider():
    w, h = 1280, 56
    css = ANT_CSS + """
.march{animation:march 22s linear infinite}
@keyframes march{from{transform:translateX(-120px)}to{transform:translateX(1400px)}}
.trail{stroke-dasharray:2 14;animation:trail 1.2s linear infinite}
@keyframes trail{to{stroke-dashoffset:-16}}
"""
    defs = ant_defs("dv") + (f'<linearGradient id="dv-line" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="{AMBER}" stop-opacity="0"/>'
                             f'<stop offset="0.5" stop-color="{ORANGE}" stop-opacity="0.8"/><stop offset="1" stop-color="{VIOLET}" stop-opacity="0"/></linearGradient>')
    parts = [f'<path d="M0,46 H{w}" stroke="url(#dv-line)" stroke-width="2.5" stroke-linecap="round" class="trail"/>']
    for k in range(5):
        cargo = k % 2 == 0
        parts.append(f'<g class="march" style="animation-delay:{-k * 4.4:.1f}s"><g transform="translate(0 30) scale(0.17)">{ant("dv", cargo=cargo)}</g></g>')
    return svg(w, h, "".join(parts), css, defs, "")


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    files = {"hero.svg": hero(), "logo.svg": logo(), "mark.svg": mark(), "flow.svg": flow(), "loops.svg": loops(), "divider.svg": divider()}
    for name, text in files.items():
        (out / name).write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
