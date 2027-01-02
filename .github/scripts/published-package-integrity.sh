#!/usr/bin/env bash
# Prints the integrity hash of the npm package that <revision> would publish,
# ignoring its version. Each revision is built with the npm version it pins in
# devEngines, as npm refuses to run against any other. prepublishOnly removes the
# pin, via clean-pkg-json, so every revision is then packed with the npm version
# of the checkout this is run from, and revisions compare like for like.
#
#   .github/scripts/published-package-integrity.sh <revision>
set -euo pipefail

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
npm_version=$(npm --version)
npm() { corepack "npm@$npm_version" "$@"; }

source_directory=$(mktemp -d)
trap 'rm -rf "$source_directory"' EXIT

git archive "$1" | tar -x -C "$source_directory"
cd "$source_directory"

npm_flags=(--no-audit --no-fund --ignore-scripts)

corepack npm ci "${npm_flags[@]}" >&2
corepack npm run prepublishOnly >&2

npm pkg set version=0.0.0

npm pack --dry-run --json "${npm_flags[@]}" | jq -r '.[].integrity'
