/**
 * What the review-tooling fast path needs that git cannot say (ADR-036 amendment, #5256).
 *
 * The fast path shortens a soak from three merges to one, so the one has to have
 * exercised the candidate's reviewer: its `ai-review` check run on the merge's pull
 * request ended `success` (not skipped, not unknown), the pull request carried no
 * `ai-review-override` label, and an `ai-review-control` run on the candidate's commit
 * ended `success`. Those are GitHub check-run readings, so they come through a
 * `ReviewEvidence` the caller injects. Every failure of the reading (a throw, a non-200,
 * a page cut short, a body of the wrong shape) throws, and the caller treats a throw as
 * "not proven": the release is a normal one. Fast is granted on positive evidence only.
 *
 * No `git`, no spawn, no env read here: the token and fetch are arguments, so a test
 * hands it a stub and reaches nothing.
 */

export const OVERRIDE_LABEL = "ai-review-override";
export const REVIEW_CHECK = "ai-review";
export const CONTROL_CHECK = "ai-review-control";

/**
 * The only app whose check runs count: the runs a workflow in this repository wrote with
 * the job's own token. A same-named run from any other app (a third-party check, a token
 * someone holds) is ignored, so it can neither prove a review nor overwrite a real one (#5258).
 */
export const CHECK_APP_SLUG = "github-actions";

/** A check run's annotations name this when the job found no credential: a green run that never reviewed. */
export const UNMEASURED_MARK = "UNMEASURED";

/**
 * A compare's `files` is paged at 100 at most (a larger `per_page` is clamped to 100, not honoured), and
 * only the first page is read: a list that fills the page may be cut short, so it is not read.
 */
const COMPARE_FILE_CAP = 100;

/**
 * One counted merge. `review` is the conclusion of its `ai-review` run (null: none, or not
 * concluded); `labels` its pull request's; `unmeasured` is true when that run's annotations
 * name UNMEASURED; `reviewHead` is the `head_sha` the run itself reports; `base` is the merge
 * base of the candidate and that head (the candidate's own commit, when the head descends
 * from it); `headPaths` are the files that head differs from the candidate by.
 */
export interface MergeEvidence {
  review: string | null;
  labels: string[];
  unmeasured: boolean;
  reviewHead: string | null;
  base: string | null;
  headPaths: string[];
}

export interface ReviewEvidence {
  /** The review reading for a merge commit on main, against the candidate's commit. Throws when it cannot be read. */
  merge(mergeSha: string, candidateSha: string): Promise<MergeEvidence>;
  /** The conclusion of the `ai-review-control` run on a commit, null when there is none. Throws when it cannot be read. */
  control(commitSha: string): Promise<string | null>;
}

/** What git says, injected: whether a path is review tooling, and the paths a merge commit changed against its first parent. */
export interface ProofContext {
  isTooling(path: string): boolean;
  mergePaths(mergeSha: string): string[];
}

/**
 * Why the evidence does not prove the fast path, or null when it does: at least
 * `required` of `mergeShas` have a `success` review that was not UNMEASURED, on a head that
 * descends from the candidate and carries no review tooling the candidate lacks, in a merge
 * that carries none either, and no override label; and the control run on `candidateSha` is
 * `success`. Never throws: a reader that throws is a reason.
 */
