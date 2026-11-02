#!/usr/bin/env bash
# Fetch Mozilla's pdf.js viewer into pdfjs/ and hook ZehnTage into it.
#
#   ./vendor-pdfjs.sh             # latest release
#   ./vendor-pdfjs.sh 6.5.438     # pinned version
#
# The viewer is opened by the popup's "Serve PDF" button as
#   chrome-extension://<id>/pdfjs/web/viewer.html?src=<pdf url>
# so content.js can work on pdf.js's DOM text layer (the browser's own PDF
# viewer is a plugin that content scripts can't reach).
set -euo pipefail
cd "$(dirname "$0")"

ver="${1:-$(curl -fsSL https://api.github.com/repos/mozilla/pdf.js/releases/latest \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"].lstrip("v"))')}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

curl -fsSL -o "$tmp/pdfjs.zip" \
  "https://github.com/mozilla/pdf.js/releases/download/v$ver/pdfjs-$ver-dist.zip"
rm -rf pdfjs
mkdir pdfjs
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$tmp/pdfjs.zip" pdfjs

# Source maps and the demo PDF are dead weight in the extension.
find pdfjs -name '*.map' -delete
rm -f pdfjs/web/compressed.tracemonkey-pldi-09.pdf

# Load our loader + the content script into the viewer page.
python3 - <<'PY'
p = 'pdfjs/web/viewer.html'
html = open(p, encoding='utf-8').read()
hook = '''  <link rel="stylesheet" href="../../content.css">
  <script src="../../pdf-viewer.js"></script>
  <script src="../../content.js"></script>
</head>'''
assert '</head>' in html
html = html.replace('</head>', hook, 1)
# The viewer's own CSP: pdf-viewer.js reads file:// PDFs ("*" covers only
# network schemes), and content.js plays pronunciation audio from data: URLs.
for old, new in [('connect-src * blob: data:', 'connect-src * blob: data: file:'),
                 ('media-src blob:', 'media-src blob: data:')]:
    assert old in html, old
    html = html.replace(old, new, 1)
open(p, 'w', encoding='utf-8').write(html)
PY

echo "pdf.js $ver -> pdfjs/ ($(du -sh pdfjs | cut -f1))"
