#!/bin/sh
# pandacode-preview: http://127.0.0.1:4173/?scene=card&returns=1
# Isolated PandaCode preview for the current-session Team return fixtures.
set -eu
cd "$(dirname "$0")"
preview_port="${DSH_AGENT_HUB_PREVIEW_PORT:-4173}"
preview_state_dir="$(mktemp -d "${TMPDIR:-/tmp}/dsh-agent-deck-preview.XXXXXX")"
trap 'rmdir -- "$preview_state_dir"' EXIT
export DSH_AGENT_HUB_PREVIEW_STATE="$preview_state_dir/no-profile-state.json"

printf 'Isolated preview URLs (synthetic fixtures):\n'
printf '  http://127.0.0.1:%s/?scene=card&returns=1\n' "$preview_port"
printf '  http://127.0.0.1:%s/?scene=card&returns=rich\n' "$preview_port"
printf '  http://127.0.0.1:%s/?scene=composer&model=codex&picker=1&settings=1\n' "$preview_port"
printf '  http://127.0.0.1:%s/?scene=composer&model=pi&picker=1\n' "$preview_port"
printf '  http://127.0.0.1:%s/?scene=team&tree=1\n' "$preview_port"
printf '  http://127.0.0.1:%s/?scene=project-search\n' "$preview_port"
printf 'Legacy scenes remain available by their existing ?scene= URLs.\n'
node tools/preview/serve.mjs "$preview_port"
