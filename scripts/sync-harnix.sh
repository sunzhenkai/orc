#!/usr/bin/env bash
set -euo pipefail

# Refreshes vendored harnix tarballs from a local harnix checkout.
# Usage: ./scripts/sync-harnix.sh /path/to/harnix

HARNIX_DIR="${1:-../harnix}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ ! -f "${HARNIX_DIR}/scripts/pack-tarballs.mjs" ]]; then
  echo "Error: harnix repository not found at '${HARNIX_DIR}'." >&2
  exit 1
fi

(cd "${HARNIX_DIR}" && pnpm build && node scripts/pack-tarballs.mjs --out "${REPO_ROOT}/vendor/harnix")
echo "Updated vendor/harnix tarballs. Run 'pnpm install' to refresh lockfile if needed."
