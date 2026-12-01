#!/usr/bin/env python3
"""Build slide contact sheets and annotated, native-resolution crops (Python 3.9+, Pillow).

Positive, unique filename numbers are slide IDs, even in a partial export.
Unnumbered files follow numbered files alphabetically, with IDs after the last
number. With zero-based or duplicate numbers, IDs are 1-based sorted positions.
missing_pages reports gaps in the positive filename numbers starting at 1.
--pages filters sheets only. Crop coordinates refer to the stored image raster,
with the origin at the top left. Fractional edges round outwards.

manifest.json describes the current invocation. Other runs' images can coexist
in the output directory. Use separate output directories for concurrent runs.
"""

import argparse
from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, localcontext
import json
import os
from pathlib import Path
import re
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFont


RED = "#821d34"
LINE = "#cbd0d5"
PAPER = "#ffffff"
INK = "#222b34"
GAP = 12
BADGE = 42
HEADER = 58
CROP_TITLE = 38
BORDER = 2
LANCZOS = getattr(Image, "Resampling", Image).LANCZOS


def positive(text):
    number = int(text)
    if number < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number


def arguments():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--cols", type=positive, default=2)
    parser.add_argument("--rows", type=positive, default=2)
    parser.add_argument("--version", default="v1", help="sheet version label")
    parser.add_argument("--cell-width", type=positive, default=960)
    parser.add_argument("--crops", help="JSON array or path to a UTF-8 JSON file")
    parser.add_argument("--pages", help="comma-separated slide IDs for sheets")
    return parser.parse_args()


def inventory(directory):
    if not directory.is_dir():
        raise ValueError(f"input directory does not exist: {directory}")
    items = []
    for path in directory.iterdir():
        if path.suffix.lower() in {".png", ".jpg", ".jpeg"} and path.is_file():
            groups = re.findall(r"[0-9]+", path.stem)
            number = int(groups[-1]) if groups else None
            items.append((number, path))
    if not items:
        raise ValueError(f"no PNG or JPEG images in {directory}")
    items.sort(key=lambda item: (item[0] is None, item[0] or 0,
                                 item[1].name.casefold(), item[1].name))
    numbers = [n for n, _ in items if n is not None]
    present = set(numbers)
    last = max(numbers, default=0)
    if last - len(present - {0}) > 1_000_000:
        raise ValueError("filename numbers imply over one million missing pages")
    missing = [n for n in range(1, last + 1) if n not in present]
    use_ids = 0 not in present and len(present) == len(numbers)
    pages = {}
    for index, (number, path) in enumerate(items, 1):
        if use_ids and number is None:
            last += 1
            number = last
        pages[number if use_ids else index] = path
    return pages, missing


def select_pages(csv, pages):
    if csv is None:
        return list(pages)
    fields = [field.strip() for field in csv.split(",")]
    if not all(re.fullmatch(r"[0-9]+", field) and int(field) >= 1 for field in fields):
        raise ValueError("--pages requires comma-separated positive integers")
    wanted = {int(field) for field in fields}
    unknown = sorted(wanted.difference(pages))
    if unknown:
        raise ValueError(f"--pages references missing page {unknown[0]}")
    return [n for n in pages if n in wanted]


@dataclass
class Crop:
    page: int
    box: tuple
    label: str
    path: str


def crop_requests(value, pages):
    if value is None:
        return []
    if not value.lstrip().startswith("["):
        value = Path(value).read_text(encoding="utf-8-sig")
    records = json.loads(value, parse_float=Decimal)
    if not isinstance(records, list):
        raise ValueError("--crops must contain a JSON array")
    result = []
    used = set()
    for index, record in enumerate(records, 1):
        if not isinstance(record, dict):
            raise ValueError(f"crop {index} must be an object")
        page, box, label = (record.get(key) for key in ("page", "box", "label"))
        if type(page) is not int or page not in pages:
            raise ValueError(f"crop {index} references an invalid or missing page")
        if not isinstance(label, str) or not label.strip():
            raise ValueError(f"crop {index} requires a nonempty label")
        if (not isinstance(box, list) or len(box) != 4
                or not all(type(v) in (int, Decimal) and 0 <= v <= 1 for v in box)
                or box[0] >= box[2] or box[1] >= box[3]):
            raise ValueError(f"crop {index} requires 0 <= left < right <= 1 "
                             "and 0 <= top < bottom <= 1")
        safe = re.sub(r"[^\w.-]+", "_", label).strip("._-") or "crop"
        safe = safe.encode("utf-8")[:160].decode("utf-8", errors="ignore")
        relative = f"crops/p{page:02d}_{safe}.png"
        if relative.casefold() in used:
            raise ValueError(f"crop {index} has a duplicate output name: {relative}")
        used.add(relative.casefold())
        result.append(Crop(page, tuple(map(Decimal, box)), label, relative))
    return result


