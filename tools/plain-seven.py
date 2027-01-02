"""Makes the website's font: Tenor Sans with a plain 7, without the line across it.

Needs: pip install fonttools brotli
The original is in the npm package @fontsource/tenor-sans, version 5.
Use:   python3 tools/plain-seven.py tenor-sans-latin.woff2 theme/assets/boonkaar-sans-latin.woff2
"""
import sys
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables import ttProgram
from fontTools.ttLib.tables._g_l_y_f import GlyphCoordinates

source, target = sys.argv[1:]
font = TTFont(source)
seven = font["glyf"]["seven"]
if seven.numberOfContours != 1 or len(seven.coordinates) != 14:
    sys.exit("This is not the 7 that this script knows")
keep = [0, 1, 2, 3, 8, 9]  # the other points draw the line across
seven.coordinates = GlyphCoordinates([seven.coordinates[i] for i in keep])
seven.flags = seven.flags[: len(keep)]
seven.endPtsOfContours = [len(keep) - 1]
seven.program = ttProgram.Program()
seven.program.fromBytecode(b"")
seven.recalcBounds(font["glyf"])

# The licence asks a changed font to carry its own name.
for name in font["name"].names:
    if name.nameID in (1, 3, 4, 16):
        name.string = "Boonkaar Sans"
    elif name.nameID == 6:
        name.string = "BoonkaarSans"
font.flavor = "woff2"
font.save(target)
