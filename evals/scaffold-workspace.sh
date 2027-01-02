#!/usr/bin/env bash
# The shared guard for every eval case's scaffold, and the fixture the ten
# marcus/quinn/rook/serena cases use (#3361, SC-2804).
#
# Run directly as a case's scaffold.sh, it guards, then writes the fixture.
# Sourced by another scaffold, it defines `scaffold_guard` and writes nothing:
#   source "$(dirname "${BASH_SOURCE[0]}")/../scaffold-workspace.sh"
#   scaffold_guard
# The ten older cases carry byte-identical copies of this file as scaffold.sh;
# test/eval-scaffold-guard.test.ts refuses a copy that drifts.
#
# Under `claude plugin eval --scaffold` the harness runs the scaffold in an
# empty directory inside a repository it has just made, with no commits, no
# refs and nothing staged but the untracked `.gitconfig` of its own identity
# (measured 2026-11-24, claude 2.1.331, in #2751; the `.gitconfig` on
# 2027-01-02, claude 2.1.337, in #5485), and that
# repository is used as it is. Anywhere else the guard refuses and writes nothing, so no fixture file lands in somebody's working tree: a repository
# with history, a ref, a staged or untracked file anywhere in it is refused.
set -euo pipefail

# Set to 1 by scaffold_guard when it made the repository itself.
SCAFFOLD_MADE_REPO=0
SCAFFOLD_DIR="$(pwd)"

scaffold_guard() {
  local listing out refs staged top refused
  # A directory that holds anything, a .git included, is somebody's work, and a
  # listing that fails is not an empty directory.
  if ! listing="$(ls -A . 2>&1)"; then
    echo "scaffold.sh: refusing to write into a directory that cannot be listed: $PWD ($listing)" >&2
    exit 1
  fi
  if [ -n "$listing" ]; then
    echo "scaffold.sh: refusing to write into a directory that is not empty: $PWD" >&2
    exit 1
  fi
  # Inside a repository it is refused unless it has no history and nothing
  # staged: no ref, no HEAD (a detached HEAD has no ref and is still history),
  # and an empty index (staged work shows in no ref and in no directory
  # listing). git's answer is read in the C locale, so a translated git is not
  # misread, and any other answer is refused rather than read as "none".
  # Outside any repository, one is made, and only that one is given an identity
  # (the harness's own repository gets none, #84).
  if out="$(LC_ALL=C git rev-parse --git-dir 2>&1)"; then
    # ls-files lists only the current directory's part of the index, and this
    # directory is empty, so it is asked from the top of the working tree.
    refused=0
    if ! refs="$(git for-each-ref --count=1 2>&1)" || [ -n "$refs" ] || git rev-parse --verify -q HEAD >/dev/null \
      || ! top="$(git rev-parse --show-toplevel 2>&1)" || ! staged="$(git -C "$top" ls-files --cached --others 2>&1)"; then
      refused=1
    elif [ -n "$staged" ]; then
      # The harness's repository holds one untracked file of its own: the
      # `.gitconfig` carrying its eval identity, at the top of the working tree
      # with this directory directly under it (measured 2027-01-02, claude
      # 2.1.337, #5485). That file alone, untracked and in that place, is let
      # through. A staged one, another file beside it, or a deeper directory
      # is somebody's work.
      if [ "$staged" = ".gitconfig" ] && [ -z "$(git -C "$top" ls-files --cached 2>&1)" ] \
        && [ "$(cd .. && pwd -P)" = "$(cd "$top" && pwd -P)" ]; then
        :
      else
        refused=1
      fi
    fi
    if [ "$refused" = 1 ]; then
      echo "scaffold.sh: refusing to write inside a git repository that has history, staged or untracked files, or that has no working tree: $PWD" >&2
      exit 1
    fi
  else
    case "$out" in
      *"not a git repository"*) git init -q; SCAFFOLD_MADE_REPO=1
        git -C "$SCAFFOLD_DIR" config user.email "eval@test.com"
        git -C "$SCAFFOLD_DIR" config user.name "Eval" ;;
      *) echo "scaffold.sh: git could not read this directory: $out" >&2; exit 1 ;;
    esac
  fi
}

# Sourced: the guard is defined; the fixture below belongs to the direct run.
if [ "${BASH_SOURCE[0]:-$0}" != "$0" ]; then
  return 0
fi

scaffold_guard

# Create minimal project structure with real code to work with
mkdir -p lib test specs .claude/agents .claude/rules

# Copy a real source file for agents to work with
cat > lib/conformity.ts << 'TSEOF'
export function parseFrontmatter(content: string): Record<string, string> | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const fields: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const kv = line.match(/^(\w[\w-]*):\s*(.+)$/);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return fields;
}

export function matchPattern(sc: { id: string; statement: string; specFile: string }, projectRoot?: string): ((root: string) => void) | null {
  // Matches SC statements against a registry of patterns
  // Returns an assertion function if a pattern matches, null otherwise
  const registry = [
    { name: "file-exists", regex: "exists?\\s+`([^`]+)`" },
    { name: "dir-exists", regex: "directory\\s+`([^`]+)`" },
  ];
  for (const entry of registry) {
    const regex = new RegExp(entry.regex, "i");
    if (regex.test(sc.statement)) {
      return (_root: string) => {};
    }
  }
  return null;
}
TSEOF

cat > lib/scanner.ts << 'TSEOF'
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";

export interface ProjectScan {
  techStack: string[];
  specs: string[];
  testFiles: string[];
  sourceDirs: string[];
}

export function scanProject(root: string): ProjectScan {
  const specs = existsSync(join(root, "specs"))
    ? readdirSync(join(root, "specs")).filter(f => f.endsWith(".md"))
    : [];
  return {
    techStack: ["typescript", "bun"],
    specs,
    testFiles: [],
    sourceDirs: ["lib"],
  };
}
TSEOF

# Create AGENTS.md
cat > AGENTS.md << 'MDEOF'
# rungate

## Project Identity
Ship harness — conformity tests and agent briefs

## Rules
- Verify before asserting
- Never fake results

## Commands
| Action | Command |
|--------|---------|
| Test | `bun test` |

## Workflow
- **Test:** `bun test`
MDEOF

# Create package.json
cat > package.json << 'JSONEOF'
{
  "name": "eval-workspace",
  "type": "module",
  "scripts": { "test": "bun test" }
}
JSONEOF

git add -A .
git -c user.email="eval@test.com" -c user.name="Eval" -c commit.gpgsign=false commit -q -m "init eval workspace"
