/**
 * A `Blocked-by:` comment is how a lane records a dependency without a hand edit (#4228).
 *
 * A lane that finds a payload card waiting on another issue used to add the
 * blocked-by edge itself, as the owner's account. SC-2625 counts that as a hand
 * edit. Here the comment is the declared source and the pipeline's own run
 * writes the edge, then leaves the marker `lib/hand-edits.ts` excuses it by,
 * the same way `lib/board-hold.ts` does for a hold (#3794):
 *
 *  - `Blocked-by: #N <reason>` adds the edge "this issue is blocked by #N";
 *  - `Unblocked-by: #N <reason>` removes it.
 *
 * Only the owner and the pipeline account may declare one ({@link holdAuthorised}).
 * Anybody else's comment, a missing or non-numeric target, a target that does
 * not exist and a self-edge write nothing, and each says why.
 *
 * Pure but for the injected {@link EdgeDeps}, so a test drives every branch.
 */
import { holdAuthorised } from "./board-hold";

export interface EdgeComment {
  kind: "add" | "remove";
  /** The blocking issue's number, or `null` when the comment names none. */
  target: number | null;
  reason: string;
}

/**
 * What a comment body declares, or `null`. The word and its colon are the
 * first characters, as with `Hold:`: the workflow's `startsWith` filter starts
 * no run for a leading space. A declaration with no readable `#N` is still
 * returned (target `null`) so the caller refuses it by name.
 */
export function parseEdgeComment(body: unknown): EdgeComment | null {
  if (typeof body !== "string") return null;
  const m = /^(Blocked-by|Unblocked-by):[ \t]*([\s\S]*)$/.exec(body);
  if (!m) return null;
  const rest = m[2]!.trim();
  const t = /^#(\d+)(?![\w-])[ \t]*([\s\S]*)$/.exec(rest);
  const target = t ? Number(t[1]) : null;
  return {
    kind: m[1] === "Blocked-by" ? "add" : "remove",
    target: target !== null && Number.isSafeInteger(target) && target > 0 ? target : null,
    reason: (t ? t[2]! : rest).trim(),
  };
}

/** One issue as the edge writes need it. */
export interface EdgeIssue {
  id: string;
  /** The numbers of the issues this one is already blocked by. */
  blockedBy: number[];
}

export interface EdgeDeps {
  /** Read an issue, or `null` when the repository has none by that number. Throws when it could not be read. */
  read(issue: number): Promise<EdgeIssue | null>;
  add(blockedId: string, blockerId: string): Promise<void>;
  remove(blockedId: string, blockerId: string): Promise<void>;
}

export interface EdgeInput {
  issue: number;
  body: string;
  author: string;
  owner: string;
  pipelineAccount: string | null;
}

/** One write, as `lib/hand-edits.ts` reads it, and the issue whose timeline records it. */
export interface EdgeWrite {
  issue: number;
  wrote: string;
}

export type EdgeOutcome =
  | { status: "ignored"; why: string }
  | { status: "refused"; why: string }
  /** `writes` is each event the run caused: the blocked issue gets one, the blocker gets its mirror. */
  | { status: "applied"; message: string; writes: EdgeWrite[] };

export async function applyEdge(input: EdgeInput, deps: EdgeDeps): Promise<EdgeOutcome> {
  const comment = parseEdgeComment(input.body);
  if (comment === null) return { status: "ignored", why: "the comment does not begin `Blocked-by:` or `Unblocked-by:`" };
  if (!holdAuthorised(input.author, input.owner, input.pipelineAccount)) {
    return {
      status: "ignored",
      why:
        `${input.author || "an unnamed author"} is neither the repository owner (${input.owner || "unread"}) nor the ` +
        `pipeline account (${input.pipelineAccount ?? "not configured"}), so the comment writes no edge`,
    };
  }
  const word = comment.kind === "add" ? "Blocked-by" : "Unblocked-by";
  if (comment.target === null) {
    return { status: "refused", why: `\`${word}:\` on #${input.issue} names no issue as \`#N\`, so no edge was written` };
  }
  if (comment.target === input.issue) {
    return { status: "refused", why: `#${input.issue} cannot be blocked by itself, so no edge was written` };
  }
  if (comment.kind === "add" && comment.reason === "") {
    return { status: "refused", why: `\`Blocked-by: #${comment.target}\` on #${input.issue} names no reason, so no edge was written. Say why after the number.` };
  }
  let blocked: EdgeIssue | null;
  let blocker: EdgeIssue | null;
  try {
    blocked = await deps.read(input.issue);
    blocker = await deps.read(comment.target);
  } catch (e) {
    return { status: "refused", why: `#${input.issue} or #${comment.target} could not be read, so nothing was written: ${(e as Error).message}` };
  }
  if (blocked === null) return { status: "refused", why: `issue #${input.issue} does not exist, so no edge was written` };
  if (blocker === null) return { status: "refused", why: `issue #${comment.target} does not exist, so no edge was written on #${input.issue}` };
  const has = blocked.blockedBy.includes(comment.target);
  try {
    if (comment.kind === "add") {
      if (has) return { status: "applied", message: `#${input.issue} was already blocked by #${comment.target}; nothing to add`, writes: [] };
      await deps.add(blocked.id, blocker.id);
      return {
        status: "applied",
        message: `#${input.issue} is now blocked by #${comment.target} (${comment.reason.replace(/\s+/g, " ")})`,
        writes: [
          { issue: input.issue, wrote: `blocked-by added #${comment.target}` },
          { issue: comment.target, wrote: `blocking added #${input.issue}` },
        ],
      };
    }
    if (!has) return { status: "applied", message: `#${input.issue} was not blocked by #${comment.target}; nothing to remove`, writes: [] };
    await deps.remove(blocked.id, blocker.id);
    return {
      status: "applied",
      message: `#${input.issue} is no longer blocked by #${comment.target}`,
      writes: [
        { issue: input.issue, wrote: `blocked-by removed #${comment.target}` },
        { issue: comment.target, wrote: `blocking removed #${input.issue}` },
      ],
    };
  } catch (e) {
    return { status: "refused", why: `the edge write for #${input.issue} stopped on a fault, so its state is UNKNOWN: ${(e as Error).message}` };
  }
}
