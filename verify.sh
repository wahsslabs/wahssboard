#!/bin/bash
# The checks of this repository. Without an option: lint, types, the quick tests and the build.
#   --full   also the board in a browser, and the heavy tests (test:heavy in package.json) if
#            something they depend on differs from origin/main
#   --all    everything, whatever has changed. It also builds, installs and tries the npm package
#            and the extension for Claude Desktop
set -e

cd "$(dirname "$0")"

full=0
all=0
case "${1:-}" in
  "") ;;
  --full) full=1 ;;
  --all) full=1; all=1 ;;
  *) echo "✗ unknown option: $1 (use --full or --all)"; exit 2 ;;
esac

# Marks where a step begins.
step() { :; }

# When only these have changed, the tests and the build are skipped: no test and no running code
# reads them. The other documents are compared with the code (server/docs-test.ts).
TEXT_FILES='^(LICENSE|\.github/.+\.md)$'
# --no-renames lists both names of a renamed file. ls-files gives each untracked file, where
# `git status` gives only the folder. --cached looks at the index by itself: a file that is
# staged and then restored in the working tree is not in the first diff, but it is committed.
delta=$({ git diff HEAD --name-only --no-renames; git diff --cached HEAD --name-only --no-renames; git ls-files --others --exclude-standard; })
# A here-string and not a pipe: grep -q closes a pipe at the first match.
only_text() { [ "$full" = "0" ] && [ -n "$delta" ] && ! grep -qvE "$TEXT_FILES" <<<"$delta"; }

# When does --full run the heavy tests? The list has what they do NOT depend on. Everything else,
# also a new folder, runs them. Compared with origin/main, where the code has been tested
# already. Two exceptions from the list: docs/api.md, which e2e-write-test.ts reads, and every
# file that test:heavy names.
NOT_HEAVY='^(src/.+|public/.+|index\.html|docs/.+\.md|[^/]+\.md|tools/browser-e2e/.+|tools/remote-check\.ts|server/[^/]+-test\.ts)$'

# A copy of the repository may have checks of its own.
[ -z "$(git ls-files --cached --others -- local/verify.sh)" ] || . local/verify.sh

heavy=0
heavy_reason=""
if [ "$all" = "1" ]; then
  heavy=1; heavy_reason="--all"
elif [ "$full" = "1" ]; then
  if ! changed=$(git diff --name-only --no-renames origin/main -- 2>/dev/null); then
    heavy=1; heavy_reason="origin/main cannot be read"
  else
    heavy_line=$(grep '"test:heavy":' package.json) || { echo "✗ package.json has no test:heavy"; exit 1; }
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      if ! grep -qE "$NOT_HEAVY" <<<"$file" || [ "$file" = "docs/api.md" ] || grep -qF " $file" <<<"$heavy_line"; then
        heavy=1; heavy_reason="$file"; break
      fi
    done <<<"$changed"$'\n'"$(git ls-files --others --exclude-standard)"
  fi
fi

step lint
echo "→ Lint (eslint)"
npm run --silent lint

# Always, also when only text has changed: it takes about a second.
step typecheck
echo "→ Types (tsc)"
npm run --silent typecheck

if only_text; then
  echo "⚡ Only text files have changed: the tests and the build are skipped (./verify.sh --full runs them)"
else
  step tests
  echo "→ Tests"
  npm run --silent test:fast
  if [ "$heavy" = "1" ]; then
    step heavy-tests
    echo "→ Heavy tests (test:heavy), because of: $heavy_reason"
    npm run --silent test:heavy
  elif [ "$full" = "1" ]; then
    echo "⏭  Heavy tests skipped: nothing they depend on differs from origin/main (./verify.sh --all runs everything)"
  else
    echo "⏭  Heavy tests are run by ./verify.sh --full when the change concerns them"
  fi

  step build
  echo "→ Build"
  npm run build > /dev/null
  # With the board that was just built, never an older dist/. Needs Chromium for Playwright, and
  # fails if it is missing.
  if [ "$full" = "1" ]; then
    step browser
    echo "→ The board in a browser (loads, saves, moves, on a phone)"
    npm run --silent test:smoke
  fi
  # Only here, since the installation may need the network.
  if [ "$all" = "1" ]; then
    step package
    echo "→ The npm package (build, install, start → init → add → mcp → restart)"
    npm run --silent test:package
    step mcpb
    echo "→ The extension for Claude Desktop (build, unpack, start, create a card)"
    npm run --silent test:mcpb
  fi
fi

echo "✓ Every check passed"
