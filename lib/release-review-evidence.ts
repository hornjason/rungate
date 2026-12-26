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

/** One counted merge: the conclusion of its `ai-review` run (null: none, or not concluded) and its pull request's labels. */
export interface MergeEvidence {
  review: string | null;
  labels: string[];
}

export interface ReviewEvidence {
  /** The review reading for a merge commit on main. Throws when it cannot be read. */
  merge(mergeSha: string): Promise<MergeEvidence>;
  /** The conclusion of the `ai-review-control` run on a commit, null when there is none. Throws when it cannot be read. */
  control(commitSha: string): Promise<string | null>;
}

/**
 * Why the evidence does not prove the fast path, or null when it does: at least
 * `required` of `mergeShas` have a `success` review and no override label, and the
 * control run on `candidateSha` is `success`. Never throws: a reader that throws is a
 * reason.
 */
export async function fastPathEvidence(
  evidence: ReviewEvidence,
  mergeShas: string[],
  candidateSha: string,
  required: number,
): Promise<string | null> {
  try {
    if (mergeShas.length < required) return `no soaking merge to read (${mergeShas.length} of ${required})`;
    let proven = 0;
    const notes: string[] = [];
    for (const sha of mergeShas) {
      const m = await evidence.merge(sha);
      if (m.labels.includes(OVERRIDE_LABEL)) notes.push(`${sha.slice(0, 9)} carries ${OVERRIDE_LABEL}`);
      else if (m.review !== "success") notes.push(`${sha.slice(0, 9)} AI Review concluded ${m.review ?? "nothing"}`);
      else proven++;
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

/** The conclusion of the latest run named `name` on `sha`; null with none or none concluded. Throws on a short or malformed page. */
async function latestConclusion(fetchImpl: typeof fetch, base: string, token: string, repo: string, sha: string, name: string): Promise<string | null> {
  const body = (await getJson(
    fetchImpl, base, token, `/repos/${repo}/commits/${sha}/check-runs?check_name=${name}&per_page=${PAGE}`,
  )) as { total_count?: unknown; check_runs?: unknown };
  if (typeof body?.total_count !== "number" || !Array.isArray(body.check_runs)) {
    throw new Error(`check-runs for ${sha.slice(0, 9)} was not a page of runs`);
  }
  if (body.total_count > body.check_runs.length) {
    throw new Error(`check-runs page held ${body.check_runs.length} of ${body.total_count} for ${sha.slice(0, 9)}`);
  }
  const runs = (body.check_runs as Array<{ name?: unknown; conclusion?: unknown; started_at?: unknown }>)
    .filter((r) => r.name === name)
    .sort((a, b) => String(a.started_at ?? "").localeCompare(String(b.started_at ?? "")));
  const last = runs[runs.length - 1];
  if (last === undefined) return null;
  if (last.conclusion === null || last.conclusion === undefined) return null;
  if (typeof last.conclusion !== "string") throw new Error(`a ${name} run's conclusion was not text`);
  return last.conclusion;
}

/** The reader the release guard injects: GitHub's REST API for `repo` ("owner/name"), read with `token`. */
export function githubEvidence(repo: string, token: string, fetchImpl: typeof fetch = fetch, base: string = GITHUB_API): ReviewEvidence {
  return {
    async merge(mergeSha) {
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
      return { review: await latestConclusion(fetchImpl, base, token, repo, head, REVIEW_CHECK), labels };
    },
    control(commitSha) {
      return latestConclusion(fetchImpl, base, token, repo, commitSha, CONTROL_CHECK);
    },
  };
}
