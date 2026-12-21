/**
 * A `Hold:` comment is how a card leaves Ready by the pipeline, not by hand (#3789).
 *
 * `board.holdLabels` (#3759, #3786) keep the Ready filler from promoting an
 * issue a worker may not take. For a payload issue the only way to add that
 * label was a hand edit, which SC-2625 refuses, so ten held cards sat in
 * Ready. The declared source is a comment on the issue:
 *
 *  - `Hold: <reason>` labels the issue `helm-hold` and moves its card to Backlog;
 *  - `Unhold: <reason, optional>` removes the label, and the label event
 *    re-runs `board-ready.yml`'s top-up, which decides whether it goes back.
 *    It also removes `board.holdLabels[0]`, the label `lane.ts hold` once wrote,
 *    when that is not `helm-hold` and its latest `labeled` event was written by
 *    the owner or the pipeline account (such as `board-reading`), never
 *    `needs-run` and no other label (#5116).
 *
 * Only the pipeline account or the repository owner may post one: anyone can
 * comment on a public issue, and a hold nobody authorised is a way to keep
 * work off the board. A comment from anybody else is ignored and says so.
 *
 * Pure but for the injected {@link HoldDeps}, so a test drives every branch.
 */

/** The label a hold writes. It must be one of `board.holdLabels`, or it holds nothing. */
export const HOLD_LABEL = "helm-hold";

/** The column a held card is moved to. */
export const HOLD_COLUMN = "Backlog";


export interface HoldComment {
  kind: "hold" | "unhold";
  reason: string;
}

/**
 * What a comment body declares, or `null` when it declares nothing.
 *
 * The word and its colon must be the first characters of the comment, spelled
 * `Hold:` or `Unhold:` — no leading whitespace, because the workflow's
 * `startsWith` filter would not start a run for one. A `Hold:` with no reason
 * is still a hold comment, returned with an empty reason so the caller can
 * refuse it by name.
 */
export function parseHoldComment(body: unknown): HoldComment | null {
  if (typeof body !== "string") return null;
  const m = /^(Hold|Unhold):[ \t]*([\s\S]*)$/.exec(body);
  if (!m) return null;
  return { kind: m[1] === "Hold" ? "hold" : "unhold", reason: m[2]!.trim() };
}

function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** True when `author` is the repository owner or the pipeline account. */
export function holdAuthorised(author: string, owner: string, pipelineAccount: string | null): boolean {
  if (author.trim() === "") return false;
  if (owner.trim() !== "" && sameLogin(author, owner)) return true;
  return pipelineAccount !== null && pipelineAccount.trim() !== "" && sameLogin(author, pipelineAccount);
}

/**
 * The label that has its own route and that `Unhold:` never removes (#5116).
 * It is named here and not read from config: no config says "this one is not mine".
 */
export const NEEDS_RUN_LABEL = "needs-run";

/**
 * Another `board.holdLabels` label on the card, and who put it there (#5116).
 * A hold written before `helm-hold` existed was a plain `board-reading` label,
 * which `Unhold:` could not take off, so the card stayed refused by dispatch.
 */
export interface HoldExtra {
  name: string;
  labelId: string;
  /** The login of the latest `labeled` event for this label, or `null` when the timeline read holds none. */
  placedBy: string | null;
}

/** What the issue looks like on the board right now. */
export interface HoldTarget {
  issueId: string;
  /** The hold label's node id, or `null` when the repository has no such label. */
  labelId: string | null;
  labeled: boolean;
  /** The issue's card on the configured project, or `null` when it is not on it. */
  itemId: string | null;
  /** The card's Status before the run, when read. A write onto the value it already holds leaves no event, so the marker must not claim one (#3794). */
  column?: string | null;
  /** True unless the issue is open: a closed issue's card is where its work finished. */
  closed: boolean;
  /** Each label of `others` the issue carries, with its writer (#5116). Absent reads as none. */
  extras?: HoldExtra[];
}

export interface HoldDeps {
  /** `others` are the other `board.holdLabels`: the read reports which of them the issue carries and who labeled each (#5116). */
  read(issue: number, label: string, others?: readonly string[]): Promise<HoldTarget>;
  setLabel(target: HoldTarget, on: boolean): Promise<void>;
  /** Remove one of the target's {@link HoldExtra} labels. */
  clear(target: HoldTarget, extra: HoldExtra): Promise<void>;
  /** Move the card to `column`, verified; returns a refusal message or `null`. */
  move(itemId: string, column: string): Promise<string | null>;
}

export interface HoldInput {
  issue: number;
  body: string;
  author: string;
  owner: string;
  pipelineAccount: string | null;
  holdLabels: readonly string[];
}

