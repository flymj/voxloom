#!/usr/bin/env bash
# Remove the VoxLoom agent executor (same as install.sh --uninstall). Add --purge to also remove
# the account, the link group and the executor root.
set -euo pipefail
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/install.sh" --uninstall "$@"
