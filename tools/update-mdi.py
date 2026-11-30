#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Builds icons/mdi/mdi.json from the @mdi/svg npm package.

Usage: npm pack @mdi/svg && tar xzf mdi-svg-*.tgz
       tools/update-mdi.py package
"""
import json
import re
import sys
from pathlib import Path

package = Path(sys.argv[1])
version = json.loads((package / 'package.json').read_text())['version']
meta = json.loads((package / 'meta.json').read_text())
icons = {}
for entry in meta:
    name = entry['name']
    svg = (package / 'svg' / f'{name}.svg').read_text()
    paths = re.findall(r' d="([^"]+)"', svg)
    if len(paths) != 1:
        raise SystemExit(f'{name}: expected one path, got {len(paths)}')
    keywords = ' '.join(a.replace('-', ' ') for a in entry['aliases'])
    icons[name] = [paths[0], keywords] if keywords else [paths[0]]

out = Path(__file__).resolve().parent.parent / 'icons' / 'mdi'
out.mkdir(parents=True, exist_ok=True)
(out / 'mdi.json').write_text(json.dumps({'version': version, 'icons': icons},
                                         separators=(',', ':')))
(out / 'LICENSE').write_text((package / 'LICENSE').read_text())
print(f'{len(icons)} icons, version {version}')