def font(size):
    windows = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    for name in ("msyh.ttc", "simhei.ttf", "arial.ttf"):
        for candidate in (str(windows / name), name):
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Older Pillow versions use a fixed-size bitmap font.
        return ImageFont.load_default()


def display_text(text, face):
    text = " ".join(text.splitlines())
    try:
        face.getbbox(text)
    except UnicodeEncodeError:
        text = text.encode("latin-1", "replace").decode("latin-1")
    return text


def caption(draw, bounds, text, face, color):
    x, y, width, height = bounds
    text = display_text(text, face)
    measured = draw.textbbox((0, 0), text, font=face)
    if measured[2] - measured[0] > width:
        if draw.textlength("...", font=face) > width:
            return
        low, high = 0, len(text)
        while low < high:
            mid = (low + high + 1) // 2
            if draw.textlength(text[:mid] + "...", font=face) <= width:
                low = mid
            else:
                high = mid - 1
        text = text[:low] + "..."
        measured = draw.textbbox((0, 0), text, font=face)
    top = y + (height - measured[3] + measured[1]) // 2 - measured[1]
    draw.text((x - measured[0], top), text, font=face, fill=color)


def sheet_image(path, ids, pages, args, fonts):
    sizes = {}
    for n in ids:
        with Image.open(pages[n]) as source:
            width = min(source.width, args.cell_width)
            sizes[n] = (width, max(1, round(source.height * width / source.width)))
    photo_height = max(h for _, h in sizes.values())
    tile_w, tile_h = args.cell_width + 2, BADGE + photo_height + 2
    width = GAP + args.cols * (tile_w + GAP)
    info = f"P{ids[0]:02d}-P{ids[-1]:02d}  |  {len(pages)} pages"
    version = display_text(args.version, fonts[0])
    width = max(width, 3 * GAP + fonts[0].getbbox(info)[2] +
                min(fonts[0].getbbox(version)[2], 240) + 4)
    height = HEADER + GAP + args.rows * (tile_h + GAP)
    with Image.new("RGB", (width, height), "#f3f4f5") as sheet:
        draw = ImageDraw.Draw(sheet)
        draw.rectangle((0, 0, width - 1, HEADER - 1), fill=RED)
        # Keep the page range visible even with a long version identifier.
        info_width = min(width - GAP, int(draw.textlength(info, font=fonts[0])) + 2)
        caption(draw, (width - info_width - GAP, 0, info_width, HEADER),
                info, fonts[0], PAPER)
        caption(draw, (GAP, 0, width - info_width - 3 * GAP, HEADER),
                args.version, fonts[0], PAPER)
        for index, n in enumerate(ids):
            row, col = divmod(index, args.cols)
            x = GAP + col * (tile_w + GAP)
            y = HEADER + GAP + row * (tile_h + GAP)
            draw.rectangle((x, y, x + tile_w - 1, y + tile_h - 1), fill=PAPER, outline=LINE)
            draw.rectangle((x + 1, y + 1, x + tile_w - 2, y + BADGE), fill="#e9ecef")
            caption(draw, (x + GAP, y + 1, tile_w - 2 * GAP, BADGE),
                    f"P{n:02d} | {pages[n].name}", fonts[1], INK)
            with Image.open(pages[n]) as source, source.convert("RGBA") as rgba:
                with rgba.resize(sizes[n], LANCZOS) as thumb:
                    pos = (x + 1 + (args.cell_width - thumb.width) // 2,
                           y + BADGE + 1 + (photo_height - thumb.height) // 2)
                    sheet.paste(thumb, pos, thumb.getchannel("A"))
        sheet.save(path)


def crop_image(root, request, source_path, face):
    with Image.open(source_path) as source:
        size = source.size
        with localcontext() as ctx:
            ctx.prec = max(len(v.as_tuple().digits) for v in request.box) + len(str(max(size)))
            box = [int((edge * size[i % 2]).to_integral_value(
                rounding=ROUND_FLOOR if i < 2 else ROUND_CEILING))
                for i, edge in enumerate(request.box)]
        with source.crop(tuple(box)) as region, region.convert("RGBA") as pixels:
            title = display_text(f"P{request.page:02d} | {request.label}", face)
            frame_width = pixels.width + 2 * BORDER
            width = max(frame_width, min(960, face.getbbox(title)[2] + 2 * BORDER))
            height = CROP_TITLE + pixels.height + 2 * BORDER
            with Image.new("RGBA", (width, height), PAPER) as canvas:
                draw = ImageDraw.Draw(canvas)
                draw.rectangle((0, CROP_TITLE, frame_width - 1, height - 1), fill=RED)
                canvas.paste(pixels, (BORDER, CROP_TITLE + BORDER))
                draw.rectangle((0, 0, width - 1, CROP_TITLE - 1), fill="#f6ecee")
                caption(draw, (BORDER, 0, width - 2 * BORDER, CROP_TITLE), title, face, RED)
                canvas.save(root / request.path)
    return {"path": request.path, "page": request.page, "label": request.label,
            "source_file": source_path.name, "source_size": list(size), "pixel_box": box}


def generate(args):
    pages, missing = inventory(args.input_dir)
    ids = select_pages(args.pages, pages)
    requests = crop_requests(args.crops, pages)
    out = args.output_dir
    if out.resolve() == args.input_dir.resolve():
        raise ValueError("input and output directories must be distinct")
    out.mkdir(parents=True, exist_ok=True)
    fonts = (font(28), font(22))
    sheets, crops = [], []
    capacity = args.cols * args.rows
    with tempfile.TemporaryDirectory(dir=out, prefix=".contact-sheet-") as tmp:
        stage = Path(tmp)
        for first in range(0, len(ids), capacity):
            group = ids[first:first + capacity]
            name = f"sheet_p{group[0]:02d}-p{group[-1]:02d}.png"
            sheet_image(stage / name, group, pages, args, fonts)
            sheets.append({"path": name, "pages": group})
        if requests:
            (stage / "crops").mkdir()
        for request in requests:
            crops.append(crop_image(stage, request, pages[request.page], fonts[1]))
        manifest = {"version": args.version, "total_input_pages": len(pages),
                    "selected_pages": ids, "sheets": sheets, "crops": crops,
                    "missing_pages": missing}
        (stage / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        for record in sheets + crops:
            target = out / record["path"]
            target.parent.mkdir(exist_ok=True)
            (stage / record["path"]).replace(target)
        (stage / "manifest.json").replace(out / "manifest.json")
    return {"status": "completed", "version": args.version, "total_input_pages": len(pages),
            "sheet_count": len(sheets), "crop_count": len(crops),
            "sheets": [s["path"] for s in sheets[:10]], "crops": [c["path"] for c in crops[:10]],
            "truncated": len(sheets) > 10 or len(crops) > 10,
            "manifest_path": str(out / "manifest.json")}


def main():
    args = arguments()
    try:
        summary = generate(args)
    except (OSError, ValueError, OverflowError, MemoryError, Image.DecompressionBombError) as exc:
        print(f"contact_sheet: {exc}", file=sys.stderr)
        summary = {"status": "incomplete", "version": args.version, "total_input_pages": None,
                   "sheet_count": 0, "crop_count": 0, "sheets": [], "crops": [],
                   "truncated": False, "manifest_path": None}
    print(json.dumps(summary, separators=(",", ":")))
    return 0 if summary["status"] == "completed" else 1


if __name__ == "__main__":
    sys.exit(main())
