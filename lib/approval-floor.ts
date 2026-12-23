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
export function isHuman(login: string, prAuthor: string, association?: string, pipelineAccount?: string | null): boolean {
  if (login === "" || login === prAuthor) return false;
  if (login.endsWith("[bot]") || login.startsWith("app/")) return false;
  // The pipeline's own account is an agent, named by `board.pipelineAccount`; no login is built in (#5150).
  if (pipelineAccount !== undefined && pipelineAccount !== null && login.toLowerCase() === pipelineAccount.trim().toLowerCase()) return false;
  return association !== undefined && APPROVER_ASSOCIATIONS.includes(association);
}

/**
 * Humans whose LATEST review of the pull request is an approval of `head`.
 *
 * Reviews arrive oldest first. A later CHANGES_REQUESTED or DISMISSED from the
 * same account replaces its approval; a COMMENTED does not, as on GitHub. An
 * approval of an older head is not an approval of the one being pinned.
 */
export function humanApprovers(reviews: readonly PrReview[], prAuthor: string, head: string, pipelineAccount?: string | null): string[] {
  const latest = new Map<string, PrReview>();
  for (const r of reviews) {
    const login = r.author?.login ?? "";
    if (!isHuman(login, prAuthor, r.authorAssociation, pipelineAccount)) continue;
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
  /** `board.pipelineAccount`, the agent account that never counts as a person; `null` = none is configured. */
  pipelineAccount?: string | null;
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
  if (input.pipelineAccount === undefined || input.pipelineAccount === null || input.pipelineAccount.trim() === "") {
    // Without the account's name an agent's approval cannot be told from a person's, so the floor cannot be judged: UNMEASURED, and shut (#5150).
    return {
      refuse: true,
      state: "OPEN",
      required: APPROVAL_FLOOR_CAP,
      capped: breaker.humansFloor > APPROVAL_FLOOR_CAP,
      approvers: [],
      detail:
        `UNMEASURED: the circuit breaker is OPEN, but board.pipelineAccount is not set, so the pipeline's own approval cannot be told from a person's. ` +
        `Set board.pipelineAccount in the rungate config, or waive this with \`--accept-unreviewed --reason "<why>"\`.`,
    };
  }
  const approvers = humanApprovers(input.reviews, input.prAuthor, input.head, input.pipelineAccount);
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
    const root = resolve(flag(argv, "root") ?? process.cwd());
    const breaker = readBreaker(guardrailOf(root, flag(argv, "guardrail-file"), flag(argv, "ref")));
    // Read through the config loader; a corrupt config throws, which the catch below reports as a reading nobody took.
    // A corrupt board.pipelineAccount throws (never reads as unset); it is reported as a config problem, not a breaker one.
    let pipelineAccount: string | null;
    try {
      // `--pipeline-account` is the caller's own reading (verify-merge-ref hands it over, since a base's extracted tree has no node_modules for the config loader's zod); empty means unset.
      const given = flag(argv, "pipeline-account");
      pipelineAccount = given !== undefined ? (given.trim() === "" ? null : given) : (require("./config-readers") as typeof import("./config-readers")).readPipelineAccountStrict(root);
    } catch (e) {
      console.error(`UNMEASURED: the rungate config's board.pipelineAccount could not be read: ${(e as Error).message}`);
      return 1;
    }
    console.log(JSON.stringify(approvalFloorReading({ breaker, reviews, prAuthor: author, head, pipelineAccount })));
    return 0;
  } catch (e) {
    console.error(`the breaker was not read: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(Bun.argv.slice(2));