export type HoldOutcome =
  | { status: "ignored"; why: string }
  /** A refusal after a write (#4670) names it in `wrote`, so the run still leaves its marker and the write is not counted as a hand edit. */
  | { status: "refused"; why: string; wrote?: string[] }
  /** `wrote` is each write this run made, as `lib/hand-edits.ts` reads it: the marker lists them (#3794). */
  | { status: "applied"; message: string; wrote: string[] };

export async function applyHold(input: HoldInput, deps: HoldDeps): Promise<HoldOutcome> {
  const comment = parseHoldComment(input.body);
  if (comment === null) return { status: "ignored", why: "the comment does not begin `Hold:` or `Unhold:`" };
  if (!holdAuthorised(input.author, input.owner, input.pipelineAccount)) {
    return {
      status: "ignored",
      why:
        `${input.author || "an unnamed author"} is neither the repository owner (${input.owner || "unread"}) nor the ` +
        `pipeline account (${input.pipelineAccount ?? "not configured"}), so the comment holds nothing`,
    };
  }
  if (comment.kind === "hold" && comment.reason === "") {
    return { status: "refused", why: `\`Hold:\` on #${input.issue} names no reason, so nothing was held. Say why after the colon.` };
  }
  if (!input.holdLabels.some(l => sameLogin(l, HOLD_LABEL))) {
    return {
      status: "refused",
      why: `\`board.holdLabels\` does not name "${HOLD_LABEL}", so labelling #${input.issue} with it would hold nothing. Nothing was written.`,
    };
  }
  let target: HoldTarget;
  try {
    target = await deps.read(input.issue, HOLD_LABEL, input.holdLabels);
  } catch (e) {
    return { status: "refused", why: `#${input.issue} could not be read, so nothing was written: ${(e as Error).message}` };
  }
  if (target.labelId === null) {
    return { status: "refused", why: `the repository has no "${HOLD_LABEL}" label, so #${input.issue} was not changed` };
  }
  const unholdWrote: string[] = [];
  try {
    if (comment.kind === "unhold") {
      // `lane.ts hold` once wrote the first `board.holdLabels` entry, so that one label goes with
      // `helm-hold` when the owner or the pipeline account placed it (#5116, ruling issuecomment-7922008654).
      // No other hold label goes: on another repository it can be a human wait label.
      const placed = (target.extras ?? []).filter(
        e =>
          !sameLogin(e.name, HOLD_LABEL) &&
          !sameLogin(e.name, NEEDS_RUN_LABEL) &&
          input.holdLabels.length > 0 &&
          sameLogin(input.holdLabels[0]!, e.name) &&
          e.placedBy !== null &&
          holdAuthorised(e.placedBy, input.owner, input.pipelineAccount),
      );
      if (target.labeled) {
        await deps.setLabel(target, false);
        unholdWrote.push(`unlabeled ${HOLD_LABEL}`);
      }
      for (const e of placed) {
        await deps.clear(target, e);
        unholdWrote.push(`unlabeled ${e.name}`);
      }
      if (unholdWrote.length === 0) {
        return { status: "applied", message: `#${input.issue} carried no hold label this run may remove; nothing to remove`, wrote: [] };
      }
      return {
        status: "applied",
        message: `removed ${unholdWrote.map(w => w.replace(/^unlabeled /, "")).join(" and ")} from #${input.issue}`,
        wrote: unholdWrote,
      };
    }
    if (target.closed) {
      return { status: "refused", why: `#${input.issue} is closed, so its card stays where it finished and nothing was held` };
    }
    const wrote: string[] = [];
    if (!target.labeled) {
      await deps.setLabel(target, true);
      wrote.push(`labeled ${HOLD_LABEL}`);
    }
    if (target.itemId === null) {
      return {
        status: "refused",
        why: `#${input.issue} now carries ${HOLD_LABEL} but has no card on the configured board, so there was no card to move to ${HOLD_COLUMN}`,
      };
    }
    const refused = await deps.move(target.itemId, HOLD_COLUMN);
    if (refused !== null) {
      return { status: "refused", why: `#${input.issue} carries ${HOLD_LABEL} but its card did not move to ${HOLD_COLUMN}: ${refused}` };
    }
    // Already in the column: the write changes nothing and the timeline holds no event for it, so
    // listing it would excuse a person's own earlier move to Backlog.
    if (!sameLogin(target.column ?? "", HOLD_COLUMN)) wrote.push(`project status ${HOLD_COLUMN}`);
    return {
      status: "applied",
      message: `labelled #${input.issue} ${HOLD_LABEL} and moved its card to ${HOLD_COLUMN} (${comment.reason.replace(/\s+/g, " ")})`,
      wrote,
    };
  } catch (e) {
    // A fault after an unhold's first removal still names it, so the run leaves a marker and that write is not a hand edit (#5116).
    return {
      status: "refused",
      why: `a write for #${input.issue} stopped on a fault, so its state is UNKNOWN: ${(e as Error).message}`,
      ...(unholdWrote.length > 0 ? { wrote: unholdWrote } : {}),
    };
  }
}
