/**
 * A `Dispatch:` comment is how a worker's start reaches the board by the pipeline, not by hand (#4670).
 *
 * The fleet's dispatch wrote a `worker:<name>` label and moved the card to
 * In progress on every card it started, as the pipeline login, outside any run, so
 * SC-2625's hand-edit reading counted each as a hand edit (2244 on 2026-12-05
 * to 2026-12-14). The declared source is a comment on the issue:
 *
 *  - `Dispatch: <worker>` labels the issue `worker:<worker>` and moves its card to In progress;
 *  - `Undispatch: <worker>` removes the label when the worker ends.
 *
 * Same route as `Hold:` (#3789, #3794): `board-hold.yml` carries it out with
 * the pipeline's token and leaves a marker `lib/hand-edits.ts` reads. Only the
 * owner or the pipeline account may post one ({@link holdAuthorised}).
 *
 * Pure but for the injected {@link HoldDeps}, so a test drives every branch.
 */
import { holdAuthorised, type HoldDeps, type HoldOutcome, type HoldTarget } from "./board-hold";

/** The label a dispatch writes is this prefix and the worker's name. */
export const WORKER_LABEL_PREFIX = "worker:";

/** The column a started card is moved to. */
export const DISPATCH_COLUMN = "In progress";

export interface DispatchComment {
  kind: "dispatch" | "undispatch";
  /** The worker name, or `""` when the comment named none or named one that is not a label-safe word. */
  worker: string;
}

/**
 * What a comment body declares, or `null`. As with `Hold:`, the word and its
 * colon must be the comment's first characters. A worker is one word of
 * letters, digits, `-` and `_`, so a comment body can never choose another label.
 */
export function parseDispatchComment(body: unknown): DispatchComment | null {
  if (typeof body !== "string") return null;
  const m = /^(Dispatch|Undispatch):[ \t]*([^\r\n]*)/.exec(body);
  if (!m) return null;
  const word = m[2]!.trim();
  return { kind: m[1] === "Dispatch" ? "dispatch" : "undispatch", worker: /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(word) ? word : "" };
}

export interface DispatchInput {
  issue: number;
  body: string;
  author: string;
  owner: string;
  pipelineAccount: string | null;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export async function applyDispatch(input: DispatchInput, deps: HoldDeps): Promise<HoldOutcome> {
  const comment = parseDispatchComment(input.body);
  if (comment === null) return { status: "ignored", why: "the comment does not begin `Dispatch:` or `Undispatch:`" };
  if (!holdAuthorised(input.author, input.owner, input.pipelineAccount)) {
    return {
      status: "ignored",
      why:
        `${input.author || "an unnamed author"} is neither the repository owner (${input.owner || "unread"}) nor the ` +
        `pipeline account (${input.pipelineAccount ?? "not configured"}), so the comment dispatches nothing`,
    };
  }
  if (comment.worker === "") {
    return { status: "refused", why: `\`${comment.kind === "dispatch" ? "Dispatch" : "Undispatch"}:\` on #${input.issue} names no worker (one word of letters, digits, - and _), so nothing was written` };
  }
  const label = `${WORKER_LABEL_PREFIX}${comment.worker}`;
  let target: HoldTarget;
  try {
    target = await deps.read(input.issue, label);
  } catch (e) {
    return { status: "refused", why: `#${input.issue} could not be read, so nothing was written: ${(e as Error).message}` };
  }
  if (target.labelId === null) {
    return { status: "refused", why: `the repository has no "${label}" label, so #${input.issue} was not changed` };
  }
  const wrote: string[] = [];
  try {
    if (comment.kind === "undispatch") {
      if (!target.labeled) return { status: "applied", message: `#${input.issue} did not carry ${label}; nothing to remove`, wrote: [] };
      await deps.setLabel(target, false);
      wrote.push(`unlabeled ${label}`);
      return { status: "applied", message: `removed ${label} from #${input.issue}`, wrote };
    }
    if (target.closed) {
      return { status: "refused", why: `#${input.issue} is closed, so its card stays where it finished and nothing was dispatched` };
    }
    if (!target.labeled) {
      await deps.setLabel(target, true);
      wrote.push(`labeled ${label}`);
    }
    if (target.itemId === null) {
      return {
        status: "refused",
        why: `#${input.issue} now carries ${label} but has no card on the configured board, so there was no card to move to ${DISPATCH_COLUMN}`,
        wrote,
      };
    }
    const refused = await deps.move(target.itemId, DISPATCH_COLUMN);
    if (refused !== null) {
      return { status: "refused", why: `#${input.issue} carries ${label} but its card did not move to ${DISPATCH_COLUMN}: ${refused}`, wrote };
    }
    // Already in the column: the write leaves no timeline event, so the marker must not claim one.
    if (!same(target.column ?? "", DISPATCH_COLUMN)) wrote.push(`project status ${DISPATCH_COLUMN}`);
    return { status: "applied", message: `labelled #${input.issue} ${label} and moved its card to ${DISPATCH_COLUMN}`, wrote };
  } catch (e) {
    return { status: "refused", why: `a write for #${input.issue} stopped on a fault, so its state is UNKNOWN: ${(e as Error).message}`, wrote };
  }
}
