#!/bin/sh
# Builds payload.zip + payload.sha256 locally (the release workflow does the same on GitHub).
set -e
cd "$(dirname "$0")/.."
rm -f payload.zip payload.sha256
(cd src && zip -qr ../payload.zip .)
shasum -a 256 payload.zip > payload.sha256 2>/dev/null || sha256sum payload.zip > payload.sha256
echo "Built payload.zip for version $(python3 -c "import json;print(json.load(open('src/version.json'))['version'])")"
