"""Content-hash the static files of the built site, so the browser keeps the ones that did not change across the hourly data builds.

index.html names each file as  name?v=__V:name__ ; this replaces every token with the first 10 hex digits of that file's SHA-1.  Before this, one build stamp went on every URL, so the
1.4 MB basemap, the Leaflet files and the app were downloaded again every hour even though they had not changed.   python stamp.py site
"""
import hashlib
import re
import sys
from pathlib import Path

TOKEN = re.compile(r"__V:([\w.\-]+)__")


def stamp(site):
    site = Path(site)
    page = site / "index.html"
    html = page.read_text()
    hashes = {}

    def sub(m):
        name = m.group(1)
        if name not in hashes:
            f = site / name
            if not f.is_file():
                raise FileNotFoundError(f"index.html asks for {name}, which is not in {site}")
            hashes[name] = hashlib.sha1(f.read_bytes()).hexdigest()[:10]
        return hashes[name]

    page.write_text(TOKEN.sub(sub, html))
    return hashes


if __name__ == "__main__":
    for k, v in stamp(sys.argv[1] if len(sys.argv) > 1 else "site").items():
        print(f"{v}  {k}")
