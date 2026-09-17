#!/bin/bash
# Development launcher so launchd can run the current VoxLoom tree without
# waiting on `bun run compile`. Production agents should use dist/voxloom.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUN="${BUN_BIN:-$(command -v bun)}"
exec "$BUN" "$ROOT/src/main.ts" "$@"
