/**
 * CRC-F5 (ADR-049): where the circuit breaker is read, and what it asks of a
 * merge. The decision (`readBreaker`) lives in `lib/review-circuit-breaker.ts`
 * and had no caller; this is the caller `scripts/verify-merge-ref.ts` spawns
 * before it prints a pin.
 *
 * It refuses a pin only when the breaker reads OPEN and the pull request has
 * no approving review, on the head being pinned, from a human who is not its
 * author. CLOSED and UNMEASURED add nothing: nothing is tightened on a rate
 * nobody read. The breaker's own floor can be two (both rates rose); with one
 * human approver that is a deadlock, so the ask is capped at ONE person
 * (ADR-049 Decision 2) and the reading says when the cap applied.
 *
 * This is an approval reminder with teeth, not a security boundary (ADR-027).
 *
 * Run as a command it prints one JSON line, `ApprovalFloorReading`, and exits
 * 0; a reading it could not take exits 1 and prints why, which the caller
 * treats as a refusal.
 *
 *   bun lib/approval-floor.ts --root . --author <login> --head <sha> \
 *     --reviews-json '<gh pr view --json reviews .reviews>' [--ref <base>] [--guardrail-file <f>]
 *
 * `--guardrail-file` supplies the `rungate guardrail-rates --json` reading
 * instead of taking one, which is how a test pins the breaker.
 */
import { readFileSync } from "fs";
import { join, resolve } from "path";
import type { GuardrailReading } from "./guardrail-rates";
import { readBreaker, type BreakerReading, type BreakerState } from "./review-circuit-breaker";

/** The most people the guard ever asks for: the one that exists (ADR-049 Decision 2). */
export const APPROVAL_FLOOR_CAP = 1;

/** The accounts that are agents and never count as the person the floor asks for. */
export const BOT_LOGINS: readonly string[] = ["rungate-bot"];

/** The slice of `gh pr view --json reviews` this reads. */
export interface PrReview {
  author?: { login?: string } | null;
  /** GitHub's relation of the reviewer to the repository: an app reads NONE; a person with write access reads OWNER, MEMBER or COLLABORATOR. */
  authorAssociation?: string;
  state?: string;
  commit?: { oid?: string } | null;
}

export interface ApprovalFloorReading {
  /** True only when the breaker is OPEN and no human approved the pinned head. */
  refuse: boolean;
  state: BreakerState;
  /** People required: the breaker's floor, capped. 0 when the breaker is not OPEN. */
  required: 0 | 1;
  /** True when the breaker's own floor was higher than the cap and the cap held it down. */
  capped: boolean;
  /** Human accounts whose latest standing review approves `head`. */
  approvers: string[];
  detail: string;
}

/** Who can approve a merge here. An app's review reads NONE, and `gh` gives no `[bot]` suffix to say it is one. */
export const APPROVER_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * A person, by what `gh pr view --json reviews` actually carries: `gh` writes a
 * Bot's login with no `[bot]` (`github-actions`), so the suffix proves nothing
 * and the association does the work. A review with no association is not one.
 */
export function isHuman(login: string, prAuthor: string, association?: string): boolean {
  if (login === "" || login === prAuthor) return false;
  if (login.endsWith("[bot]") || login.startsWith("app/") || BOT_LOGINS.includes(login)) return false;
  return association !== undefined && APPROVER_ASSOCIATIONS.includes(association);
}

/**
 * Humans whose LATEST review of the pull request is an approval of `head`.
 *
 * Reviews arrive oldest first. A later CHANGES_REQUESTED or DISMISSED from the
 * same account replaces its approval; a COMMENTED does not, as on GitHub. An
 * approval of an older head is not an approval of the one being pinned.
 */
export function humanApprovers(reviews: readonly PrReview[], prAuthor: string, head: string): string[] {
  const latest = new Map<string, PrReview>();
  for (const r of reviews) {
    const login = r.author?.login ?? "";
    if (!isHuman(login, prAuthor, r.authorAssociation)) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") latest.set(login, r);
  }
  return [...latest.entries()]
    .filter(([, r]) => r.state === "APPROVED" && r.commit?.oid === head)
    .map(([login]) => login)
    .sort();
}

