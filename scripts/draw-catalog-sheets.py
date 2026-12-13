"""Draw a Stayblz catalog sheet beside the source page. Full text, no clipping."""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

REGULAR = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 15)
BOLD = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 15)
TITLE = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 26)
LOGO = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 22)
SMALL = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 13)


def face(span, role):
    if role == "logo":
        return LOGO
    if role == "title":
        return TITLE
    if role in ("label", "asof", "note"):
        return SMALL
    return BOLD if span.get("bold") else REGULAR


def layout(blocks, width):
    probe = ImageDraw.Draw(Image.new("RGB", (10, 10)))
    lines = []
    for block in blocks:
        role = block["role"]
        words = []
        for span in block.get("spans") or []:
            chunks = span.get("text") or ""
            pieces = chunks.split("\n")
            for index, piece in enumerate(pieces):
                for word in piece.split(" "):
                    words.append((word + " ", face(span, role)))
                if index < len(pieces) - 1:
                    words.append(("\n", None))
        line = []
        used = 0
        for word, font in words:
            if word == "\n":
                lines.append((role, line))
                line = []
                used = 0
                continue
            wide = probe.textlength(word, font=font) if font else 0
            if line and used + wide > width:
                lines.append((role, line))
                line = []
                used = 0
            line.append((word, font))
            used += wide
        if line:
            lines.append((role, line))
        lines.append((role, []))
    return lines


def render_sheet(blocks, emphasis_known):
    width = 820
    lines = layout(blocks, width - 48)
    height = 36 + len(lines) * 22 + 40
    image = Image.new("RGB", (width, max(height, 400)), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, width - 1, 8), fill=(20, 40, 30))
    y = 24
    for role, line in lines:
        if not line:
            y += 8
            continue
        x = 28
        for word, font in line:
            fill = (20, 40, 30) if role == "logo" else (0, 0, 0)
            draw.text((x, y), word, font=font, fill=fill)
            x += draw.textlength(word, font=font)
        y += 26 if role == "title" else 20
    if not emphasis_known:
        draw.rectangle((20, image.height - 36, width - 20, image.height - 8), outline=(140, 40, 40))
    return image


def main():
    sheets = json.loads(Path(sys.argv[1]).read_text())
    out = Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    for sheet in sheets:
        dest = out / f"catalog-review-{sheet['id']}.png"
        if sheet.get("blocked"):
            Image.new("RGB", (400, 80), "white").save(dest)
            continue
        source = Image.open(sheet["src"]).convert("RGB")
        page = render_sheet(sheet["blocks"], sheet["emphasisKnown"])
        height = max(source.height, page.height)
        canvas = Image.new("RGB", (source.width + page.width + 16, height), (230, 230, 230))
        canvas.paste(source, (0, 0))
        canvas.paste(page, (source.width + 16, 0))
        canvas.save(dest, "PNG")
        print(f"wrote {dest.name} {sheet.get('subject')} emphasis={sheet['emphasisKnown']}")


if __name__ == "__main__":
    main()
