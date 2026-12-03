/**
 * #3453 (follow-up of #3224): an issue a workflow files with the job's own
 * GITHUB_TOKEN starts no workflow, so `board-intake.yml` never runs for it and
 * it is on no board until something adds it. #3202 (adr-accepted) and #3224
 * (criterion-label) each added a membership step after the filing; this pins
 * the property across every committed workflow, so a third filer cannot be
 * added without one, and a filing step added to `specs-placed.yml` (which
 * files nothing today: `plan-spec` makes milestones, `plan-issues --place`
 * only moves issues) is refused until it has one too.
 *
 * What this pins, and what it does not: a text census of the committed
 * workflows' `run:` text. It sees the named filers (`plan-issues --decompose`,
 * `criterion-successor`, `gh issue create`) and a membership step by its
 * command and token. It does not see a filer that creates issues from a script,
 * a variable write flag or `gh api`; and it pins that a membership step exists,
 * not that it ran (adr-accepted.yml warns and exits 0 when board.id is absent).
 * The fix at the producer is recorded as a follow-up on PR #3456.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const WORKFLOWS = join(import.meta.dir, "..", ".github", "workflows");

type Step = { name?: string; run?: string; env?: Record<string, string> };

/** Drop a trailing shell comment: `#` after whitespace (or at the start), followed by space or end, outside quotes. */
function stripComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === "\\" && quote === '"') i++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "#" && line.slice(0, i).trim() === "") return line.slice(0, i); // a line opening with # is all comment
    if (c === "#" && /\s/.test(line[i - 1] ?? "") && (i + 1 === line.length || /\s/.test(line[i + 1]))) return line.slice(0, i);
  }
  return line;
}

/** A step's commands: shell comments (whole-line and trailing) dropped, continuations joined (a commented-out command runs nothing). */
function commandText(step: Step): string {
  // Strip comments first (a comment ending in a backslash does not continue), then join continuations.
  const lines = String(step.run ?? "").split("\n").map(l => stripComment(l));
  return lines.join("\n").replace(/\\\n/g, " ");
}

/** A step that writes new issues: a decomposition or successor filing with `--write`, or `gh issue create`. */
function isFilingStep(step: Step): boolean {
  // A backslash-continued command is one command: join its lines first.
  const run = commandText(step);
  if (/\bgh issue create\b/.test(run)) return true;
  return run.split("\n").some(line => /--write\b/.test(line) && (/\bcriterion-successor\b/.test(line) || (/\bplan-issues\b/.test(line) && /--decompose\b/.test(line))));
}