export function approvalFloorReading(input: {
  breaker: BreakerReading;
  reviews: readonly PrReview[];
  prAuthor: string;
  head: string;
}): ApprovalFloorReading {
  const { breaker } = input;
  if (breaker.state !== "OPEN") {
    return {
      refuse: false,
      state: breaker.state,
      required: 0,
      capped: false,
      approvers: [],
      detail: `the circuit breaker reads ${breaker.state}, which asks nothing of this merge: ${breaker.reasons[0] ?? "no reason recorded"}.`,
    };
  }
  const approvers = humanApprovers(input.reviews, input.prAuthor, input.head);
  const required = APPROVAL_FLOOR_CAP;
  const capped = breaker.humansFloor > APPROVAL_FLOOR_CAP;
  const asked =
    `the circuit breaker is OPEN (${breaker.tripped.join(" and ")} rate rose; ${breaker.basis.sha ?? "no commit"}), ` +
    `so a person other than the author (${input.prAuthor || "unknown"}) must approve the head ${input.head}` +
    (capped ? `; its floor read ${breaker.humansFloor} and one person is the most this project can ask (ADR-049)` : "");
  if (approvers.length >= required) {
    return { refuse: false, state: "OPEN", required, capped, approvers, detail: `${asked} — approved by ${approvers.join(", ")}.` };
  }
  return {
    refuse: true,
    state: "OPEN",
    required,
    capped,
    approvers,
    detail:
      `${asked}, and none has. Have a person approve the pull request, or waive this with ` +
      `\`--accept-unreviewed --reason "<why>"\`.`,
  };
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

/** Take the guardrail reading: from a file when given, else from `scripts/guardrail-rates.ts`. */
function guardrailOf(root: string, file: string | undefined, ref?: string): GuardrailReading {
  if (file !== undefined) {
    const given = JSON.parse(readFileSync(file, "utf-8")) as GuardrailReading;
    // #4278: a reading taken on HEAD is the PR's own branch at a pin; a file is no way round the guard.
    if (given.ref === "HEAD") throw new Error("the guardrail reading was taken on HEAD, the pull request's own branch: read it on the base (--ref)");
    return given;
  }
  const script = join(import.meta.dir, "..", "scripts", "guardrail-rates.ts");
  // #4278: the window is read on the ref the caller names (the pull request's
  // base), never on the checkout's HEAD, which at a pin is the PR's own branch:
  // an in-branch revert the squash drops would read as a revert on main.
  const r = Bun.spawnSync(
    ["bun", script, "--json", "--project-root", root, ...(ref !== undefined ? ["--ref", ref] : [])],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (r.exitCode !== 0) {
    throw new Error(`guardrail-rates exited ${r.exitCode}: ${new TextDecoder().decode(r.stderr).trim()}`);
  }
  return JSON.parse(new TextDecoder().decode(r.stdout)) as GuardrailReading;
}

export function main(argv: readonly string[]): number {
  const author = flag(argv, "author");
  const head = flag(argv, "head");
  const reviewsJson = flag(argv, "reviews-json");
  if (author === undefined || !head || reviewsJson === undefined) {
    console.error("usage: approval-floor --author <login> --head <sha> --reviews-json <json> [--root <dir>] [--ref <ref>] [--guardrail-file <f>]");
    return 1;
  }
  try {
    // #4278: with neither a ref nor a reading file the window would be read on
    // the checkout's HEAD, the PR's own branch at a pin: refuse, never default.
    if (flag(argv, "ref") === undefined && flag(argv, "guardrail-file") === undefined) {
      throw new Error("pass --ref <the pull request's base> or --guardrail-file; with neither the window would be read on this checkout's HEAD");
    }
    const reviews = JSON.parse(reviewsJson) as PrReview[];
    if (!Array.isArray(reviews)) throw new Error("--reviews-json is not a list");
    const breaker = readBreaker(guardrailOf(resolve(flag(argv, "root") ?? process.cwd()), flag(argv, "guardrail-file"), flag(argv, "ref")));
    console.log(JSON.stringify(approvalFloorReading({ breaker, reviews, prAuthor: author, head })));
    return 0;
  } catch (e) {
    console.error(`the breaker was not read: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(Bun.argv.slice(2));
