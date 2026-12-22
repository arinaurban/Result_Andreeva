import json
from pathlib import Path


def main():
    root = Path(__file__).resolve().parent
    web = root / "web"
    data = root / "data"
    page = (web / "index.html").read_text(encoding="utf-8")
    styles = (web / "styles.css").read_text(encoding="utf-8")
    report = json.loads((data / "report.json").read_text(encoding="utf-8"))
    report["georeference"] = json.loads((data / "georeference.json").read_text(encoding="utf-8"))
    report["basemap"] = json.loads((data / "basemap.json").read_text(encoding="utf-8"))
    payload = json.dumps(report, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")

    scripts = ["geo.js", "app.js"]
    inline_code = "\n".join((web / script).read_text(encoding="utf-8") for script in scripts)
    replacements = {
        '<link rel="stylesheet" href="/styles.css">': f"<style>\n{styles}</style>",
        **{f'<script defer src="/{script}"></script>\n': "" for script in scripts},
        "<body>": '<body data-mode="demo">',
        "</body>": (
            f'<script type="application/json" id="demoData">{payload}</script>\n'
            f"<script>\n{inline_code}</script>\n</body>"
        ),
    }
    for original, replacement in replacements.items():
        if original not in page:
            raise ValueError(f"Не найден фрагмент шаблона web/index.html: {original.strip()}")
        page = page.replace(original, replacement, 1)

    page = page.replace("<!doctype html>", "<!doctype html>\n<!-- Сборка из web/ и data/. Обновляется командой build_pages.py. -->", 1)
    (root / "index.html").write_text(page, encoding="utf-8")


if __name__ == "__main__":
    main()
