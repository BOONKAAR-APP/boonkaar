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

def kurti(length, waist, hem, seam=False):
    """A kurti seen from the front: sleeves, neck, and a body that widens to the hem."""
    def inside(x, y):
        dx, y = abs(x - 12), y - (30 - length) // 2
        if not 0 <= y < length: return False
        if dx <= 2.6 - y * .9: return False                                   # neck
        if y < 10 and dx <= 5.2 + y * .75 and dx > 4.5 + (y - 4) * .75: return dx <= 11 and y < 9 or dx <= 5
        side = 5 if y < 10 else waist + (hem - waist) * (y - 10) / max(1, length - 11)
        return dx <= side and not (y == length - 3 or seam and y == 11)                # the border line, and the seam of a gher, stay pale
    return grid(25, 30, inside)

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
tile("long-kurti.svg", kurti(30, 4.6, 6.6), PALE, MAROON, 15)
tile("short-kurti.svg", kurti(18, 4.8, 5.6), PALE, MAROON, 16)
tile("gher-kurti.svg", kurti(28, 4.2, 12, True), PALE, MAROON, 17)
