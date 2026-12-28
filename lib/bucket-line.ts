/**
 * The bucket line (#5192): one line per board-token step saying how much of the
 * token's GraphQL hour the step used, so a window's spend can be summed per
 * workflow from the job logs instead of guessed.
 *
 * Serves no criterion: a spent GraphQL bucket stops every lane's PR and issue
 * commands, and until now no log said who spent it (#4396 found the same for
 * the core bucket). This is the measurement; any cut to a spender waits on it.
 *
 * `GET /rate_limit` costs nothing against any bucket, so it is read before and
 * after a step. The difference is an UPPER BOUND on the step's own spend: the
 * token is shared by every session and workflow acting as the board token's account, so a
 * neighbour's calls in the same seconds count too. A reset between the two
 * reads (used goes down) is not a spend and prints `unmeasured`.
 *
 * Line shape, one line, key=value, so a log sum is a `grep` and an `awk`:
 *
 *   BUCKET-LINE workflow=<w> step=<s> graphql_used_before=<n> graphql_remaining_before=<n> graphql_used_after=<n> graphql_remaining_after=<n> graphql_spent=<n>
 *
 * Any read that failed prints `unmeasured` in place of its two numbers, and the
 * spent is then `unmeasured` too: a step that could not be measured is never
 * a step that spent nothing (SUCCESS.md claim 4).
 *
 * The same line is printed from two places that must agree: TypeScript here
 * (scripts/status-view.ts) and the shell snippet `buildBucketLineShell()` that
 * the generated board workflows carry, because a consumer's checkout has no
 * scripts/. `test/bucket-line.test.ts` runs the snippet with a fake `gh` and
 * compares it with `formatBucketLine`.
 */

export const BUCKET_LINE_PREFIX = "BUCKET-LINE";

export const UNMEASURED = "unmeasured";

export interface BucketReading {
  used: number;
  remaining: number;
}

/** A bucket read, or why it could not be made. */
export type BucketRead = { ok: true; bucket: BucketReading } | { ok: false; why: string };

/** The runner shape `scripts/status-view.ts` uses for `gh`; structural, so it is passed as is. */
export type GhRun = (args: string[]) => { ok: true; out: string } | { ok: false; why: string };

/** The `jq` filter the shell snippet and the TypeScript read share. */
export const BUCKET_JQ = '.resources.graphql | "\\(.used) \\(.remaining)"';

/** Reads the `graphql` entry of `GET /rate_limit` through an injected `gh`. */
export function readGraphqlBucket(gh: GhRun): BucketRead {
  const r = gh(["api", "rate_limit"]);
  if (!r.ok) return { ok: false, why: r.why };
  try {
    const g = (JSON.parse(r.out) as { resources?: { graphql?: { used?: unknown; remaining?: unknown } } }).resources?.graphql;
    if (g === undefined || !Number.isInteger(g.used) || !Number.isInteger(g.remaining)) {
      return { ok: false, why: "rate_limit has no integer graphql used and remaining" };
    }
    return { ok: true, bucket: { used: g.used as number, remaining: g.remaining as number } };
  } catch (e) {
    return { ok: false, why: `rate_limit is not JSON (${(e as Error).message})` };
  }
}

function pair(r: BucketRead): [string, string] {
  return r.ok ? [String(r.bucket.used), String(r.bucket.remaining)] : [UNMEASURED, UNMEASURED];
}

/** Used after minus used before; `unmeasured` when either read failed or the hour reset between them. */
export function spentBetween(before: BucketRead, after: BucketRead): string {
  if (!before.ok || !after.ok) return UNMEASURED;
  const d = after.bucket.used - before.bucket.used;
  return d < 0 ? UNMEASURED : String(d);
}

export function formatBucketLine(workflow: string, step: string, before: BucketRead, after: BucketRead): string {
  const [ub, rb] = pair(before);
  const [ua, ra] = pair(after);
  return (
    `${BUCKET_LINE_PREFIX} workflow=${workflow} step=${step} ` +
    `graphql_used_before=${ub} graphql_remaining_before=${rb} ` +
    `graphql_used_after=${ua} graphql_remaining_after=${ra} ` +
    `graphql_spent=${spentBetween(before, after)}`
  );
}

/**
 * Runs `fn`, reading the bucket before and after, and hands the line to `emit`
 * (stderr in a script: stdout may be a redirected document). The result of
 * `fn` is returned unchanged, and a throw from `fn` still prints the line.
 */
export function withBucketLine<T>(
  workflow: string,
  step: string,
  gh: GhRun,
  fn: () => T,
  emit: (line: string) => void = line => console.error(line),
): T {
  const before = readGraphqlBucket(gh);
  try {
    return fn();
  } finally {
    emit(formatBucketLine(workflow, step, before, readGraphqlBucket(gh)));
  }
}

/**
 * The shell the generated workflows carry. Two functions: `bucket_read` prints
 * `used remaining` or `unmeasured`, and `bucket_line WORKFLOW STEP BEFORE AFTER`
 * prints the line `formatBucketLine` prints. The caller sets `GH_TOKEN` to the
 * board token for the read; it is the bucket being measured.
 *
 * Plain POSIX sh arithmetic, no `set -e` reliance: a failed read is a value.
 */
export function buildBucketLineShell(): string {
  return `# The bucket line (#5192): the board token's GraphQL used and remaining, read
# before and after the step. \`GET /rate_limit\` costs nothing. The difference is an
# upper bound: every session acting as the same token shares the bucket.
bucket_read() {
  local out
  # No token, no read: a measuring step never answers from another identity's bucket.
  if [ -z "\${BOARD_PROJECT_TOKEN:-}" ]; then echo "${UNMEASURED}"; return; fi
  out=$(GH_TOKEN="\$BOARD_PROJECT_TOKEN" gh api rate_limit --jq '${BUCKET_JQ}' 2>/dev/null) || out=""
  case "$out" in
    [0-9]*" "[0-9]*) echo "$out" ;;
    *) echo "${UNMEASURED}" ;;
  esac
}
bucket_line() {
  local ub rb ua ra spent
  if [ "$3" = "${UNMEASURED}" ]; then ub=${UNMEASURED}; rb=${UNMEASURED}; else ub=\${3% *}; rb=\${3#* }; fi
  if [ "$4" = "${UNMEASURED}" ]; then ua=${UNMEASURED}; ra=${UNMEASURED}; else ua=\${4% *}; ra=\${4#* }; fi
  spent=${UNMEASURED}
  if [ "$ub" != "${UNMEASURED}" ] && [ "$ua" != "${UNMEASURED}" ] && [ "$ua" -ge "$ub" ]; then spent=$((ua - ub)); fi
  echo "${BUCKET_LINE_PREFIX} workflow=$1 step=$2 graphql_used_before=$ub graphql_remaining_before=$rb graphql_used_after=$ua graphql_remaining_after=$ra graphql_spent=$spent"
}`;
}
