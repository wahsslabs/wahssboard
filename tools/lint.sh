#!/bin/bash
# Lints exactly the files git sees: tracked, and untracked ones that are not ignored.
# `eslint .` reads neither .gitignore nor .git/info/exclude, and would stop on the files
# of other worktrees. Left out: files that .gitattributes marks as linguist-generated.
set -euo pipefail
cd "$(dirname "$0")/.."

files=()
# Each file comes as three fields: its path, the name of the attribute, and the value.
while IFS= read -r -d '' f && IFS= read -r -d '' _ && IFS= read -r -d '' generated; do
  # A file that is deleted but not staged is still in the index.
  [ -e "$f" ] && [ "$generated" != "set" ] && files+=("$f")
done < <(git ls-files -z --cached --others --exclude-standard -- '*.js' '*.jsx' '*.mjs' '*.cjs' '*.ts' '*.tsx' bin/wahss | git check-attr -z --stdin linguist-generated)

[ ${#files[@]} -gt 0 ] || { echo "✗ lint: git listed no files. Wrong folder, or a broken repository" >&2; exit 1; }

# TypeScript does not read JSDoc types in a .ts file, so one that is left there looks like a
# check but checks nothing.
ts_files=()
for f in "${files[@]}"; do
  case "$f" in
    *.ts|*.tsx) ts_files+=("$f") ;;
  esac
done
if [ ${#ts_files[@]} -gt 0 ]; then
  if jsdoc=$(grep -nE '@(param|returns?|type|typedef|template|overload|callback|property)[[:space:]]*\{' "${ts_files[@]}"); then
    echo "✗ lint: JSDoc types in .ts files. Write them as TypeScript types:" >&2
    echo "$jsdoc" >&2
    exit 1
  fi
  # Tags that carry a type without braces (`@template P`), which the search above misses.
  if jsdoc=$(grep -nE '(^[[:space:]]*\*|/\*\*)[[:space:]]*@(template|typedef|overload|callback|import|satisfies)\b' "${ts_files[@]}"); then
    echo "✗ lint: JSDoc tags that do nothing in .ts files. Write them as TypeScript:" >&2
    echo "$jsdoc" >&2
    exit 1
  fi
fi

exec node_modules/.bin/eslint --max-warnings=0 --no-warn-ignored "${files[@]}"