/** A step that puts issues on the board under the board's token: board-init --write, or the add mutation. */
function isMembershipStep(step: Step): boolean {
  const run = commandText(step);
  // Exactly the board secret: a `|| secrets.GITHUB_TOKEN` fallback cannot write a project.
  const holdsBoardToken = /^\$\{\{\s*secrets\.RUNGATE_PROJECT_TOKEN\s*\}\}$/.test(String(step.env?.GITHUB_TOKEN ?? "").trim());
  // The mutation call itself, not a name that survives in an error message.
  return holdsBoardToken && (/\bboard-init\b[^\n]*--write\b/.test(run) || /\baddProjectV2ItemById\(input:/.test(run));
}

/** Every filing step with no membership step after it, as "<file>: <step name>". */
function unmemberedFilings(jobs: Record<string, { steps?: Step[] }>, file: string): string[] {
  const out: string[] = [];
  for (const job of Object.values(jobs ?? {})) {
    const steps = job.steps ?? [];
    steps.forEach((s, i) => {
      if (isFilingStep(s) && !steps.slice(i + 1).some(isMembershipStep)) out.push(`${file}: ${s.name ?? `step ${i}`}`);
    });
  }
  return out;
}

const files = readdirSync(WORKFLOWS).filter(f => /\.ya?ml$/.test(f)).sort();
const parsed = files.map(f => ({ file: f, doc: Bun.YAML.parse(readFileSync(join(WORKFLOWS, f), "utf-8")) as any }));

describe("#3453: every workflow step this census recognises as a filer (named rungate write commands, gh issue create) has a board-membership step after it", () => {
  test("the census finds the filers it is meant to guard (not vacuous)", () => {
    const filers = parsed.filter(p => Object.values(p.doc.jobs ?? {}).some((j: any) => (j.steps ?? []).some(isFilingStep))).map(p => p.file);
    expect(filers).toContain("adr-accepted.yml");
    expect(filers).toContain("criterion-label.yml");
  });

  test("no committed workflow step the census recognises as a filer lacks a membership step after it", () => {
    const bad = parsed.flatMap(p => unmemberedFilings(p.doc.jobs, p.file));
    expect(bad, `filed issues reach no board: ${bad.join("; ")}`).toEqual([]);
  });

  test("the check can fail: a filing step with no membership step after it, or one placed before it, is named", () => {
    const filing: Step = { name: "file", run: "bunx rungate@1 plan-issues --decompose x --repo r --write" };
    const member: Step = { name: "add", run: "bunx rungate@1 board-init --repo r --write", env: { GITHUB_TOKEN: "${{ secrets.RUNGATE_PROJECT_TOKEN }}" } };
    expect(unmemberedFilings({ j: { steps: [filing] } }, "w.yml")).toEqual(["w.yml: file"]);
    // a continued line and a flag order the first regex missed are still filings
    const continued: Step = { name: "cont", run: "bunx rungate@1 plan-issues --repo r --write \\\n  --decompose x" };
    expect(unmemberedFilings({ j: { steps: [continued] } }, "w.yml")).toEqual(["w.yml: cont"]);
    expect(unmemberedFilings({ j: { steps: [member, filing] } }, "w.yml")).toEqual(["w.yml: file"]);
    expect(unmemberedFilings({ j: { steps: [filing, member] } }, "w.yml")).toEqual([]);
    // a continued board-init, a stubbed add whose error text keeps the name, and a fallback token
    const contMember: Step = { ...member, run: "bunx rungate@1 board-init --repo r \\\n  --write" };
    expect(unmemberedFilings({ j: { steps: [filing, contMember] } }, "w.yml")).toEqual([]);
    const stub: Step = { ...member, run: 'item="stub"; echo "addProjectV2ItemById gave no item"' };
    expect(unmemberedFilings({ j: { steps: [filing, stub] } }, "w.yml")).toEqual(["w.yml: file"]);
    const fallback: Step = { ...member, env: { GITHUB_TOKEN: "${{ secrets.RUNGATE_PROJECT_TOKEN || secrets.GITHUB_TOKEN }}" } };
    expect(unmemberedFilings({ j: { steps: [filing, fallback] } }, "w.yml")).toEqual(["w.yml: file"]);
    // a commented-out membership command runs nothing, and a commented-out filing is no filing
    const commented: Step = { ...member, run: "# bunx rungate@1 board-init --repo r --write" };
    expect(unmemberedFilings({ j: { steps: [filing, commented] } }, "w.yml")).toEqual(["w.yml: file"]);
    expect(unmemberedFilings({ j: { steps: [{ name: "c", run: "# bunx rungate@1 plan-issues --decompose x --write" }] } }, "w.yml")).toEqual([]);
    // a comment ending in a backslash does not swallow the command after it; a trailing comment is no command
    const swallow: Step = { name: "sw", run: "  # note \\\n  bunx rungate@1 plan-issues --decompose x --write" };
    expect(unmemberedFilings({ j: { steps: [swallow] } }, "w.yml")).toEqual(["w.yml: sw"]);
    const trailing: Step = { ...member, run: "true # bunx rungate@1 board-init --repo r --write" };
    expect(unmemberedFilings({ j: { steps: [filing, trailing] } }, "w.yml")).toEqual(["w.yml: file"]);
    // an issue reference like #3453 is not a comment: the filing after it is still seen
    const ref: Step = { name: "ref", run: "echo filing for #3453 && gh issue create --title t --body b" };
    expect(unmemberedFilings({ j: { steps: [ref] } }, "w.yml")).toEqual(["w.yml: ref"]);
    // a '#' inside a quoted argument is not a comment: the --write after it is still seen
    const quoted: Step = { name: "q", run: 'bunx rungate@1 plan-issues --decompose "scope # a" --repo r --write' };
    expect(unmemberedFilings({ j: { steps: [quoted] } }, "w.yml")).toEqual(["w.yml: q"]);
    // a line opening with '#bunx ...' is a comment too
    const bare: Step = { ...member, run: "#bunx rungate@1 board-init --repo r --write" };
    expect(unmemberedFilings({ j: { steps: [filing, bare] } }, "w.yml")).toEqual(["w.yml: file"]);
    // an escaped quote inside a double-quoted argument does not close it
    const escaped: Step = { name: "esc", run: 'bunx rungate@1 plan-issues --decompose "x\\" # y" --repo r --write' };
    expect(unmemberedFilings({ j: { steps: [escaped] } }, "w.yml")).toEqual(["w.yml: esc"]);
    // the job's own token cannot write a project
    expect(unmemberedFilings({ j: { steps: [filing, { ...member, env: { GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" } }] } }, "w.yml")).toEqual(["w.yml: file"]);
  });
});
