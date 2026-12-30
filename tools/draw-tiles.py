"""Draws the theme's category pictures, used until a category has a photo.

Run: python3 tools/draw-tiles.py   (writes SVG files to theme/assets)
Each row of a pattern is a bundle of threads whose colour starts and ends a little early or late,
which is the soft edge real tie-and-dye yarn gives.
"""
import math, random
from pathlib import Path

OUT = Path(__file__).parent.parent / "theme/assets"
MAROON, PALE = "#8a1c2b", "#f4e9da"

def grid(w, h, inside): return [[bool(inside(x, y)) for x in range(w)] for y in range(h)]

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

def tile(name, bits, back, front, seed):
    w, h = 400, 500
    cell = 300 / len(bits[0])
    y = (h - len(bits) * cell) / 2
    svg(name, w, h, f'<rect width="{w}" height="{h}" fill="{back}"/>' + threads(bits, 50, y, cell, front, 5, .3, .9, seed))

tile("kurti.svg", FLOWER, PALE, MAROON, 11)
tile("saree.svg", SHELL, PALE, MAROON, 12)
tile("dupatta.svg", WHEEL, PALE, MAROON, 13)
tile("jacket.svg", CHECKS, PALE, MAROON, 14)
