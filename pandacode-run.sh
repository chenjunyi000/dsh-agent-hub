#!/bin/sh
# pandacode-preview: http://127.0.0.1:4173/?scene=project-search
set -eu
cd "$(dirname "$0")"
exec node tools/preview/serve.mjs 4173
