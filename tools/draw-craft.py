"""Draws the theme's craft pictures: one fish pattern followed through five steps, the patterns and the border.

Run: python3 tools/draw-craft.py   (writes SVG files to theme/assets)
Each row of a pattern is a bundle of threads whose colour starts and ends a little early or late,
which is the soft edge real tie-and-dye yarn gives.
"""
import math, random
from pathlib import Path

OUT = Path(__file__).parent.parent / "theme/assets"
CREAM, MAROON, DARK, SAND, ROPE = "#fbf4ea", "#8a1c2b", "#4a0f1a", "#ead9c3", "#b98a4e"

def grid(w, h, inside): return [[bool(inside(x, y)) for x in range(w)] for y in range(h)]

def fish(x, y):
    dx, dy = (x - 11) / 10.5, (y - 8) / 5.6
    body = dx * dx + dy * dy <= 1
    tail = 20 <= x <= 28 and abs(y - 8) <= (x - 19) * .72 and not (x > 25 and abs(y - 8) < (x - 25) * 1.1)
    fin = 10 <= x <= 15 and y == 2 or 11 <= x <= 14 and y == 14
    eye = 4 <= x <= 5 and 6 <= y <= 7
    gill = x == 8 and abs(y - 8) <= 3
    scale = x in (11, 14, 17) and (y + x) % 3 == 0 and abs(y - 8) <= 3
    return (body or tail or fin) and not (eye or gill or scale)

def flower(x, y):
    dx, dy = x - 9, y - 9
    r, t = math.hypot(dx, dy), math.atan2(dy, dx)
    return r <= 9.4 * abs(math.cos(2 * t)) ** .55 and r > 2.2 or r <= .9 or (abs(dx) == abs(dy) and 5 <= abs(dx) <= 6)

def wheel(x, y):
    dx, dy = x - 9, y - 9
    r = math.hypot(dx, dy)
    return 7.2 <= r <= 9.4 or r <= 2.2 or (r < 7.5 and (dx == 0 or dy == 0 or abs(dx) == abs(dy)))

