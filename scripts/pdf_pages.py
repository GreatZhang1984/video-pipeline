# -*- coding: utf-8 -*-
"""Render every PDF page to PNG with PyMuPDF for the video pipeline.

Usage: python pdf_pages.py <input.pdf> <out_dir> [scale]
Prints a single JSON status line on stdout; errors go to stderr with exit 1.
"""
import json
import os
import sys


def main():
    if len(sys.argv) < 3:
        print("usage: pdf_pages.py <input.pdf> <out_dir> [scale]", file=sys.stderr)
        return 1
    try:
        import fitz  # PyMuPDF
    except ImportError:
        print("缺少依赖 PyMuPDF，请运行: pip install pymupdf", file=sys.stderr)
        return 1
    pdf_path, out_dir = sys.argv[1], sys.argv[2]
    try:
        scale = float(sys.argv[3]) if len(sys.argv) > 3 else 2.0
    except ValueError:
        scale = 2.0
    scale = max(0.5, min(scale, 4.0))
    os.makedirs(out_dir, exist_ok=True)
    try:
        doc = fitz.open(pdf_path)
    except Exception as exc:  # noqa: BLE001
        print(f"无法打开 PDF: {exc}", file=sys.stderr)
        return 1
    matrix = fitz.Matrix(scale, scale)
    width = height = 0
    for index, page in enumerate(doc, start=1):
        pix = page.get_pixmap(matrix=matrix, alpha=False)
        target = os.path.join(out_dir, f"page-{index:02d}.png")
        pix.save(target)
        width, height = pix.width, pix.height
    pages = len(doc)
    doc.close()
    print(json.dumps({"ok": True, "pages": pages, "width": width, "height": height}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
