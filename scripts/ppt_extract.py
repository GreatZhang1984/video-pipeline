# -*- coding: utf-8 -*-
"""Extract slide outline (page / title / body texts / tables / speaker notes)
from a .pptx into JSON for the video pipeline. Requires python-pptx.

Usage: python ppt_extract.py <source.pptx> <outline.json>
Prints a single JSON status line on stdout; errors go to stderr with exit 1.
"""
import json
import sys


def shape_text(shape):
    if not getattr(shape, "has_text_frame", False):
        return ""
    return shape.text_frame.text.strip()


def table_text(shape):
    rows = []
    for row in shape.table.rows:
        cells = [cell.text.strip() for cell in row.cells]
        rows.append(" | ".join(cells))
    return "\n".join(rows)


def main():
    if len(sys.argv) != 3:
        print("usage: ppt_extract.py <source.pptx> <outline.json>", file=sys.stderr)
        return 1
    try:
        from pptx import Presentation
    except ImportError:
        print("缺少依赖 python-pptx，请运行: pip install python-pptx", file=sys.stderr)
        return 1
    pptx_path, out_path = sys.argv[1], sys.argv[2]
    try:
        prs = Presentation(pptx_path)
    except Exception as exc:  # noqa: BLE001
        print(f"无法打开 PPT: {exc}", file=sys.stderr)
        return 1
    slides = []
    for index, slide in enumerate(prs.slides, start=1):
        title = ""
        texts = []
        tables = []
        for shape in slide.shapes:
            try:
                if shape == slide.shapes.title:
                    title = shape_text(shape) or title
                    continue
                if getattr(shape, "has_table", False):
                    tables.append(table_text(shape))
                    continue
                text = shape_text(shape)
                if text:
                    texts.append(text)
            except Exception:  # noqa: BLE001 - tolerate odd shapes
                continue
        notes = ""
        try:
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
                notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:  # noqa: BLE001
            notes = ""
        slides.append({
            "page": index,
            "title": title,
            "texts": texts,
            "tables": tables,
            "notes": notes,
        })
    outline = {
        "source": pptx_path,
        "slideCount": len(slides),
        "slides": slides,
    }
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(outline, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    with_notes = sum(1 for slide in slides if slide["notes"])
    print(json.dumps({"ok": True, "pages": len(slides), "withNotes": with_notes}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
