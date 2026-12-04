#!/usr/bin/env bash
# The `shell:` of the release suite step, in release.yml and release-rehearsal.yml (#3672):
#
#   shell: bash scripts/suite-shell.sh {0}
#
# GitHub hands this the path of the step's script. It runs that script exactly as
# the default shell would (`bash --noprofile --norc -eo pipefail`), but with
# stdout and stderr in a FILE, and prints the file when the script is done.
#
# Why: bun 1.3.14 writes its report to stderr, and when stderr is a pipe whose
# reader is slow it drops the unwritten tail (oven-sh/bun#41782). On 2026-12-04
# four of five rehearsal runs lost the closing `(todo)` list mid-line and the
# ` N fail` / `Ran N tests` summary with it, so step 4b of RELEASING.md read a
# nested run's ` 0 fail` or nothing at all. A file never loses; `cat` is a
# blocking writer, and no bun process is alive by the time it prints.
#
# Costs one thing: the step's log arrives when the suite ends, not while it runs.
set -uo pipefail

script="${1:?usage: suite-shell.sh <step script>}"
log="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/suite-shell.XXXXXX")"
trap 'rm -f "$log"' EXIT

status=0
bash --noprofile --norc -eo pipefail "$script" >"$log" 2>&1 || status=$?
cat "$log"
exit "$status"
