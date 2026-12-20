"""doc_text.py - print the text of a PDF as JSON (used by build-dataset.mjs).

Usage: python tools/doc_text.py <file.pdf> [max_pages]
Output: {"pages": N, "text": "..."}  (text of the first max_pages pages, default 40)
"""
import json
import sys


def main():
    path = sys.argv[1]
    max_pages = int(sys.argv[2]) if len(sys.argv) > 2 else 40
    out = {"pages": 0, "text": ""}
    try:
        from pypdf import PdfReader
        reader = PdfReader(path)
        out["pages"] = len(reader.pages)
        parts = []
        for page in reader.pages[:max_pages]:
            try:
                parts.append(page.extract_text() or "")
            except Exception:  # one broken page should not lose the whole file
                parts.append("")
        out["text"] = "\n".join(parts)
    except Exception as exc:  # unreadable / encrypted PDF
        out["error"] = str(exc)[:200]
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    main()