CONCH = """.......#.......
......###......
.....#####.....
....##...##....
...#########...
..###.....###..
.#############.
.###......####.
.##########.###
.#########..###
.########..###.
.########..###.
..######..###..
..######..##...
...####..###...
...####..##....
....##..##.....
....##.##......
.....###.......
.....##........""".splitlines()
checks = lambda x, y: (x // 4 + y // 4) % 2 == 0

FISH = grid(30, 17, fish)
FLOWER, WHEEL = grid(19, 19, flower), grid(19, 19, wheel)
SHELL = [[c == "#" for c in row] for row in CONCH]
CHECKS = grid(20, 20, checks)

def runs(row):
    x = 0
    while x < len(row):
        if row[x]:
            s = x
            while x < len(row) and row[x]: x += 1
            yield s, x
        else: x += 1

n = lambda v: f"{v:.1f}".rstrip("0").rstrip(".")

def threads(bits, x0, y0, cell, colour, per=3, soft=.32, gap=.8, seed=1):
    """The pattern as separate threads with uneven ends."""
    rnd, d, t = random.Random(seed), [], cell / per
    for j, row in enumerate(bits):
        for k in range(per):
            y = y0 + j * cell + k * t
            for a, b in runs(row):
                l = x0 + (a + rnd.uniform(-soft, soft)) * cell
                r = x0 + (b + rnd.uniform(-soft, soft)) * cell
                d.append(f"M{n(l)} {n(y)}H{n(r)}V{n(y + t * gap)}H{n(l)}z")
    return f'<path fill="{colour}" d="{"".join(d)}"/>'

def svg(name, w, h, body):
    (OUT / name).write_text(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}">{body}</svg>\n')

W, H, C = 480, 360, 13
X0, Y0 = (W - 30 * C) / 2, (H - 17 * C) / 2
ROWS = 21
TOP = (H - ROWS * C) / 2

def yarn(colour, wave=0, thick=.62, left=18, right=W - 18, seed=3):
    rnd, d = random.Random(seed), []
    for i in range(ROWS):
        y = TOP + (i + .5) * C
        a, b = (rnd.uniform(-wave, wave) for _ in range(2))
        d.append(f"M{left} {n(y)}C{n(W * .33)} {n(y + a)} {n(W * .66)} {n(y + b)} {right} {n(y)}")
    return f'<path fill="none" stroke="{colour}" stroke-width="{n(C * thick)}" d="{"".join(d)}"/>'

def ties(colour, shade):
    a, b = [], []
    for j, row in enumerate(FISH):
        y = Y0 + j * C
        for l, r in runs(row):
            x, w = X0 + l * C, (r - l) * C
            a.append(f"M{n(x)} {n(y + .8)}h{n(w)}v{n(C - 1.6)}h{n(-w)}z")
            b += [f"M{n(x + q)} {n(y + 1)}l-2.4 {n(C - 2)}" for q in range(4, int(w), 5)]
    return f'<path fill="{colour}" d="{"".join(a)}"/><path stroke="{shade}" stroke-width="1.3" d="{"".join(b)}"/>'

def bars(colour):
    return f'<path fill="{colour}" d="M8 {n(TOP - 8)}h12v{n(ROWS * C + 16)}H8zM{W - 20} {n(TOP - 8)}h12v{n(ROWS * C + 16)}h-12z"/>'

def steps():
    ground = lambda c: f'<rect width="{W}" height="{H}" fill="{c}"/>'
    lines = "".join(f"M{n(X0 % C + i * C)} 0V{H}" for i in range(W // C + 1)) + "".join(f"M0 {n(Y0 % C + i * C)}H{W}" for i in range(H // C + 1))
    cells = "".join(f"M{n(X0 + a * C + 1)} {n(Y0 + j * C + 1)}h{n((b - a) * C - 2)}v{C - 2}h{n(-(b - a) * C + 2)}z" for j, row in enumerate(FISH) for a, b in runs(row))
    pencil = f'<g transform="translate(392 238) rotate(38)"><path fill="{ROPE}" d="M0 -9h110v18H0z"/><path fill="#96692f" d="M0 3h110v6H0z"/><path fill="{SAND}" d="M0 -9L-24 0 0 9z"/><path fill="{DARK}" d="M-16 -3L-24 0l8 3z"/></g>'
    svg("craft-1-draw.svg", W, H, ground("#fffdf8") + f'<path stroke="#d9c7b4" fill="none" d="{lines}"/><path fill="{MAROON}" d="{cells}"/>' + pencil)
    svg("craft-2-tie.svg", W, H, ground(SAND) + yarn("#fffaf0") + bars("#7a5234") + ties(ROPE, "#7d5626"))
    svg("craft-3-dye.svg", W, H, ground(SAND) + yarn(MAROON) + bars("#7a5234") + ties(ROPE, "#7d5626"))
    svg("craft-4-open.svg", W, H, ground(SAND) + yarn(MAROON, 5) + bars("#7a5234") + threads(FISH, X0, Y0, C, "#fffaf0", 1, .42, .62).replace('<path ', f'<path transform="translate(0 {n(C * .19)})" '))
    warp = "".join(f"M{x} 0V{H}" for x in range(3, W, 6))
    svg("craft-5-weave.svg", W, H, ground(MAROON) + threads(FISH, X0, Y0, C, "#fffaf0", 3, .4, .94) + border(W, 0, 26) + border(W, H - 26, 26) + f'<path stroke="{DARK}" stroke-opacity=".2" d="{warp}"/>')

def border(w, y, h):
    s, d = h * .9, []
    for i in range(int(w // s) + 2):
        x = i * s
        for k in range(6):
            half = s * .36 * (1 - abs(k - 2.5) / 3)
            d.append(f"M{n(x - half)} {n(y + h * .16 + k * h * .115)}h{n(half * 2)}v{n(h * .1)}h{n(-half * 2)}z")
    return f'<rect y="{n(y)}" width="{w}" height="{n(h)}" fill="{DARK}"/><path fill="{SAND}" d="{"".join(d)}"/>'

def tile(name, bits, back, front, seed):
    w, h = 400, 500
    cell = 300 / len(bits[0])
    y = (h - len(bits) * cell) / 2
    warp = "".join(f"M{x} 0V{h}" for x in range(3, w, 6))
    svg(name, w, h, f'<rect width="{w}" height="{h}" fill="{back}"/>' + threads(bits, 50, y, cell, front, 5, .3, .9, seed)
        + border(w, 0, 30) + border(w, h - 30, 30) + f'<path stroke="#000" stroke-opacity=".13" d="{warp}"/>')

def band():
    w, h, d = 168, 56, []
    svg("band.svg", w, h, f'<rect width="{w}" height="{h}" fill="{MAROON}"/><path fill="{SAND}" d="M0 5h{w}v2H0zM0 49h{w}v2H0z"/>'
        + threads(grid(9, 9, lambda x, y: abs(x - 4) + abs(y - 4) <= 4 and abs(x - 4) + abs(y - 4) != 2), 24, 14, 3.1, CREAM, 2, .3, .9, 5)
        + threads(grid(9, 9, lambda x, y: x == 4 or y == 4 or abs(x - 4) == abs(y - 4)), 108, 14, 3.1, SAND, 2, .3, .9, 6))

steps(); band()
tile("kurti.svg", FLOWER, MAROON, CREAM, 11)
tile("saree.svg", SHELL, SAND, MAROON, 12)
tile("dupatta.svg", WHEEL, DARK, CREAM, 13)
tile("jacket.svg", CHECKS, "#fffdf8", DARK, 14)
tile("motif-fish.svg", FISH + [[False] * 30] * 5 + [r[::-1] for r in FISH], MAROON, CREAM, 15)