export async function fastPathEvidence(
  evidence: ReviewEvidence,
  mergeShas: string[],
  candidateSha: string,
  required: number,
  ctx: ProofContext,
): Promise<string | null> {
  try {
    if (mergeShas.length < required) return `no soaking merge to read (${mergeShas.length} of ${required})`;
    let proven = 0;
    const notes: string[] = [];
    for (const sha of mergeShas) {
      const m = await evidence.merge(sha, candidateSha);
      const at = sha.slice(0, 9);
      const headTooling = m.headPaths.find((p) => ctx.isTooling(p));
      if (m.labels.includes(OVERRIDE_LABEL)) notes.push(`${at} carries ${OVERRIDE_LABEL}`);
      else if (m.review !== "success") notes.push(`${at} AI Review concluded ${m.review ?? "nothing"}`);
      else if (m.unmeasured) notes.push(`${at} AI Review was ${UNMEASURED_MARK}: no credential, so no review ran`);
      else if (m.reviewHead === null || m.base !== candidateSha) notes.push(`${at} review ran on a head that does not descend from the candidate`);
      else if (headTooling !== undefined) notes.push(`${at} review ran on a head whose reviewer differs from the candidate's (${headTooling})`);
      else {
        const carried = ctx.mergePaths(sha).find((p) => ctx.isTooling(p));
        if (carried !== undefined) notes.push(`${at} carries a review-tooling change itself (${carried})`);
        else proven++;
      }
      if (proven >= required) break;
    }
    if (proven < required) return `${proven} of ${required} merges ran the reviewer to a verdict (${notes.join("; ")})`;
    const control = await evidence.control(candidateSha);
    if (control !== "success") return `${CONTROL_CHECK} on ${candidateSha.slice(0, 9)} concluded ${control ?? "nothing"}`;
    return null;
  } catch (e) {
    return `evidence could not be read: ${(e as Error).message}`;
  }
}

export const GITHUB_API = "https://api.github.com";
const PAGE = 100;

/** A GET that returns parsed JSON for a 200 and throws for anything else. */
async function getJson(fetchImpl: typeof fetch, base: string, token: string, path: string): Promise<unknown> {
  const res = await fetchImpl(`${base}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (res.status !== 200) throw new Error(`GitHub returned ${res.status} for ${path.split("?")[0]}`);
  return res.json();
}

interface CheckRun {
  conclusion: string | null;
  id: number | null;
  headSha: string | null;
}

/**
 * The latest run named `name` on `sha` that the `github-actions` app wrote, or null with none.
 * A run of another app, or one that names no app, is not read at all. Throws on a short or
 * malformed page, and on a conclusion that is neither null nor text.
 */
async function latestRun(fetchImpl: typeof fetch, base: string, token: string, repo: string, sha: string, name: string): Promise<CheckRun | null> {
  const body = (await getJson(
    fetchImpl, base, token, `/repos/${repo}/commits/${sha}/check-runs?check_name=${name}&per_page=${PAGE}`,
  )) as { total_count?: unknown; check_runs?: unknown };
  if (typeof body?.total_count !== "number" || !Array.isArray(body.check_runs)) {
    throw new Error(`check-runs for ${sha.slice(0, 9)} was not a page of runs`);
  }
  if (body.total_count > body.check_runs.length) {
    throw new Error(`check-runs page held ${body.check_runs.length} of ${body.total_count} for ${sha.slice(0, 9)}`);
  }
  const runs = (body.check_runs as Array<{ name?: unknown; conclusion?: unknown; started_at?: unknown; id?: unknown; head_sha?: unknown; app?: { slug?: unknown } | null }>)
    .filter((r) => r.name === name && r.app?.slug === CHECK_APP_SLUG)
    .sort((a, b) => String(a.started_at ?? "").localeCompare(String(b.started_at ?? "")));
  const last = runs[runs.length - 1];
  if (last === undefined) return null;
  if (last.conclusion !== null && last.conclusion !== undefined && typeof last.conclusion !== "string") {
    throw new Error(`a ${name} run's conclusion was not text`);
  }
  return {
    conclusion: typeof last.conclusion === "string" ? last.conclusion : null,
    id: typeof last.id === "number" ? last.id : null,
    headSha: typeof last.head_sha === "string" && last.head_sha !== "" ? last.head_sha : null,
  };
}

/** True when any annotation of the run names UNMEASURED. Throws when the annotations cannot be read: an unread run is not a measured one. */
async function runWasUnmeasured(fetchImpl: typeof fetch, base: string, token: string, repo: string, runId: number): Promise<boolean> {
  const notes = await getJson(fetchImpl, base, token, `/repos/${repo}/check-runs/${runId}/annotations?per_page=${PAGE}`);
  if (!Array.isArray(notes)) throw new Error(`annotations for check run ${runId} was not a list`);
  if (notes.length >= PAGE) throw new Error(`annotations of check run ${runId} filled a page of ${PAGE}, so a later one may be unread`);
  return (notes as Array<{ title?: unknown; message?: unknown }>).some(
    (n) => String(n.title ?? "").includes(UNMEASURED_MARK) || String(n.message ?? "").includes(UNMEASURED_MARK),
  );
}

