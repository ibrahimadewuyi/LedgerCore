#!/usr/bin/env bash
# Runs every check that exists; records HEAD only if at least one test suite ran and all passed.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
rm -f .claude/state/verified
[ -z "$(git status --porcelain)" ] || { echo "verify: commit or remove local changes first" >&2; exit 1; }
ran=0

if [ -f package.json ]; then
  if [ -f prisma/schema.prisma ]; then npx --no-install prisma validate; fi
  npm run lint --if-present
  npm run typecheck --if-present
  if node -e 'process.exit(require("./package.json").scripts?.test ? 0 : 1)'; then
    npm test; ran=1
  fi
  npm run test:integration --if-present
fi

while IFS= read -r mod; do
  (cd "$(dirname "$mod")" && go vet ./... && go test ./...)
  ran=1
done < <(git ls-files '*go.mod')

[ "$ran" = 1 ] || { echo "verify: no test suite found, refusing to mark as verified" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "verify: checks modified the tree" >&2; exit 1; }
mkdir -p .claude/state
git rev-parse HEAD > .claude/state/verified
echo "verify: OK $(git rev-parse --short HEAD)"
