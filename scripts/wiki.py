"""Mirror versioned pages. Never replace independently edited Wiki content."""
import hashlib
from pathlib import Path
import re
import sys

repo = "https://github.com/levkovalenko/Scope"
pages = Path("docs/wiki")
output = Path(sys.argv[1])


def link(match):
    path = match[1]
    if path.startswith("../assets/"):
        return f"]({repo}/raw/master/docs/{path[3:]})"
    if path.startswith("../../"):
        return f"]({repo}/blob/master/{path[6:]})"
    if (pages / path).is_file() and path.endswith(".md"):
        return f"]({repo}/wiki/{path[:-3]})"
    return match[0]


def stamp(text):
    return "<!-- scope-docs " + hashlib.sha256(text.encode()).hexdigest() + " -->\n"


for src in sorted(pages.glob("*.md")):
    dest = output / src.name
    if dest.is_symlink():
        raise ValueError(f"Refusing to overwrite symlink {src.name}")
    if dest.exists():
        header, _, current = dest.read_text(encoding="utf-8").partition("\n")
        if header + "\n" != stamp(current):
            print(f"::warning::Keeping unmanaged Wiki page {src.name}")
            continue
    body = re.sub(r"\]\(([^)]+)\)", link, src.read_text(encoding="utf-8"))
    dest.write_text(stamp(body)+body, encoding="utf-8")
