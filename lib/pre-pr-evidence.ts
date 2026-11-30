/**
 * What a pull request body must show before review, and what it is missing
 * (#3193, ADR-033 decisions 1 to 3).
 *
 * `scripts/audit-closing-references.ts` prints each violation as a warning
 * annotation. It never refuses on one: only 4 of 16 bodies carried test output
 * after #3124, so a refusal on its first day would turn most pull requests red
 * (ADR-033 decision 2). Every violation starts with `PRE_PR_EVIDENCE_PREFIX`,
 * so the check-run annotations can be counted before anyone decides to refuse.
 *
 * ## One rule per artefact
 *
 * CRC-A1's artefact is a fenced block holding the project's test command and
 * at least one more non-empty line, its output. CRC-A2's, a `Pre-PR review`
 * section, is one more entry in `RULES` (#3129), so both are exempted in one
 * place and printed by one loop.
 *
 * ## What this cannot tell
 *
 * That the command ran, or that the output is what it printed. A block is
 * text the author wrote. That gap is why CRC-A1 stays `needs: run`, and an
 * observed run, not this module's tests, is what ticks it (decision 5).
 */
import { owesNoClosingReference, type PullRequestAuthor } from "./closing-reference-audit";
import { readFences } from "./markdown-fence";

/** The fixed start of every warning this check prints (decision 2). */
export const PRE_PR_EVIDENCE_PREFIX = "PRE-PR EVIDENCE:";

/** What the check reads: the body, who opened it, what it changes, and the command it must show. */
export interface PrePrEvidenceInput {
  readonly body: string;
  readonly changedPaths: readonly string[];
  readonly author: PullRequestAuthor | null;
  /** `testCommandDecision(checkout).command`. */
  readonly testCommand: string;
}

interface PrePrEvidenceRule {
  readonly criterion: string;
  /** What the body is missing, or `null` when it shows the artefact. */
  readonly missing: (pr: PrePrEvidenceInput) => string | null;
}

/** Each fenced block's content lines, in order. An unclosed fence runs to the end, as a renderer shows it. */
function fencedContents(body: string): string[][] {
  const lines = body.split("\n");
  const { roles } = readFences(lines);
  const blocks: string[][] = [];
  let open = false;
  for (let i = 0; i < lines.length; i++) {
    if (roles[i] === "fence") {
      if (!open) blocks.push([]);
      open = !open;
    } else if (roles[i] === "code") {
      blocks[blocks.length - 1]!.push(lines[i]!);
    }
  }
  return blocks;
}

/** One block holding a line with the command and another non-empty line beside it. */
function showsTestOutput(body: string, command: string): boolean {
  return fencedContents(body).some(block => {
    const at = block.findIndex(line => line.includes(command));
    return at !== -1 && block.some((line, i) => i !== at && line.trim() !== "");
  });
}

const RULES: readonly PrePrEvidenceRule[] = [
  {
    criterion: "CRC-A1",
    missing: pr =>
      showsTestOutput(pr.body, pr.testCommand)
        ? null
        : `no fenced block holds the test command \`${pr.testCommand}\` and its output. Paste the command ` +
          `you ran and what it printed into one fenced block (ADR-033 decision 3).`,
  },
];

/**
 * Every artefact the body is missing, each starting with the prefix and naming
 * its criterion. Empty for a pull request that owes no closing reference, and
 * for one whose files are all under `docs/adr/`, because an ADR shows its dry
 * run instead (decision 3). No files is not an exemption.
 */
export function prePrEvidenceViolations(pr: PrePrEvidenceInput): string[] {
  if (owesNoClosingReference(pr.changedPaths, pr.author)) return [];
  if (pr.changedPaths.length > 0 && pr.changedPaths.every(p => p.startsWith("docs/adr/"))) return [];
  return RULES.flatMap(rule => {
    const missing = rule.missing(pr);
    return missing === null ? [] : [`${PRE_PR_EVIDENCE_PREFIX} ${rule.criterion} not shown: ${missing}`];
  });
}
