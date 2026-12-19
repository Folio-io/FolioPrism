import fitz, json, sys

def _extract_pages(path, max_pages=0):
    doc = fitz.open(path)
    limit = min(len(doc), max_pages) if max_pages > 0 else len(doc)
    pages = []
    for p_idx in range(limit):
        page = doc[p_idx]
        rect, items = page.rect, []
        for blk in page.get_text("dict", sort=False).get("blocks", []):
            if blk.get("type") != 0:
                continue
            for ln in blk.get("lines", []):
                for sp in ln.get("spans", []):
                    txt = sp.get("text", "")
                    if not txt or not txt.strip():
                        continue
                    x0, y0, x1, y1 = sp.get("bbox", (0.0, 0.0, 0.0, 0.0))
                    items.append({
                        "str": txt,
                        "x0": round(float(x0), 2), "y0": round(float(y0), 2),
                        "x1": round(float(x1), 2), "y1": round(float(y1), 2),
                        "fontSize": round(float(sp.get("size", 10.0) or 10.0), 2),
                        "fontName": str(sp.get("font", "") or ""),
                        "bold": bool(int(sp.get("flags", 0) or 0) & 16),
                    })
        pages.append({
            "page": p_idx + 1, "items": items,
            "width": round(float(rect.width or 600.0), 2), "height": round(float(rect.height or 800.0), 2),
        })
    doc.close()
    return pages

_max = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 0
print(json.dumps(_extract_pages(sys.argv[1], _max), ensure_ascii=False))