/** The merge base of the candidate and `head`, and the files `head` differs from the candidate by. Throws when either is unread or the file list may be cut short. */
async function compareToCandidate(fetchImpl: typeof fetch, base: string, token: string, repo: string, candidateSha: string, head: string): Promise<{ base: string; paths: string[] }> {
  const body = (await getJson(fetchImpl, base, token, `/repos/${repo}/compare/${candidateSha}...${head}?per_page=${COMPARE_FILE_CAP}`)) as {
    merge_base_commit?: { sha?: unknown } | null;
    files?: unknown;
  };
  const mergeBase = body?.merge_base_commit?.sha;
  if (typeof mergeBase !== "string" || mergeBase === "") throw new Error(`compare of ${candidateSha.slice(0, 9)}...${head.slice(0, 9)} named no merge base`);
  if (!Array.isArray(body.files)) throw new Error(`compare of ${candidateSha.slice(0, 9)}...${head.slice(0, 9)} listed no files`);
  if (body.files.length >= COMPARE_FILE_CAP) throw new Error(`compare listed ${body.files.length} files, which GitHub may have cut short`);
  const paths = (body.files as Array<{ filename?: unknown; previous_filename?: unknown }>)
    .flatMap((f) => [f.filename, f.previous_filename])
    .filter((n): n is string => typeof n === "string");
  return { base: mergeBase, paths };
}

/** The reader the release guard injects: GitHub's REST API for `repo` ("owner/name"), read with `token`. */
export function githubEvidence(repo: string, token: string, fetchImpl: typeof fetch = fetch, base: string = GITHUB_API): ReviewEvidence {
  return {
    async merge(mergeSha, candidateSha) {
      const pulls = await getJson(fetchImpl, base, token, `/repos/${repo}/commits/${mergeSha}/pulls`);
      if (!Array.isArray(pulls)) throw new Error(`pulls for ${mergeSha.slice(0, 9)} was not a list`);
      const pr = (pulls as Array<{ merge_commit_sha?: unknown; head?: { sha?: unknown }; labels?: unknown }>)
        .find((p) => p.merge_commit_sha === mergeSha);
      // Exact match only: /commits/{sha}/pulls also lists pull requests that merely contain the commit, and one
      // of those must never lend its labels and green review to a commit it did not merge.
      if (pr === undefined) throw new Error(`no pull request merged as ${mergeSha.slice(0, 9)}`);
      const head = pr.head?.sha;
      if (typeof head !== "string" || head === "") throw new Error(`the pull request of ${mergeSha.slice(0, 9)} has no head`);
      const labels = Array.isArray(pr.labels)
        ? (pr.labels as Array<{ name?: unknown }>).map((l) => l.name).filter((n): n is string => typeof n === "string")
        : [];
      const none: MergeEvidence = { review: null, labels, unmeasured: false, reviewHead: null, base: null, headPaths: [] };
      const run = await latestRun(fetchImpl, base, token, repo, head, REVIEW_CHECK);
      if (run === null) return none;
      // The run says which commit it ran on; it must be the head it was asked about, or its verdict is about something else.
      if (run.headSha !== head) throw new Error(`the ${REVIEW_CHECK} run on ${head.slice(0, 9)} reported head ${run.headSha?.slice(0, 9) ?? "none"}`);
      if (run.conclusion !== "success") return { ...none, review: run.conclusion, reviewHead: run.headSha };
      if (run.id === null) throw new Error(`the ${REVIEW_CHECK} run on ${head.slice(0, 9)} has no id to read its annotations by`);
      const unmeasured = await runWasUnmeasured(fetchImpl, base, token, repo, run.id);
      const cmp = await compareToCandidate(fetchImpl, base, token, repo, candidateSha, run.headSha);
      return { review: run.conclusion, labels, unmeasured, reviewHead: run.headSha, base: cmp.base, headPaths: cmp.paths };
    },
    async control(commitSha) {
      return (await latestRun(fetchImpl, base, token, repo, commitSha, CONTROL_CHECK))?.conclusion ?? null;
    },
  };
}
