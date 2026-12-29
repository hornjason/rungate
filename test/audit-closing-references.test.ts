/**
 * The refusal in `scripts/audit-closing-references.ts` is observed, not assumed (#1362).
 *
 * Every negative case runs twice — the real script, and a mutant whose
 * `REFUSE_EXIT` is zeroed — and asserts the real one refuses while the mutant
 * does not. That second assertion is the removal of the non-zero exit,
 * performed and watched, so a case that later passes for an unrelated reason
 * stops being indistinguishable from one that is genuinely caught
 * (`.claude/rules/checks-must-be-able-to-fail.md`).
 *
 * The script has relative imports, so the mutant cannot simply be dropped in
 * a temp directory — it would die on module resolution and a non-zero exit
 * would read as the refusal firing. The mutant therefore rewrites every
 * `../lib/` specifier to an absolute path, and each rewrite is asserted to
 * have applied: an unapplied mutation and a working guard produce the same
 * colour. Since #2921 there are three, not one.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { specCriteriaIn } from "../lib/board-mirror";
import { closingCriteria } from "../lib/closing-reference-audit";
import { adrPlacement, hasDecompositionTable, parseDecompositionPlan, unreadablePlanHeader } from "../lib/issue-decomposition";
import { PRE_PR_EVIDENCE_PREFIX } from "../lib/pre-pr-evidence";

// A version no release cut will carry (#4363); see test/closing-reference-audit.test.ts.
const CUT = "7.7.73";

const SCRIPT = join(import.meta.dir, "..", "scripts", "audit-closing-references.ts");
const LIB_DIR = join(import.meta.dir, "..", "lib");
const LIB = join(LIB_DIR, "closing-reference-audit.ts");
const SRC = readFileSync(SCRIPT, "utf-8");

/**
 * Read the exit code out of the source rather than importing it.
 *
 * The script runs `await main()` at import time — the same property
 * `scripts/audit-issue-closures.ts` documents — so importing the constant
 * executes the audit, reads stdin and calls `process.exit`, which kills the
 * test runner before any case runs. That is not a hypothetical: it is what
 * this file did on its first run.
 */
const REFUSE_EXIT = (() => {
  const m = SRC.match(/^export const REFUSE_EXIT = (\d+);$/m);
  if (!m) throw new Error("REFUSE_EXIT is not declared on its own line; the mutation would be untrustworthy");
  return Number.parseInt(m[1]!, 10);
})();

const scratch = mkdtempSync(join(tmpdir(), "closing-ref-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The real script's source, with the exit constant zeroed. */
function buildMutant(): string {
  const decl = `export const REFUSE_EXIT = ${REFUSE_EXIT};`;
  if (SRC.split(decl).length - 1 !== 1) {
    throw new Error("could not build the mutant: the exit constant is not declared exactly once");
  }
  // Every relative specifier, by pattern: each one left relative would die on
  // module resolution in the scratch directory and read as a refusal.
  const relative = /from "\.\.\/lib\/([^"]+)"/g;
  const specs = [...SRC.matchAll(relative)].map(m => m[1]!);
  if (specs.length === 0) throw new Error("could not build the mutant: no ../lib/ specifier was found to rewrite");
  if ((SRC.match(/from "\.\.?\//g) ?? []).length !== specs.length) {
    throw new Error("could not build the mutant: a relative import outside ../lib/ would not be rewritten");
  }
  const out = SRC.replace(decl, "export const REFUSE_EXIT = 0;").replace(relative, (_m, p: string) => `from ${JSON.stringify(join(LIB_DIR, `${p}.ts`))}`);
  if (out.includes(decl) || relative.test(out)) {
    throw new Error("could not build the mutant: a substitution did not apply");
  }
  const path = join(scratch, "mutant.ts");
  writeFileSync(path, out);
  return path;
}

/** The repository every fixture below belongs to, unless a case says otherwise. */
const THIS_REPO = "hornjason/rungate";

/** An issue body that names a criterion, so step 4's second half is met. */
const SERVES = "## Criteria this serves\n\nSC-2737\n";

/**
 * `gh`'s node shape: repository.owner.login + repository.name, and — since
 * SC-2737 — the issue body on the same node, from the workflow's one query.
 * Since #2061 the title too: `criterionAnswer` reads both.
 */
function closes(
  number: number,
  nameWithOwner: string = THIS_REPO,
  body: string = SERVES,
  title: string = "An issue",
) {
  const [login, name] = nameWithOwner.split("/");
  return { number, title, body, repository: { name, owner: { login } } };
}

/** An ordinary diff: one file that is not a session record. */
const CODE = [{ path: "lib/x.ts" }];

/**
 * GitHub's GraphQL `author` node for a person. The default for every case,
 * which were all written about pull requests a person opened (SC-2827).
 */
const HUMAN = { login: "a-person", __typename: "User" };

/** The same node for the update bot: GraphQL drops REST's `[bot]` suffix. */
const RENOVATE = { login: "renovate", __typename: "Bot" };

/** The switch, on, exactly as the repository variable is spelled. */
const ON = { RUNGATE_REQUIRE_CLOSING_REF: "true" };

/**
 * The workflow sends `closingIssuesTotal` beside the nodes. A payload that
 * leaves it out gets the honest value (the node count) here, so each case
 * keeps testing what it names; the one case about an ABSENT total passes
 * `RAW` so nothing is filled in.
 */
/** ADR-053: the section a body needs so a missing review does not refuse it. */
const REVIEW_SECTION = "\n\n## Pre-PR review\n\nNothing to fix.\n";
const RAW = Symbol("raw");
function withTotal(payload: string): string {
  try {
    const p = JSON.parse(payload);
    if (p && Array.isArray(p.closingIssuesReferences)) {
      // #1979: the commits the merge would carry, honest-empty unless a case
      // supplies them, so every case keeps testing what it names.
      const commits = Array.isArray(p.commits) ? p.commits : [];
      return JSON.stringify({
        closingIssuesTotal: p.closingIssuesReferences.length,
        commitsTotal: commits.length,
        // SC-2827: who opened it, a person unless a case says otherwise.
        author: HUMAN,
        // #3888: an ordinary title; the one case about an ABSENT title uses RAW.
        title: "fix: a thing",
        // #4134: a branch that names no issue, so the stray reading is not
        // taken unless a case supplies `headRefName`; the case about an ABSENT
        // one uses RAW.
        headRefName: "chore/no-issue-branch",
        // #2921: the changed-file total, honest by the same rule.
        ...(Array.isArray(p.files) ? { filesTotal: p.files.length } : {}),
        ...p,
        commits,
        // ADR-053: a missing review section refuses, so every case carries one unless it is about
        // that section and says `bareReview`; the flag is not part of the payload.
        bareReview: undefined,
        ...(typeof p.body === "string" && p.bareReview !== true ? { body: `${p.body}${REVIEW_SECTION}` } : {}),
      });
    }
  } catch {
    // Not JSON: a case about an unparseable payload, passed through untouched.
  }
  return payload;
}

function run(
  script: string,
  payload: string | { [RAW]: string },
  repo: string | null = THIS_REPO,
  env: Record<string, string> = {},
  cwd: string = join(import.meta.dir, ".."),
  extraArgs: string[] = [],
): { code: number; err: string; out: string } {
  const file = join(scratch, "payload.json");
  writeFileSync(file, typeof payload === "string" ? withTotal(payload) : payload[RAW]);
  const argv = repo === null ? [script, "--fixture", file] : [script, "--fixture", file, "--repo", repo];
  argv.push(...extraArgs);
  // The ambient switch and run id are stripped, so a developer or a CI job
  // that has either set cannot change what a case observes.
  const base = { ...process.env };
  delete base.RUNGATE_REQUIRE_CLOSING_REF;
  delete base.GITHUB_RUN_ID;
  // stderr is kept on a zero exit too (review of #2945): a mutant whose
  // REFUSE_EXIT is zeroed still prints the refusal it reached, and that print is
  // the only thing that tells it apart from a check that never fired.
  const r = spawnSync(process.execPath, argv, { encoding: "utf-8", env: { ...base, ...env }, cwd });
  return { code: r.status ?? -1, err: String(r.stderr ?? ""), out: String(r.stdout ?? "") };
}

/**
 * A checkout: one ticked spec, so the criteria sweep reads, and the ADRs given.
 * A case whose result a proposed ADR could change runs here, not in the real
 * tree: every ADR draft pull request puts one there (#3172).
 */
function checkout(adrs: Record<string, string>): string {
  const root = mkdtempSync(join(scratch, "sc2820-"));
  mkdirSync(join(root, "specs"), { recursive: true });
  writeFileSync(join(root, "specs", "S-SPEC.md"), "# S\n\n## Success Criteria\n\n- [x] SC-2737: a criterion\n  proved-by: test/x.test.ts\n");
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  for (const [name, text] of Object.entries(adrs)) writeFileSync(join(root, "docs", "adr", name), text);
  return root;
}

// PR #1208's real shape: the keyword and the number inside a code span, and
// GitHub recording no link at all.
const BACKTICKED = "Fixes #1157".replace(/^/, "`").replace(/$/, "`");
const DEFECTIVE = JSON.stringify({
  number: 1208,
  body: `${BACKTICKED}\n`,
  closingIssuesReferences: [],
  files: CODE,
});

// The same contradiction one issue over, and the state the script used to
// pass clean: a live link to #1362 AND a suppressed closing keyword for a
// DIFFERENT issue. #777 never closes, so it becomes an open issue carrying a
// merged pull request — the exact population this script was written to find.
// The early return on `linked.length > 0` meant the body was never read.
const LINKED_PLUS_INERT = JSON.stringify({
  number: 1376,
  body: `Fixes #1362\n\n${"Fixes #777".replace(/^/, "`").replace(/$/, "`")}\n`,
  closingIssuesReferences: [closes(1362)],
  files: CODE,
});

// #4371, fleetglass PR #783's shape: a test log pasted into a fenced block holds
// `Fixes #42`, and the body also carries a live `Fixes #630` GitHub did record.
const FENCE = "```";
const FENCED_BESIDE_LIVE = JSON.stringify({
  number: 783,
  body: `Fixes #630\n\n${FENCE}\n  Fixes #42\n${FENCE}\n`,
  closingIssuesReferences: [closes(630)],
  files: CODE,
});
// The same line in a code span, beside the same live link: still refused.
const SPAN_BESIDE_LIVE = JSON.stringify({
  number: 783,
  body: "Fixes #630\n\n`Fixes #42`\n",
  closingIssuesReferences: [closes(630)],
  files: CODE,
});
// The same issue quoted twice, the fence first and the span later: the span still
// refuses (review of #4371: the first-seen row must not hide the code span).
const FENCED_THEN_SPAN = JSON.stringify({
  number: 785,
  body: `Fixes #630\n\n${FENCE}\nFixes #42\n${FENCE}\n\nand \`Fixes #42\` again\n`,
  closingIssuesReferences: [closes(630)],
  files: CODE,
});
// A fenced keyword where the only live link is in ANOTHER repository: nothing in
// this repository is linked, so it refuses.
const FENCED_BESIDE_FOREIGN_LINK = JSON.stringify({
  number: 786,
  body: `Fixes other/repo#9\n\n${FENCE}\nFixes #42\n${FENCE}\n`,
  closingIssuesReferences: [closes(9, "other/repo")],
  files: CODE,
});
// A fenced keyword and nothing linked at all: still refused.
const FENCED_NOTHING_LINKED = JSON.stringify({
  number: 784,
  body: `${FENCE}\nFixes #42\n${FENCE}\n`,
  closingIssuesReferences: [],
  files: CODE,
});

/**
 * PR #1903's shape, the one that froze the board: no closing reference and
 * no keyword anywhere. #1950 caught it only because its branch opened with
 * an issue number; under SC-2737 the branch is not read at all.
 */
const DECLARES_NOTHING = JSON.stringify({
  number: 1903,
  body:
    "Produce the three Phase 6 readings the board is missing.\n\n" +
    "Neither new reading resolves an issue number, so `readsIssueRefs` is unchanged.\n",
  closingIssuesReferences: [],
  files: CODE,
});

/** A pull request closing an issue whose body names no criterion. */
const CLOSES_UNNAMED = JSON.stringify({
  number: 1905,
  body: "Fixes #42\n",
  closingIssuesReferences: [closes(42, THIS_REPO, "Something is wrong. No criterion here.\n")],
  files: CODE,
});

describe("the refusal is observed, against a mutant that cannot refuse", () => {
  test("the exit constant is declared exactly once, or no mutation is trustworthy", () => {
    expect(SRC.split(`export const REFUSE_EXIT = ${REFUSE_EXIT};`).length - 1).toBe(1);
    // No other literal exit can bypass it.
    expect(SRC).not.toMatch(/process\.exit\(\s*[1-9]/);
  });

  for (const [name, payload] of [
    ["an inert closing reference", DEFECTIVE],
    ["a linked pull request carrying an inert reference to ANOTHER issue", LINKED_PLUS_INERT],
    ["a code-span keyword beside a live link (#4371)", SPAN_BESIDE_LIVE],
    ["a fenced keyword in a pull request that links nothing (#4371)", FENCED_NOTHING_LINKED],
    ["a fenced then a code-span keyword for one issue beside a live link (#4371)", FENCED_THEN_SPAN],
    ["a fenced keyword when the only link is in another repository (#4371)", FENCED_BESIDE_FOREIGN_LINK],
    // SC-2737, with the switch on.
    ["a pull request that closes no issue", DECLARES_NOTHING],
    ["a pull request closing an issue that names no criterion", CLOSES_UNNAMED],
    [
      "a payload with no files key",
      JSON.stringify({ number: 6, body: "Fixes #9", closingIssuesReferences: [closes(9)] }),
    ],
    [
      "a linked issue node with no body",
      JSON.stringify({
        number: 7,
        body: "Fixes #9",
        closingIssuesReferences: [{ number: 9, repository: { name: "rungate", owner: { login: "hornjason" } } }],
        files: CODE,
      }),
    ],
    ["a payload with no closingIssuesReferences key", JSON.stringify({ number: 1, body: "x", files: CODE })],
    ["a payload that is not JSON", "not json at all"],
    ["an empty payload", ""],
  ] as const) {
    test(`${name} refuses, and the mutant does not`, () => {
      const real = run(SCRIPT, payload, THIS_REPO, ON);
      expect(real.code, `real script should refuse on: ${name}`).toBe(REFUSE_EXIT);
      expect(real.err).toContain("CLOSING-REFERENCE REFUSED");
      const mutant = run(buildMutant(), payload, THIS_REPO, ON);
      expect(mutant.code, `mutant should NOT refuse on: ${name}`).toBe(0);
      // Review of #2945: the mutant prints the refusal it reached, which a
      // check that never fired does not.
      expect(mutant.err, `mutant should reach the refusal on: ${name}`).toContain("CLOSING-REFERENCE REFUSED");
    });
  }
});

describe("what it deliberately lets through", () => {
  test("a pull request that links an issue naming a criterion passes", () => {
    const r = run(
      SCRIPT,
      JSON.stringify({ number: 2, body: "Fixes #9", closingIssuesReferences: [closes(9)], files: CODE }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("links 1 issue");
  });

  test("an inert reference to an issue that IS linked passes", () => {
    // The row that keeps the widened check narrow. #9 closes on the live
    // reference whatever the code span says, so firing here would be a
    // false positive — and it is the one the cheapest version of this fix
    // produces, because "scan the body whenever there are inert refs" and
    // "scan the body for inert refs NOT already linked" differ only here.
    const body = "Fixes #9\n\nsee also `Fixes #9` in the old description.\n";
    const r = run(
      SCRIPT,
      JSON.stringify({ number: 5, body, closingIssuesReferences: [closes(9)], files: CODE }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("links 1 issue");
  });

  test("#4371: a fenced keyword beside a live link warns, naming the keyword and the issue, and passes", () => {
    const r = run(SCRIPT, FENCED_BESIDE_LIVE, THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("::warning title=Closing keyword in a fenced block::");
    expect(r.out).toContain("Fixes #42");
    expect(r.out).toContain("issue #42");
    expect(r.out).toContain("so this warns and does not refuse");
    expect(r.out).toContain("links 1 issue");
  });

  test("#4371: a mutant that drops the fenced-block condition refuses the fenced-beside-live case again", () => {
    // The mutant keeps the real exit code, so a refusal is observable.
    const mutated = readFileSync(buildMutant(), "utf-8")
      .replace("export const REFUSE_EXIT = 0;", `export const REFUSE_EXIT = ${REFUSE_EXIT};`)
      .replace('r.reason === "fenced-block"', "false");
    expect(mutated).not.toContain('r.reason === "fenced-block"');
    const path = join(scratch, "mutant-no-fenced-condition.ts");
    writeFileSync(path, mutated);
    const r = run(path, FENCED_BESIDE_LIVE, THIS_REPO, ON);
    expect(r.code, "with the condition dropped, every inert keyword refuses again").toBe(REFUSE_EXIT);
    expect(r.err).toContain("CLOSING-REFERENCE REFUSED");
  });

  test("#4371: each refusal says which case applied", () => {
    const span = run(SCRIPT, SPAN_BESIDE_LIVE, THIS_REPO, ON);
    expect(span.code, span.err).toBe(REFUSE_EXIT);
    expect(span.err).toContain("Case: a closing keyword inside a code span.");
    const fenced = run(SCRIPT, FENCED_NOTHING_LINKED, THIS_REPO, ON);
    expect(fenced.code, fenced.err).toBe(REFUSE_EXIT);
    expect(fenced.err).toContain("Case: a closing keyword inside a fenced block, and the pull request links no issue in this repository");
    const both = run(SCRIPT, FENCED_THEN_SPAN, THIS_REPO, ON);
    expect(both.code, both.err).toBe(REFUSE_EXIT);
    expect(both.err).toContain("inside a code-span");
    expect(both.err).toContain("Case: a closing keyword inside a code span.");
  });

  test("#3227: the refusal for a linked PR names the linked issue, not an empty set", () => {
    const r = run(SCRIPT, LINKED_PLUS_INERT, THIS_REPO, ON);
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain("links #1362");
    expect(r.err).toContain("#777");
    expect(r.err).not.toContain("has no closingIssuesReferences");
    // And the empty case keeps its sentence, end to end.
    const empty = run(SCRIPT, DEFECTIVE, THIS_REPO, ON);
    expect(empty.err).toContain("has no closingIssuesReferences");
  });

  test("with the switch off, a mention or a negation is reported, not refused", () => {
    // The 23-of-24 case and the denial case. Off, nothing new blocks: the
    // reading is an annotation, so turning the variable on is the only step
    // that changes what merges.
    for (const body of [
      "This is the same class as #1204, and #1286 is open about the writer.\n",
      "Fixes nothing on its own — leaving #713 open deliberately.\n",
    ]) {
      const r = run(SCRIPT, JSON.stringify({ number: 3, body, closingIssuesReferences: [], files: CODE }));
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("::warning");
      expect(r.out).toContain("NOT ENFORCED");
    }
  });
});

/**
 * SC-2737: a pull request closes an issue that names a criterion.
 *
 * Each case fixes everything but one variable, so a change that simply
 * refused more, or less, cannot turn one green for the wrong reason.
 */
describe("SC-2737: every pull request closes an issue that names a criterion", () => {
  const payload = (files: { path: string }[], refs: unknown[] = [], number = 20) =>
    JSON.stringify({ number, body: "Some change.\n", closingIssuesReferences: refs, files });

  test("a diff of only session-record files closes nothing and passes", () => {
    for (const files of [
      [{ path: "project-state.json" }],
      [{ path: "project-state.json" }, { path: "PROJECT-STATE.md" }, { path: "SUCCESS.md" }],
    ]) {
      const r = run(SCRIPT, payload(files), THIS_REPO, ON);
      expect(r.code, `${JSON.stringify(files)}: ${r.err}`).toBe(0);
    }
  });

  test("ONE more file in the diff and the same pull request owes a reference", () => {
    // The bypass the AI review of #1989 found in the branch rule, closed:
    // the exemption cannot be borrowed by a pull request that also changes
    // something else.
    const r = run(SCRIPT, payload([{ path: "project-state.json" }, { path: "lib/x.ts" }]), THIS_REPO, ON);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("closes no issue");
  });

  test("a session-record file NAME outside the root is not a session record", () => {
    const r = run(SCRIPT, payload([{ path: "docs/SUCCESS.md" }]), THIS_REPO, ON);
    expect(r.code).toBe(REFUSE_EXIT);
  });

  test("the branch name is never read — a branch naming no issue still owes one", () => {
    // #1950 let these through: `rg/state-session-90`, `docs/readme`. The
    // field is not even in the payload any more; it is passed here to show
    // that supplying it changes nothing.
    const r = run(
      SCRIPT,
      JSON.stringify({
        number: 21,
        body: "Docs pass.\n",
        closingIssuesReferences: [],
        files: CODE,
        headRefName: "docs/readme",
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code).toBe(REFUSE_EXIT);
  });

  test("an issue saying it serves no criterion satisfies the second half", () => {
    const r = run(
      SCRIPT,
      payload(CODE, [closes(42, THIS_REPO, "Cleanup. This serves no criterion.\n")]),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
  });

  test("the unnamed-criterion refusal names the issue and prints the one rerun command", () => {
    const r = run(SCRIPT, CLOSES_UNNAMED, THIS_REPO, { ...ON, GITHUB_RUN_ID: "4242" });
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("#42");
    expect(r.err).toContain(`gh run rerun 4242 --repo ${THIS_REPO}`);
  });

  test("the switch is read exactly: only the string true refuses", () => {
    for (const value of ["TRUE", "1", "yes", "true ", ""]) {
      const r = run(SCRIPT, DECLARES_NOTHING, THIS_REPO, { RUNGATE_REQUIRE_CLOSING_REF: value });
      expect(r.code, `"${value}" must not turn the refusal on`).toBe(0);
      expect(r.out).toContain("NOT ENFORCED");
    }
    expect(run(SCRIPT, DECLARES_NOTHING, THIS_REPO, ON).code).toBe(REFUSE_EXIT);
  });

  test("a CROSS-REPOSITORY closing reference does not count as closing an issue here", () => {
    // ai-review round 2 of #1978, and the same class `declaredClosingIn` was
    // added for in round 5 of #1974. `Fixes other-org/other-repo#9` is
    // documented GitHub syntax and lands a node numbered 9 here.
    const r = run(
      SCRIPT,
      JSON.stringify({
        number: 11,
        body: "Fixes other-org/other-repo#9\n",
        closingIssuesReferences: [closes(9, "other-org/other-repo")],
        files: CODE,
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err, "the raw field is NOT empty — one reference was recorded").not.toContain(
      "closingIssuesReferences is empty",
    );
    expect(r.err).toContain("none of the 1 closing reference(s)");
  });

  test("a SAME-NUMBER issue in another repository cannot lend this one its body", () => {
    // AI review of #2003. `Fixes #9` here names no criterion; another
    // repository's #9 does. Matching bodies by bare number let the foreign
    // body pass the check for this repository's issue.
    const r = run(
      SCRIPT,
      JSON.stringify({
        number: 22,
        body: "Fixes #9\n\nFixes other-org/other-repo#9\n",
        closingIssuesReferences: [
          closes(9, THIS_REPO, "No criterion here.\n"),
          closes(9, "other-org/other-repo", "SC-9999, somebody else's.\n"),
        ],
        files: CODE,
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("#9, whose title and body name neither");
  });

  test("the control — the foreign node listed FIRST still cannot lend its body", () => {
    // Order is the one variable changed: a last-write-wins map would pass
    // the case above by luck and fail this one.
    const r = run(
      SCRIPT,
      JSON.stringify({
        number: 23,
        body: "Fixes other-org/other-repo#9\n\nFixes #9\n",
        closingIssuesReferences: [
          closes(9, "other-org/other-repo", "SC-9999, somebody else's.\n"),
          closes(9, THIS_REPO, "No criterion here.\n"),
        ],
        files: CODE,
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.out).toBe(REFUSE_EXIT);
  });

  test("a closed-issue list GitHub cut short is UNMEASURED, not clean", () => {
    // AI review of #2003. The fetched issues all name a criterion; the one
    // past the page might not.
    const base = { number: 24, body: "Fixes #9\n", closingIssuesReferences: [closes(9)], files: CODE };
    const short = run(SCRIPT, JSON.stringify({ ...base, closingIssuesTotal: 2 }), THIS_REPO, ON);
    expect(short.code).toBe(REFUSE_EXIT);
    expect(short.err).toContain("UNMEASURED");
    // The control: the same payload whose total matches what was fetched.
    const whole = run(SCRIPT, JSON.stringify({ ...base, closingIssuesTotal: 1 }), THIS_REPO, ON);
    expect(whole.code, whole.err).toBe(0);
  });

  test("an ABSENT total is UNMEASURED, and the mutant does not refuse", () => {
    // AI review of #2003, round 2: every other field refuses when absent,
    // and this one was skipped silently.
    const payload = {
      [RAW]: JSON.stringify({ number: 25, body: "Fixes #9\n", closingIssuesReferences: [closes(9)], files: CODE }),
    };
    const real = run(SCRIPT, payload, THIS_REPO, ON);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("no closingIssuesTotal");
    {
      const mutant = run(buildMutant(), payload, THIS_REPO, ON);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("no --repo is UNMEASURED, not a clean pull request", () => {
    const r = run(
      SCRIPT,
      JSON.stringify({ number: 13, body: "Fixes #9\n", closingIssuesReferences: [closes(9)], files: CODE }),
      null,
      ON,
    );
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("UNMEASURED");
  });

  test("the gh node shape this filter reads is pinned to a real gh payload", () => {
    // ai-review round 4 of #1978. Everything above builds its nodes with the
    // local `closes()` helper, so the suite and the code agreed with each
    // other about a shape neither of them had checked against `gh`.
    //
    // CAPTURED VERBATIM, not hand-written: the output of
    //   gh pr view 1971 --repo hornjason/rungate --json closingIssuesReferences
    // taken 2026-11-11. An unrelated pull request, deliberately — a fixture
    // taken from this one would move with it. The GraphQL query the workflow
    // runs returns the same repository.name / repository.owner.login paths.
    const live = JSON.parse(
      '{"closingIssuesReferences":[{"id":"I_kwDOUe1c0M8AAAABeDH43Q","number":1962,' +
        '"repository":{"id":"R_kgDOUe1c0A","name":"rungate","owner":{"id":"MDQ6VXNlcjI2NTI5ODAw",' +
        '"login":"hornjason"}},"url":"https://github.com/hornjason/rungate/issues/1962"}]}',
    );
    const mine = closes(1962);
    const node = live.closingIssuesReferences[0];
    expect(typeof node.repository?.name).toBe(typeof mine.repository.name);
    expect(typeof node.repository?.owner?.login).toBe(typeof mine.repository.owner.login);

    // And the end-to-end reading, through the real script, with the title and
    // body the workflow's query adds to each node (#2061 added the title).
    const r = run(
      SCRIPT,
      JSON.stringify({
        number: 1971,
        body: "Fixes #1962\n",
        closingIssuesReferences: [{ ...node, title: "An issue", body: SERVES }],
        files: CODE,
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out, "a live gh payload must be CREDITED, not filtered to nothing").toContain(
      "links 1 issue",
    );
  });

  test("#3888: a payload with no title is refused UNMEASURED, and a present one passes", () => {
    const nodes = [{ ...closes(1962), title: "An issue", body: SERVES }];
    const base = {
      headRefName: "chore/no-issue-branch",
      number: 1971,
      body: `Fixes #1962\n${REVIEW_SECTION}`,
      closingIssuesReferences: nodes,
      closingIssuesTotal: 1,
      commits: [],
      commitsTotal: 0,
      author: HUMAN,
      files: CODE,
      filesTotal: CODE.length,
    };
    const without = run(SCRIPT, { [RAW]: JSON.stringify(base) }, THIS_REPO, ON);
    expect(without.code, without.err).not.toBe(0);
    expect(without.err).toContain("carries no title string");
    const withTitle = run(SCRIPT, { [RAW]: JSON.stringify({ ...base, title: "fix: a thing" }) }, THIS_REPO, ON);
    expect(withTitle.code, withTitle.err).toBe(0);
  });

  test("the message may only name values the function was given", () => {
    // THE CLASS, not the instance. Rounds 1 and 3 of #1978 were the same
    // defect in two different clauses, repaired one at a time. The message
    // is handed one object, so every substitution must come off it.
    const lib = readFileSync(LIB, "utf-8");
    const start = lib.indexOf("export function closingRequirementMessage");
    expect(start, "closingRequirementMessage is gone or renamed").toBeGreaterThan(-1);
    const body = lib.slice(start, lib.indexOf("\n}", start));
    const substitutions = [...body.matchAll(/\$\{([^}]+)\}/g)].map(x => x[1]!.trim());
    expect(substitutions.length, "no interpolation left — this guard would be vacuous").toBeGreaterThan(2);
    const foreign = substitutions.filter(
      s => !/^(f\.\w+|f\.issues\.join\(", #"\)|prNumber|NAMES_NONE)$/.test(s),
    );
    expect(
      foreign,
      "closingRequirementMessage interpolated something that is not `prNumber`, a field of `f`, " +
        "or the declaration constant. Carry it on ClosingRequirementFailure instead.",
    ).toEqual([]);
  });

  test("the workflow fetches files and issue bodies, re-runs on edit, and reads the switch", () => {
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "closing-references.yml"), "utf-8");
    expect(yml).toMatch(/types:\s*\[[^\]]*\bedited\b[^\]]*\]/);
    // #2921: with the total and each change type, for the SC-2820 refusal.
    expect(yml).toContain("files(first: 100, after: $endCursor) {");
    expect(yml).toContain("totalCount pageInfo { hasNextPage endCursor } nodes { path changeType } }");
    expect(yml).toContain("filesTotal: .files.totalCount");
    expect(yml).toMatch(/closingIssuesReferences\(first: \d+\) \{ totalCount\s*nodes \{ number title body /);
    expect(yml).toContain("closingIssuesTotal: .closingIssuesReferences.totalCount");
    // SC-2827: who opened it, forwarded as GitHub's node.
    expect(yml).toContain("number title body author { login __typename }");
    expect(yml).toContain("{number, title, body, author, files:");
    expect(yml).toContain("RUNGATE_REQUIRE_CLOSING_REF: ${{ vars.RUNGATE_REQUIRE_CLOSING_REF }}");
    // #2045: generated, so it calls the published CLI rather than a script
    // path a consumer does not have.
    const invokeLine = yml.split("\n").find(l => /\bbunx rungate@\S+ audit-closing-references\b/.test(l));
    expect(invokeLine, "closing-references.yml no longer invokes the published audit-closing-references").toBeDefined();
    expect(invokeLine).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(yml, "a generated workflow runs a repository script").not.toMatch(/\bbun scripts\//);
  });
});

/**
 * #2061 (SC-2737): the closing check asks "has this issue answered the
 * criterion question" through `criterionAnswer`, the one decider the
 * `needs-criterion` label and the `criteria-named` reading already use.
 *
 * Its own copy disagreed with them three ways, each measured against the
 * last 400 issues on 2026-11-13: it accepted any `SC-<digits>`, so the 37
 * open payload issues naming `CRC-…` criteria were refused a closing PR while
 * the board counted them answered; it accepted a NONEXISTENT `SC-` id; and it
 * read "serves no criterion" in any case, in the body only. Every case below
 * fails against that copy.
 */
describe("#2061: the closing check and the board answer the criterion question the same way", () => {
  const payload = (refs: unknown[], files: unknown[] = CODE) =>
    JSON.stringify({ number: 2061, body: "Some change.\n", closingIssuesReferences: refs, files });

  test("an issue naming a payload criterion (not SC-<N>) satisfies the second half", () => {
    // A TICKED payload criterion, so this case is about the criterion
    // question alone; #2005's tick requirement has its own block below.
    const r = run(SCRIPT, payload([closes(42, THIS_REPO, "## Criteria this serves\n\nCRC-A5\n")]), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("closing references OK");
  });

  test("an SC id no spec states does not, and the mutant does not refuse it", () => {
    const p = payload([closes(42, THIS_REPO, "## Criteria this serves\n\nSC-9998\n")]);
    const real = run(SCRIPT, p, THIS_REPO, ON);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("#42, whose title and body name neither");
    {
      const mutant = run(buildMutant(), p, THIS_REPO, ON);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("the declaration in the TITLE answers it, as it does for the label", () => {
    const r = run(
      SCRIPT,
      payload([closes(42, THIS_REPO, "Tidy the helper.\n", "Rename a helper — serves no criterion")]),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
  });

  test("the declaration is the exact words in any letter case: a capitalised one answers, a doubled space is refused, exactly as the label reads it", () => {
    const cap = run(SCRIPT, payload([closes(42, THIS_REPO, "Cleanup. Serves no criterion.\n")]), THIS_REPO, ON);
    expect(cap.code, cap.err).toBe(0);
    const r = run(SCRIPT, payload([closes(42, THIS_REPO, "Cleanup. Serves  no criterion.\n")]), THIS_REPO, ON);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err, "the refusal must print the exact words to write").toContain('"serves no criterion"');
  });

  test("a node with no title is UNMEASURED, not an issue that declared nothing", () => {
    const node = { number: 42, body: SERVES, repository: { name: "rungate", owner: { login: "hornjason" } } };
    const real = run(SCRIPT, payload([node]), THIS_REPO, ON);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("carries no title");
    {
      const mutant = run(buildMutant(), payload([node]), THIS_REPO, ON);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("a spec sweep that cannot be taken is UNMEASURED, and the mutant does not refuse", () => {
    // `scratch` has no specs/, so no criterion id can be read from it. Read as
    // "no ids", every issue that names one would be refused for naming none.
    const p = payload([closes(42)]);
    const real = run(SCRIPT, p, THIS_REPO, ON, scratch);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("spec sweep");
    expect(real.err).toContain("UNMEASURED");
    {
      const mutant = run(buildMutant(), p, THIS_REPO, ON, scratch);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
    // The control: a session-record-only diff owes no criterion, so the same
    // unreadable tree does not stop it.
    const record = run(SCRIPT, payload([], [{ path: "project-state.json" }]), THIS_REPO, ON, scratch);
    expect(record.code, record.err).toBe(0);
  });
});

/**
 * #2005: a pull request that closes a criterion's issue ticks the criterion,
 * or says it does not complete it.
 *
 * Twice in three days a merge closed the last open issue naming an engine
 * criterion while the criterion stayed unticked: #2003 closing #1998 (SC-2737)
 * and #2094 closing #1964 (SC-2753). `criterion-coverage` then read short on
 * main, every open pull request's CI went red on the stage proof, and the only
 * repair was reopening the issue by hand. Neither merge's own CI could see it,
 * because the reading takes the spec from main. This check reads the spec from
 * the pull request's own tree, before the merge.
 */
describe("#2005: closing a criterion's issue ticks the criterion, or says it does not complete it", () => {
  const roots: string[] = [];
  afterAll(() => roots.forEach(r => rmSync(r, { recursive: true, force: true })));

  /** A checkout whose one spec states SC-9101, ticked or not. */
  const tree = (ticked: boolean): string => {
    const root = mkdtempSync(join(tmpdir(), "closing-tick-"));
    roots.push(root);
    mkdirSync(join(root, "specs"));
    writeFileSync(
      join(root, "specs", "FIXTURE-SPEC.md"),
      `# Fixture\n\n- [${ticked ? "x" : " "}] SC-9101: the fixture criterion\n- [x] SC-9102: a ticked neighbour\n`,
    );
    return root;
  };
  const payload = (body: string, issueBody = "## Criteria this serves\n\nSC-9101\n") =>
    JSON.stringify({ number: 2005, body, closingIssuesReferences: [closes(77, THIS_REPO, issueBody)], files: CODE });

  test("closing an issue whose criterion is unticked in this tree is refused, by name", () => {
    const root = tree(false);
    const real = run(SCRIPT, payload("Fixes #77\n"), THIS_REPO, ON, root);
    expect(real.code, real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain("#77");
    expect(real.err).toContain("SC-9101");
    expect(real.err, "the refusal must print the exact words that excuse it").toContain("does not complete SC-9101");
    {
      const mutant = run(buildMutant(), payload("Fixes #77\n"), THIS_REPO, ON, root);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("the same pull request with the criterion ticked passes", () => {
    const r = run(SCRIPT, payload("Fixes #77\n"), THIS_REPO, ON, tree(true));
    expect(r.code, r.err).toBe(0);
  });

  test("saying it does not complete the criterion passes, for that criterion only", () => {
    const root = tree(false);
    const said = run(SCRIPT, payload("Fixes #77\n\nThis does not complete SC-9101; #78 carries it.\n"), THIS_REPO, ON, root);
    expect(said.code, said.err).toBe(0);
    // Excusing a different criterion excuses nothing here.
    const other = run(SCRIPT, payload("Fixes #77\n\nThis does not complete SC-9102.\n"), THIS_REPO, ON, root);
    expect(other.code).toBe(REFUSE_EXIT);
    // Nor does a longer id that merely starts with it.
    const longer = run(SCRIPT, payload("Fixes #77\n\nThis does not complete SC-91010.\n"), THIS_REPO, ON, root);
    expect(longer.code).toBe(REFUSE_EXIT);
  });

  test("an issue that serves no criterion owes no tick", () => {
    const r = run(SCRIPT, payload("Fixes #77\n", "Cleanup. This serves no criterion.\n"), THIS_REPO, ON, tree(false));
    expect(r.code, r.err).toBe(0);
  });

  test("with the switch off, the unticked criterion is reported, not refused", () => {
    const r = run(SCRIPT, payload("Fixes #77\n"), THIS_REPO, {}, tree(false));
    expect(r.code).toBe(0);
    expect(r.out).toContain("NOT ENFORCED");
    expect(r.out).toContain("SC-9101");
  });

  test("an id two specs both state is not demanded: it is ambiguous everywhere else too", () => {
    // AI review of #2115. The sweep reports a collided id rather than
    // attributing it, so a tick here could not say which spec's box to tick.
    const root = tree(false);
    writeFileSync(join(root, "specs", "OTHER-SPEC.md"), "# Other\n\n- [x] SC-9101: the same id, ticked here\n");
    const r = run(SCRIPT, payload("Fixes #77\n"), THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(0);
    expect(closingCriteria(root)!.unticked).toEqual([]);
  });

  test("the sweep says which criteria are unticked, from the same read as the ids", () => {
    const root = tree(false);
    const sweep = specCriteriaIn(root);
    expect(sweep.reading).toBe("MEASURED");
    expect(sweep.specs.flatMap(s => s.unticked)).toEqual(["SC-9101"]);
    expect(closingCriteria(root)).toEqual({ ids: ["SC-9101", "SC-9102"], unticked: ["SC-9101"] });
  });
});

/**
 * #1979: a closing keyword in a COMMIT MESSAGE fires, backticks or not.
 *
 * This repository squashes with the commit messages as the body
 * (`squash_merge_commit_message: COMMIT_MESSAGES`) and allows merge and
 * rebase too, so every commit message lands on main and GitHub acts on any
 * keyword in it. PR #1978's squash commit `070052b5` carried a line
 * DESCRIBING the defect, a backticked `Fixes #1717`, and closed #1717 the
 * second it merged. In a pull request body the same text is inert, which is
 * the asymmetry this check exists for.
 */
describe("#1979: a closing keyword in a commit message is checked, backticks or not", () => {
  const LINE_070052B5 =
    "on `rg/1717-fix` whose body carries a backticked `Fixes #1717` was told to ADD";
  const pr = (commits: { sha: string; message: string }[], refs = [closes(1978)]) =>
    JSON.stringify({ number: 1978, body: "Fixes #1978\n", closingIssuesReferences: refs, files: CODE, commits });

  test("070052b5's real line is refused, naming #1717 and the commit, and the mutant does not refuse", () => {
    const p = pr([{ sha: "070052b5aa", message: `#1950: require a closing reference\n\n${LINE_070052B5}\n` }]);
    const real = run(SCRIPT, p, THIS_REPO, ON);
    expect(real.code, real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain("#1717");
    expect(real.err).toContain("070052b5");
    {
      const mutant = run(buildMutant(), p, THIS_REPO, ON);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("it refuses with the switch OFF too: closing live work is not a warning", () => {
    const p = pr([{ sha: "abc1234", message: "Tidy.\n\nThis closes #1717 as a side effect.\n" }]);
    expect(run(SCRIPT, p, THIS_REPO, {}).code).toBe(REFUSE_EXIT);
  });

  test("the conventional-commit subject fix(#N) is a closing keyword too", () => {
    // Measured, not assumed: PR #1208's squash commit subject "fix(#1148): …"
    // closed #1148 (recorded in inertClosingMessage). A pattern that needs a
    // space or a colon after the verb misses the commonest subject here.
    const p = pr([{ sha: "d1", message: "fix(#1717): tidy the reader\n" }]);
    const r = run(SCRIPT, p, THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("would close #1717");
  });

  test("this repository spelled out, owner/repo#N, closes the same issue and is caught", () => {
    // AI review of #2120: `Fixes hornjason/rungate#1717` closes #1717 on merge
    // as surely as the bare form, and the verb is not beside the `#`.
    const same = run(SCRIPT, pr([{ sha: "e1", message: "Fixes hornjason/rungate#1717\n" }]), THIS_REPO, ON);
    expect(same.code, same.out).toBe(REFUSE_EXIT);
    expect(same.err).toContain("would close #1717");
    // Another repository's issue is not this pull request's to declare.
    const other = run(SCRIPT, pr([{ sha: "e2", message: "Fixes other-org/other-repo#1717\n" }]), THIS_REPO, ON);
    expect(other.code, other.err).toBe(0);
  });

  test("the body check still ignores another repository's issue, backticked or not", () => {
    // The widened pattern now SEES `other-org/other-repo#9`; the body check
    // must keep leaving it alone, or this repository's #9 reads as inert.
    const body = "Quoting: " + "Fixes other-org/other-repo#9".replace(/^/, "`").replace(/$/, "`") + "\n";
    const r = run(SCRIPT, JSON.stringify({ number: 7, body, closingIssuesReferences: [], files: CODE }), THIS_REPO, {});
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("NOT ENFORCED");
  });

  test("the negative control: a commit message naming an issue with no keyword beside it is accepted", () => {
    const p = pr([
      { sha: "a1", message: "#1717 is still open; see #1717 for the history.\n" },
      { sha: "a2", message: "Mentions issue #1717 without any verb in front.\n" },
    ]);
    const r = run(SCRIPT, p, THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
  });

  test("the positive control: a commit that closes the issue this pull request declares is accepted", () => {
    const r = run(SCRIPT, pr([{ sha: "b1", message: "Fixes #1978\n" }]), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
  });

  test("an absent commit list is UNMEASURED, not clean, and the mutant does not refuse", () => {
    const payload = {
      [RAW]: JSON.stringify({
        number: 1978,
        body: "Fixes #1978\n",
        closingIssuesReferences: [closes(1978)],
        closingIssuesTotal: 1,
        files: CODE,
      }),
    };
    const real = run(SCRIPT, payload, THIS_REPO, ON);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("no commits array");
    {
      const mutant = run(buildMutant(), payload, THIS_REPO, ON);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("a commit list GitHub cut short is UNMEASURED", () => {
    const p = JSON.parse(pr([{ sha: "c1", message: "Fine.\n" }]));
    const r = run(SCRIPT, JSON.stringify({ ...p, closingIssuesTotal: 1, commitsTotal: 300 }), THIS_REPO, ON);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("UNMEASURED");
  });

  test("the keyword and its adjacency are decided once, for the body and the commits alike", () => {
    const lib = readFileSync(LIB, "utf-8");
    expect(lib.split("CLOSING_KEYWORDS.join(").length - 1, "a second keyword pattern is a second decider").toBe(1);
    const yml = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "closing-references.yml"), "utf-8");
    expect(yml).toMatch(/commits\(first: \d+\) \{ totalCount\s*nodes \{ commit \{ oid message \} \} \}/);
    expect(yml).toContain("commitsTotal: .commits.totalCount");
  });
});

/**
 * #4134: PR #4063 (branch `w/4061-x`) carried "#4054 closes #4050" in its body,
 * so GitHub linked #4050 beside #4061 and the check passed on both runs. The
 * linked set is compared with the issue the branch names; GitHub's set is the
 * input, not a second parse of the body.
 */
describe("#4134: a pull request that also closes an issue its branch does not name is refused", () => {
  const STRAY_BODY = "Fixes #4061\n\n#4054 closes #4050\n";
  const pr = (over: Record<string, unknown>) =>
    JSON.stringify({
      number: 4063,
      headRefName: "w/4061-x",
      body: STRAY_BODY,
      closingIssuesReferences: [closes(4061), closes(4050)],
      files: CODE,
      ...over,
    });

  test("the stray fixture is refused naming `closes #4050` and Refs, with the switch OFF too, and the mutant does not refuse", () => {
    const p = pr({});
    for (const env of [ON, {}]) {
      const real = run(SCRIPT, p, THIS_REPO, env);
      expect(real.code, real.out).toBe(REFUSE_EXIT);
      expect(real.err).toContain("closes #4050");
      expect(real.err).toContain("Refs #4050");
      expect(real.err).not.toContain("#4061 closes");
    }
    const mutant = run(buildMutant(), p, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
  });

  test("the same pull request reworded to Refs #4050, linking only #4061, passes", () => {
    const r = run(
      SCRIPT,
      pr({ body: "Fixes #4061\n\n#4054 refs #4050 (Refs #4050)\n", closingIssuesReferences: [closes(4061)] }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("closing references OK");
  });

  test("a worker branch w/<N>-x that closes only another issue is refused, though its own issue is not linked", () => {
    const r = run(SCRIPT, pr({ body: "Fixes #4050\n", closingIssuesReferences: [closes(4050)] }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("closes an issue other than #4061");
  });

  test("a stray link no body text explains is refused, and the message points at the Development panel", () => {
    const r = run(SCRIPT, pr({ body: "Fixes #4061\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("#4050");
    expect(r.err).toContain("Development");
  });

  test("round 5 ruling stands for w/<N>-<worker>: a w/N branch closing its own issue plus another is refused", () => {
    const w = run(SCRIPT, pr({ headRefName: "w/4061-nuc-w1", body: "Fixes #4061\nFixes #4050\n", closingIssuesReferences: [closes(4061), closes(4050)] }), THIS_REPO, ON);
    expect(w.code, w.out).toBe(REFUSE_EXIT);
  });

  /**
   * #4137: every other branch shape. No rule over the NAME separates a date or
   * a topic number from an issue, so the tracker decides: a number in the branch
   * names an issue only when that issue exists, is open, and is not a pull
   * request. `gh` is a stub that answers from STUB_ISSUES (`<n>=open|closed|pr`,
   * one per line; absent = 404) and logs every number it was asked about.
   */
  describe("#4137: a branch of any other shape is checked against the tracker", () => {
    const stubDir = join(scratch, "stub-bin");
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(
      join(stubDir, "gh"),
      [
        "#!/bin/sh",
        'n="${2##*/}"',
        'echo "$n" >> "$STUB_LOG"',
        '[ -n "$STUB_FAIL" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
        'line=$(printf "%s\\n" "$STUB_ISSUES" | grep "^$n=")',
        'case "$line" in',
        '  "$n=open") echo "{\\"number\\":$n,\\"state\\":\\"open\\"}";;',
        '  "$n=closed") echo "{\\"number\\":$n,\\"state\\":\\"closed\\"}";;',
        '  "$n=pr") echo "{\\"number\\":$n,\\"state\\":\\"open\\",\\"pull_request\\":{}}";;',
        '  "$n=gone") echo "gh: Gone (HTTP 410)" >&2; exit 1;;',
        '  *) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    let seq = 0;
    /** Runs `script` with the stub tracker; returns the result and the numbers the tracker was asked about. */
    function tracked(script: string, p: string, tracker: string, extra: Record<string, string> = {}) {
      const log = join(scratch, `stub-${seq++}.log`);
      writeFileSync(log, "");
      const r = run(script, p, THIS_REPO, { ...ON, PATH: `${stubDir}:${process.env.PATH}`, STUB_ISSUES: tracker, STUB_LOG: log, ...extra });
      return { ...r, asked: readFileSync(log, "utf-8").split("\n").filter(Boolean).map(Number) };
    }
    const link = (...ns: number[]) => ({ body: ns.map(n => `Fixes #${n}\n`).join(""), closingIssuesReferences: ns.map(n => closes(n)) });

    test("rg/<N>-x closing its own open issue and another is refused naming the other, and the mutant does not refuse", () => {
      const p = pr({ headRefName: "rg/4134-fix", ...link(4134, 50) });
      const real = tracked(SCRIPT, p, "4134=open\n50=open");
      expect(real.code, real.out).toBe(REFUSE_EXIT);
      expect(real.err).toContain("closes an issue other than #4134");
      expect(real.err).toContain("#50");
      const mutant = tracked(buildMutant(), p, "4134=open\n50=open");
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    });

    test("the refusal is the tracker's, not the name's: the same branch and links pass when #4134 is closed", () => {
      const r = tracked(SCRIPT, pr({ headRefName: "rg/4134-fix", ...link(4134, 50) }), "4134=closed\n50=open");
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("names no open issue");
    });

    test("fix/<N>-x closing only its own issue passes", () => {
      const r = tracked(SCRIPT, pr({ headRefName: "fix/4134-x", ...link(4134) }), "4134=open");
      expect(r.code, r.err).toBe(0);
      expect(r.asked).toEqual([4134]);
    });

    test("a branch naming two open issues may close both, and not a third", () => {
      const tracker = "640=open\n644=open\n50=open";
      const ok = tracked(SCRIPT, pr({ headRefName: "fix/640-644-run-branch-base", ...link(640, 644) }), tracker);
      expect(ok.code, ok.err).toBe(0);
      const bad = tracked(SCRIPT, pr({ headRefName: "fix/640-644-run-branch-base", ...link(640, 644, 50) }), tracker);
      expect(bad.code, bad.out).toBe(REFUSE_EXIT);
      expect(bad.err).toContain("#50");
      expect(bad.err).not.toContain("#640:");
    });

    test("a date is not looked up, and a topic number the tracker does not hold as open names nothing", () => {
      const date = tracked(SCRIPT, pr({ headRefName: "release/2026-12-08-snapshot", ...link(4100) }), "2026=open\n12=open\n8=open");
      expect(date.code, date.err).toBe(0);
      expect(date.asked, "no digit run of a date is asked about").toEqual([]);
      const topic = tracked(SCRIPT, pr({ headRefName: "chore/2026-roadmap", ...link(77) }), "2026=closed");
      expect(topic.code, topic.err).toBe(0);
      expect(topic.asked).toEqual([2026]);
      const pull = tracked(SCRIPT, pr({ headRefName: "docs/2026-q1-plan", ...link(3999) }), "2026=pr");
      expect(pull.code, pull.err).toBe(0);
    });

    test("an open issue whose number a topic happens to carry does name it, so a stray beside it is refused", () => {
      const r = tracked(SCRIPT, pr({ headRefName: "chore/2026-roadmap", ...link(2026, 77) }), "2026=open\n77=open");
      expect(r.code, r.out).toBe(REFUSE_EXIT);
      expect(r.err).toContain("#77");
    });

    test("a pull request that links nothing asks the tracker nothing", () => {
      const r = tracked(SCRIPT, pr({ headRefName: "rg/4134-fix", body: "Refs #4134\n", closingIssuesReferences: [] }), "4134=open");
      expect(r.asked).toEqual([]);
    });

    test("a tracker answer that is neither found nor 404 is UNMEASURED, not clean, and the mutant does not refuse", () => {
      const p = pr({ headRefName: "rg/4134-fix", ...link(4134, 50) });
      const real = tracked(SCRIPT, p, "4134=open", { STUB_FAIL: "1" });
      expect(real.code).toBe(REFUSE_EXIT);
      expect(real.err).toContain("UNMEASURED");
      expect(real.err).toContain("#4134");
      const mutant = tracked(buildMutant(), p, "4134=open", { STUB_FAIL: "1" });
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
    });

    test("a deleted issue (HTTP 410) names nothing, so it is not UNMEASURED", () => {
      const r = tracked(SCRIPT, pr({ headRefName: "fix/123-x", ...link(50) }), "123=gone");
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("names no open issue");
    });

    test("a version is not read as issue numbers", () => {
      const r = tracked(SCRIPT, pr({ headRefName: "release/v1.2.3", ...link(12, 13) }), "1=open\n2=open\n3=open");
      expect(r.code, r.err).toBe(0);
      expect(r.asked).toEqual([]);
    });
  });

  test("a payload with no headRefName is UNMEASURED, and the mutant does not refuse", () => {
    const payload = {
      [RAW]: JSON.stringify({
        number: 4063,
        title: "fix: a thing",
        body: "Fixes #4061\n",
        author: HUMAN,
        closingIssuesReferences: [closes(4061)],
        closingIssuesTotal: 1,
        commits: [],
        commitsTotal: 0,
        files: CODE,
        filesTotal: 1,
      }),
    };
    const real = run(SCRIPT, payload, THIS_REPO, ON);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("headRefName");
    const mutant = run(buildMutant(), payload, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached the refusal and printed it").toContain("CLOSING-REFERENCE REFUSED");
  });

  test("another repository's #4050 in the linked set is not a stray", () => {
    const r = run(
      SCRIPT,
      pr({ body: "Fixes #4061\n", closingIssuesReferences: [closes(4061), closes(4050, "other-org/other-repo")] }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.err).toBe(0);
  });
});

/**
 * #4242: a ruling that folds a second issue's work into this pull request lets
 * `Fixes #<second> (folded in: <ruling URL>)` pass refusal 6. `gh` is a stub
 * that answers `repos/<r>/issues/comments/<id>` from `$STUB_COMMENTS/<id>.json`
 * (absent = 404; STUB_FAIL = HTTP 502) and logs every id it was asked about.
 */
describe("#4242: a ruled fold-in passes the stray-closing refusal", () => {
  const stubDir = join(scratch, "stub-fold-bin");
  const commentsDir = join(scratch, "stub-fold-comments");
  mkdirSync(stubDir, { recursive: true });
  mkdirSync(commentsDir, { recursive: true });
  writeFileSync(
    join(stubDir, "gh"),
    [
      "#!/bin/sh",
      'id="${2##*/}"',
      'echo "$id" >> "$STUB_LOG"',
      '[ -n "$STUB_FAIL" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
      'if [ -f "$STUB_COMMENTS/$id.json" ]; then cat "$STUB_COMMENTS/$id.json"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const API = "https://api.github.com/repos/hornjason/rungate/issues";
  const url = (issue: number, id: number) => `https://github.com/hornjason/rungate/issues/${issue}#issuecomment-${id}`;
  let seq = 0;
  /** Writes comment `id` (default: a trusted ruling on #4165 naming #4193) with `over` applied. */
  function comment(id: number, over: Record<string, unknown> = {}) {
    writeFileSync(
      join(commentsDir, `${id}.json`),
      JSON.stringify({
        issue_url: `${API}/4165`,
        body: "Decided by the Decisions agent: #4193's comment-path work goes back into PR #4174.",
        author_association: "OWNER",
        user: { login: "rungate-bot", type: "User" },
        ...over,
      }),
    );
  }
  const foldPr = (foldedIn: string) =>
    JSON.stringify({
      number: 4174,
      headRefName: "w/4165-rg-w444",
      body: `Fixes #4165\nFixes #4193 (folded in: ${foldedIn})\n`,
      closingIssuesReferences: [closes(4165), closes(4193)],
      files: CODE,
    });
  function tracked(script: string, p: string, extra: Record<string, string> = {}) {
    const log = join(scratch, `stub-fold-${seq++}.log`);
    writeFileSync(log, "");
    const r = run(script, p, THIS_REPO, { ...ON, PATH: `${stubDir}:${process.env.PATH}`, STUB_COMMENTS: commentsDir, STUB_LOG: log, ...extra });
    return { ...r, asked: readFileSync(log, "utf-8").split("\n").filter(Boolean).map(Number) };
  }

  test("a trusted `Decided by the Decisions agent` comment naming #4193 passes, on either issue", () => {
    comment(9001);
    const a = tracked(SCRIPT, foldPr(url(4165, 9001)));
    expect(a.code, a.err).toBe(0);
    expect(a.asked).toEqual([9001]);
    comment(9002, { issue_url: `${API}/4193`, body: "Decided by the helm: fold #4193 into #4174.", author_association: "MEMBER" });
    const b = tracked(SCRIPT, foldPr(url(4193, 9002)));
    expect(b.code, b.err).toBe(0);
  });

  test("an untrusted author (the bot too), a comment not naming #4193, a wrong opening, another issue's thread, or a comment on #4193 tied to nothing is refused, and the refusal-exit mutant does not refuse", () => {
    const cases: Record<string, [Record<string, unknown>, string]> = {
      untrusted: [{ author_association: "NONE" }, "not an owner, member or collaborator"],
      "bot, which is no collaborator": [{ author_association: "NONE", user: { login: "github-actions[bot]", type: "Bot" } }, "not an owner, member or collaborator"],
      "names another issue": [{ body: "Decided by the Decisions agent: fold #4200 in." }, "does not name #4193"],
      "wrong opening": [{ body: "I think #4193 should go in here." }, "does not open with"],
      "unrelated thread": [{ issue_url: `${API}/3000` }, "neither #4193 nor the issue the branch names"],
      "folded issue's own thread, tied to nothing": [
        { issue_url: `${API}/4193`, body: "Decided by the Decisions agent: #4193 is not folded in; ship it on its own." },
        "names neither the branch's issue nor #4174",
      ],
    };
    let id = 9100;
    for (const [name, [over, reason]] of Object.entries(cases)) {
      comment(++id, over);
      const p = foldPr(url(Number(String(over.issue_url ?? `${API}/4165`).split("/").pop()), id));
      const real = tracked(SCRIPT, p);
      expect(real.code, `${name}: ${real.out}`).toBe(REFUSE_EXIT);
      expect(real.err, name).toContain("#4193");
      expect(real.err, `${name}: the refusal says why the fold-in was not accepted`).toContain(reason);
      const mutant = tracked(buildMutant(), p);
      expect(mutant.code, name).toBe(0);
      expect(mutant.err, `${name}: the mutant reached the refusal and printed it`).toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("a URL on the wrong repository, one that is no comment URL, or one whose issue differs from the comment's is refused", () => {
    comment(9201);
    for (const u of [
      "https://github.com/other/repo/issues/4165#issuecomment-9201",
      "https://example.com/not-a-ruling",
      url(4193, 9201), // the API says comment 9201 sits on #4165, not #4193
    ]) {
      const r = tracked(SCRIPT, foldPr(u));
      expect(r.code, `${u}: ${r.out}`).toBe(REFUSE_EXIT);
    }
  });

  test("an unreadable ruling is UNMEASURED and refused, and a missing one is refused", () => {
    comment(9301);
    const bad = tracked(SCRIPT, foldPr(url(4165, 9301)), { STUB_FAIL: "1" });
    expect(bad.code).toBe(REFUSE_EXIT);
    expect(bad.err).toContain("UNMEASURED");
    const gone = tracked(SCRIPT, foldPr(url(4165, 9399)));
    expect(gone.code).toBe(REFUSE_EXIT);
  });

  test("a stray with no fold-in is refused and the message names the fold-in form", () => {
    const r = tracked(SCRIPT, JSON.stringify({ number: 4174, headRefName: "w/4165-x", body: "Fixes #4165\nFixes #4193\n", closingIssuesReferences: [closes(4165), closes(4193)], files: CODE }));
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("folded in:");
  });

  test("a fold-in covers only the issue it is written beside: a second stray is still refused", () => {
    comment(9401);
    const p = JSON.stringify({
      number: 4174,
      headRefName: "w/4165-x",
      body: `Fixes #4165\nFixes #4193 (folded in: ${url(4165, 9401)})\nFixes #4050\n`,
      closingIssuesReferences: [closes(4165), closes(4193), closes(4050)],
      files: CODE,
    });
    const r = tracked(SCRIPT, p);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("#4050");
    expect(r.err).not.toContain("#4193:");
  });
});

/**
 * #4180: a body that says `Refs #N` while GitHub's linked set holds #N. The
 * merge closes #N against the body's own words: fleetglass PR #373's "merging
 * must not close #140" linked #140 and the merge closed it. Refused whatever
 * the switch says; the stray reading skips the branch's own issue, so this is
 * the one place that case is caught.
 */
describe("#4180: a body that says Refs #N and links #N is refused", () => {
  const MARKER = "says Refs #140";
  const pr = (over: Record<string, unknown>) =>
    JSON.stringify({
      number: 373,
      headRefName: "w/140-fg-w1",
      body: "Refs #140\n\nSteps 2 and 3 are left open, so merging must not close #140.\n",
      closingIssuesReferences: [closes(140)],
      files: CODE,
      ...over,
    });

  test("PR #373's shape is refused quoting `close #140`, switch ON or OFF, and the mutant does not refuse", () => {
    const p = pr({});
    for (const env of [ON, {}]) {
      const real = run(SCRIPT, p, THIS_REPO, env);
      expect(real.code, real.out).toBe(REFUSE_EXIT);
      expect(real.err).toContain(MARKER);
      expect(real.err).toContain('"close #140"');
    }
    const mutant = run(buildMutant(), p, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached this refusal and printed it").toContain(MARKER);
  });

  test("`Ref #140` in any letter case is read as the same statement", () => {
    const r = run(SCRIPT, pr({ body: "REF #140\n\nthis closes #140 when merged\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain('"closes #140"');
  });

  test("Refs #140 with an empty linked set is not this refusal", () => {
    const p = pr({ body: "Refs #140\n\nNo closing verb here.\n", closingIssuesReferences: [] });
    const off = run(SCRIPT, p, THIS_REPO, {});
    expect(off.err).not.toContain(MARKER);
    expect(off.code, off.err).toBe(0);
    const on = run(SCRIPT, p, THIS_REPO, ON);
    expect(on.err).not.toContain(MARKER);
    expect(on.code, on.out).toBe(REFUSE_EXIT);
  });

  test("a backticked Refs #140 beside a live Fixes #140 passes", () => {
    const r = run(SCRIPT, pr({ body: "Fixes #140\n\nWe do not write `Refs #140` here.\n" }), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("closing references OK");
  });

  test("a Refs #140 with no closing phrase anywhere is refused, and the message names the Development panel", () => {
    const r = run(SCRIPT, pr({ body: "Refs #140\n\nNothing else.\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain(MARKER);
    expect(r.err).toContain("Development");
  });

  test("Refs to another repository's #140 is not this repository's #140", () => {
    const r = run(
      SCRIPT,
      pr({ body: "Fixes #140\nRefs other-org/other-repo#140\n" }),
      THIS_REPO,
      ON,
    );
    expect(r.err).not.toContain(MARKER);
    expect(r.code, r.err).toBe(0);
  });

  test("a body with both an inert reference and this one gets the inert refusal first", () => {
    const r = run(SCRIPT, pr({ body: "Refs #140\n\n`Fixes #200` and merging must not close #140.\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("#200");
    expect(r.err).not.toContain(MARKER);
  });

  test("a body with both this and a stray gets this one first", () => {
    const r = run(
      SCRIPT,
      pr({ body: "Refs #140\n\nmerging must not close #140; #7 closes #50\n", closingIssuesReferences: [closes(140), closes(50)] }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain(MARKER);
  });
});

/**
 * #4846: a body that says `Part of #N` while GitHub's linked set holds #N, refused
 * the way `Refs #N` is. fleetglass PR #1639 (`Part of #1624`, "only C closes #1624")
 * and PR #1714 ("PR 3 closes #1624") each listed #1624 in closingIssuesReferences,
 * passed, and the second one's merge closed a card with a third PR still owed.
 */
describe("#4846: a body that says Part of #N and links #N is refused", () => {
  const MARKER = "says Part of #1624";
  const pr = (over: Record<string, unknown>) =>
    JSON.stringify({
      number: 1639,
      headRefName: "b292/1624-a",
      body: "Part of #1624 (#592 A.3): **PR A of three**\n\nOnly C closes #1624.\n",
      closingIssuesReferences: [closes(1624)],
      files: CODE,
      ...over,
    });

  test("PR #1639's shape is refused quoting `closes #1624`, switch ON or OFF, and the mutant does not refuse", () => {
    const p = pr({});
    for (const env of [ON, {}]) {
      const real = run(SCRIPT, p, THIS_REPO, env);
      expect(real.code, real.out).toBe(REFUSE_EXIT);
      expect(real.err).toContain(MARKER);
      expect(real.err).toContain('"closes #1624"');
      expect(real.err).toContain("without the keyword");
    }
    const mutant = run(buildMutant(), p, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached this refusal and printed it").toContain(MARKER);
  });

  test("PR #1714's shape (`PR 3 closes #1624`) is refused quoting that phrase, and the mutant does not refuse", () => {
    const p = pr({ number: 1714, headRefName: "b292/1624-c", body: "Part of #1624\n\nPR 3 closes #1624.\n" });
    const real = run(SCRIPT, p, THIS_REPO, {});
    expect(real.code, real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain(MARKER);
    expect(real.err).toContain('"closes #1624"');
    const mutant = run(buildMutant(), p, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err).toContain(MARKER);
  });

  test("`PART OF #1624` in any letter case is read as the same statement", () => {
    const r = run(SCRIPT, pr({ body: "PART OF #1624\n\nthis fixes #1624 when merged\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain('"fixes #1624"');
  });

  test("a Part of #1624 with no closing phrase is refused, and the message names the Development panel", () => {
    const r = run(SCRIPT, pr({ body: "Part of #1624\n\nNothing else.\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain(MARKER);
    expect(r.err).toContain("Development");
  });

  test("#4902: a near-miss spelling is not refused; the output names its line and says it was not read", () => {
    const r = run(SCRIPT, pr({ headRefName: "feature-x", body: "Intro.\nthis is part of the work on #1624\n" }), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Out-of-form reference (not read)");
    expect(r.out).toContain("line 2");
    expect(r.out).toContain("nothing was decided");
  });

  test("#4902: an issue naming a criterion outside a fixed form passes, and the line is named", () => {
    const issue = closes(1624, THIS_REPO, "Serves no criterion.\nMentioned, not served: SC-2737.\n");
    const r = run(SCRIPT, pr({ headRefName: "feature-x", body: "Fixes #1624\n", closingIssuesReferences: [issue] }), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Out-of-form criterion (not read)");
    expect(r.out).toContain("#1624 line 2 names SC-2737");
  });

  test("the same bodies with no linked issue pass", () => {
    for (const body of ["Part of #1624 (#592 A.3): **PR A of three**\n\nOnly C closes #1624.\n", "Part of #1624\n\nPR 3 closes #1624.\n"]) {
      const r = run(SCRIPT, pr({ body, closingIssuesReferences: [] }), THIS_REPO, {});
      expect(r.err).not.toContain(MARKER);
      expect(r.code, r.err).toBe(0);
    }
  });

  test("Part of #1624 beside Closes #1700 is judged on #1700 alone", () => {
    const p = pr({
      headRefName: "w/1700-x",
      body: "Part of #1624\n\nCloses #1700\n",
      closingIssuesReferences: [closes(1700)],
    });
    const r = run(SCRIPT, p, THIS_REPO, {});
    expect(r.err).not.toContain(MARKER);
    expect(r.code, r.err).toBe(0);
  });

  test("a body that only says Closes #1624 passes", () => {
    const r = run(SCRIPT, pr({ headRefName: "w/1624-x", body: "Closes #1624\n" }), THIS_REPO, {});
    expect(r.err).not.toContain(MARKER);
    expect(r.code, r.err).toBe(0);
  });

  test("a backticked Part of #1624 beside a live Fixes #1624 passes", () => {
    const r = run(SCRIPT, pr({ headRefName: "w/1624-x", body: "Fixes #1624\n\nWe do not write `Part of #1624` here.\n" }), THIS_REPO, {});
    expect(r.err).not.toContain(MARKER);
    expect(r.code, r.err).toBe(0);
  });

  test("Part of another repository's #1624 is not this repository's #1624", () => {
    const r = run(SCRIPT, pr({ headRefName: "w/1624-x", body: "Fixes #1624\nPart of other-org/other-repo#1624\n" }), THIS_REPO, {});
    expect(r.err).not.toContain(MARKER);
    expect(r.code, r.err).toBe(0);
  });

  test("a list after Part of names every number: `Part of #1, #1624` refuses when #1624 is linked", () => {
    const r = run(SCRIPT, pr({ body: "Part of #1, #1624\n" }), THIS_REPO, {});
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain(MARKER);
  });
});

describe("#4303: a release candidate's PR refers to its version's open release issue and closes nothing", () => {
  const stubDir = join(scratch, "stub-release");
  mkdirSync(stubDir, { recursive: true });
  // `gh api repos/<r>/issues/<n>`: STUB_STATE and STUB_TITLE describe the issue; STUB_FAIL is a server error.
  writeFileSync(
    join(stubDir, "gh"),
    [
      "#!/bin/sh",
      '[ -n "$STUB_FAIL" ] && { echo "gh: Server Error (HTTP 502)" >&2; exit 1; }',
      'echo "{\\"state\\":\\"$STUB_STATE\\",\\"title\\":\\"$STUB_TITLE\\"}"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const pr = (title: string) => JSON.stringify({ number: 4310, title, body: "Refs #4191\n", closingIssuesReferences: [], files: [{ path: "package.json" }] });
  const tracked = (script: string, title: string, env: Record<string, string>) =>
    run(script, pr(title), THIS_REPO, { ...ON, PATH: `${stubDir}:${process.env.PATH}`, STUB_STATE: "open", STUB_TITLE: `Release ${CUT}: ships x`, ...env });

  test("a candidate referring to its open release issue exits 0; the final's title is refused", () => {
    const ok = tracked(SCRIPT, `chore(release): ${CUT}-rc.0`, {});
    expect(ok.code, ok.err).toBe(0);
    expect(tracked(SCRIPT, `chore(release): ${CUT}`, {}).code).toBe(REFUSE_EXIT);
  });

  test("the final, a closed issue and another title are each refused NO_ISSUE", () => {
    const cases: [string, Record<string, string>][] = [
      [`chore(release): ${CUT}`, {}],
      [`chore(release): ${CUT}-rc.0`, { STUB_STATE: "closed" }],
      [`chore(release): ${CUT}-rc.0`, { STUB_TITLE: "Fix a thing" }],
    ];
    for (const [title, env] of cases) {
      const r = tracked(SCRIPT, title, env);
      expect(r.code, r.out).toBe(REFUSE_EXIT);
      expect(r.err).toContain("CLOSING-REFERENCE REFUSED");
    }
  });

  test("a tracker that cannot be read is UNMEASURED and refused", () => {
    const r = tracked(SCRIPT, `chore(release): ${CUT}-rc.0`, { STUB_FAIL: "1" });
    expect(r.code, r.out).toBe(REFUSE_EXIT);
    expect(r.err).toContain("UNMEASURED");
  });

  test("a mutant that drops the -rc.N check lets the final through, so the final case above is the -rc.N check's", () => {
    const src = readFileSync(join(import.meta.dir, "..", "lib", "closing-reference-audit.ts"), "utf-8");
    const needle = String.raw`-rc\.\d+(?![\w.])/i.exec`;
    expect(src.split(needle).length - 1).toBe(1);
    const lib = join(scratch, "mutant-lib.ts");
    writeFileSync(lib, src.replace(needle, String.raw`(?:-rc\.\d+)?(?![\w.])/i.exec`).replace(/from "\.\/([^"]+)"/g, (_m, p: string) => `from ${JSON.stringify(join(LIB_DIR, `${p}.ts`))}`));
    const script = readFileSync(SCRIPT, "utf-8").replace(/from "\.\.\/lib\/closing-reference-audit"/, `from ${JSON.stringify(lib)}`).replace(/from "\.\.\/lib\/([^"]+)"/g, (_m, p: string) => `from ${JSON.stringify(join(LIB_DIR, `${p}.ts`))}`);
    const mutant = join(scratch, "mutant-release.ts");
    writeFileSync(mutant, script);
    const r = tracked(mutant, `chore(release): ${CUT}`, {});
    expect(r.err, r.out).not.toContain("UNMEASURED");
    expect(r.code, r.err).toBe(0);
  });
});

/**
 * Covers SC-2820 (SPEC-TO-BOARD-PIPELINE-SPEC.md), #2921, ADR-030 decision 1.
 *
 * A pull request that changes an ADR carrying a Decomposition table is refused
 * while that ADR still says `status: proposed`, whatever the switch says. Any
 * other status, an ADR with no table, the template, and an ADR the pull
 * request does not change are not refused. The checkout is a scratch tree,
 * as the job's is the pull request's.
 */
describe("SC-2820: a pull request carrying a proposed ADR with a plan is refused", () => {
  const TABLE = "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n| SC-2737 | A row of the fixture plan | lib/x.ts | — | — |\n";
  const QUOTE = "- SC-2737: a criterion";
  const adr = (status: string | null, table = true) =>
    [
      "---",
      "doc-type: adr",
      ...(status === null ? [] : [`status: ${status}`]),
      "---",
      "",
      "# ADR-901 — a fixture",
      "",
      // #3149: an accepted plan quotes its criterion as its spec line states it.
      "## Criteria",
      "",
      QUOTE,
      "",
      "## Decomposition",
      "",
      table ? TABLE : "No plan.",
    ].join("\n");

  const payload = (files: Array<{ path: string; changeType?: string }>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ number: 42, body: "Fixes #7", files, closingIssuesReferences: [closes(7)], ...extra });
  const ADR = "docs/adr/ADR-901-a-fixture.md";

  test("a proposed ADR with a plan is refused by name, and the mutant does not refuse", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed") });
    const real = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(real.code, real.err + real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain(ADR);
    expect(real.err).toContain("status: accepted");
    const mutant = run(buildMutant(), payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(mutant.code, "the mutant should not refuse").toBe(0);
    expect(mutant.err, "the mutant reached the refusal and printed it").toContain(`${ADR}\`, an ADR that carries a Decomposition`);
  });

  test("a status with a trailing YAML comment is still read as proposed", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed  # awaiting the owner") });
    const r = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain(ADR);
  });

  // #3813: this case used to expect `0` ("a table `--decompose` would not read
  // is not a plan it could fail to place"). That reading let hornjason/fleetglass
  // #2 and #4 merge an ADR whose plan was never placed; a plan-shaped table the
  // parser does not read is now refused at pull-request time, by name.
  const UNREADABLE = [
    ["Criterion | Outcome | Notes", "| Criterion | Outcome | Notes |\n|---|---|---|\n| x | y | z |\n"],
    ["Criterion | Slice | Files (fleetglass#2)", "| Criterion | Slice | Files |\n|---|---|---|\n| SC-2737 | a slice | lib/x.ts |\n"],
  ] as const;
  const NEEDED = "| Criterion | Outcome | Files | Milestone | Blocked by |";

  test("#3813: a Decomposition table in a header the parser does not read is refused, proposed or accepted, and names the header it needs", () => {
    for (const [label, bad] of UNREADABLE) {
      for (const status of ["proposed", "accepted"]) {
        const root = checkout({ "ADR-901-a-fixture.md": adr(status).replace(TABLE, bad) });
        const real = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
        expect(real.code, `${label} ${status}: ${real.err}${real.out}`).toBe(REFUSE_EXIT);
        expect(real.err).toContain(ADR);
        expect(real.err).toContain(NEEDED);
        const mutant = run(buildMutant(), payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
        expect(mutant.code, `${label} ${status}: the mutant should not refuse`).toBe(0);
        expect(mutant.err, "the mutant reached the refusal and printed it").toContain("no table the parser reads");
      }
    }
  });

  test("#3813: the same ADR in the parser's shape, a Decomposition section of prose, another status, or an unchanged file are not refused", () => {
    const bad = UNREADABLE[1][1];
    const cases: Array<[string, string, string]> = [
      ["parser's shape, accepted", adr("accepted"), ADR],
      ["prose section, accepted", adr("accepted", false), ADR],
      ["prose section, proposed", adr("proposed", false), ADR],
      ["unreadable table, superseded", adr("superseded").replace(TABLE, bad), ADR],
      ["unreadable table, file not changed", adr("accepted").replace(TABLE, bad), "lib/x.ts"],
    ];
    for (const [label, text, path] of cases) {
      const root = checkout({ "ADR-901-a-fixture.md": text });
      const r = run(SCRIPT, payload([{ path, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(r.code, `${label}: ${r.err}`).toBe(0);
    }
  });

  test("#3813 round 3: hasDecompositionTable counts a `Criterion | <other> | Files` header, so readers hand it to the parser", () => {
    expect(hasDecompositionTable("| Criterion | Slice | Files |\n|---|---|---|\n")).toBe(true);
    expect(hasDecompositionTable("| Criterion | Outcome | Notes |\n|---|---|---|\n")).toBe(true);
    expect(hasDecompositionTable("| Layer | Files |\n|---|---|\n")).toBe(false);
    expect(hasDecompositionTable("| Criterion | Slice | Notes |\n|---|---|---|\n")).toBe(false);
  });

  test("#3813 round 2: a one-hyphen delimiter row and a second parser-shaped table are both refused", () => {
    const doc = (body: string) => `# ADR\n\n## Decomposition\n\n${body}`;
    expect(unreadablePlanHeader(doc("| Criterion | Slice | Files |\n|-|-|-|\n| SC-1 | s | lib/x.ts |\n")), "one hyphen").toBe("| Criterion | Slice | Files |");
    expect(unreadablePlanHeader(doc(`${TABLE}\n${TABLE}`)), "second parser-shaped table").not.toBeNull();
    expect(unreadablePlanHeader(doc(TABLE)), "one parser-shaped table").toBeNull();
  });

  test("#3813 round 5: a bold or setext Decomposition heading opens the section, and a nested one does not narrow it", () => {
    const bad = "| Criterion | Slice | Files |\n|---|---|---|\n| SC-1 | s | lib/x.ts |\n";
    const want = "| Criterion | Slice | Files |";
    expect(unreadablePlanHeader(`# ADR\n\n**5. Decomposition**\n\n${bad}`), "bold").toBe(want);
    expect(unreadablePlanHeader(`# ADR\n\nDecomposition\n---------\n\n${bad}`), "setext level 2").toBe(want);
    expect(unreadablePlanHeader(`# ADR\n\nDecomposition\n===\n\n${bad}`), "setext level 1").toBe(want);
    expect(unreadablePlanHeader(`# ADR\n\n## 5. Decomposition\n\n### Decomposition rules\n\nprose\n\n### Plan\n\n${bad}`), "nested heading").toBe(want);
    expect(unreadablePlanHeader(`# ADR\n\n**Options**\n\n${bad}`), "bold, other section: a Criterion/Files header is a plan under any heading (#3827)").toBe(want);
    expect(unreadablePlanHeader(`# ADR\n\n**Decomposition**\n\n## Options\n\n${bad}`), "a Criterion/Files header is refused even after the section closed (#3827)").toBe(want);
    // The section really closed: a table that is no plan is not refused after a later heading.
    expect(unreadablePlanHeader(`# ADR\n\n**Decomposition**\n\n## Options\n\n| Layer | Notes |\n|---|---|\n| a | b |\n`), "section closed by a later heading").toBeNull();
    expect(unreadablePlanHeader(`# ADR\n\n**Decomposition**\n\n### Plan\n\n${bad}`), "bold heading, ATX sub-heading beneath it").toBe(want);
    expect(unreadablePlanHeader(`# ADR\n\n**5. Decomposition**\n\n### Plan\n\n${bad}`), "numbered bold heading, sub-heading").toBe(want);
    expect(unreadablePlanHeader("# ADR\n\n## Decomposition\n\n**Criterion** | Slice | **Files**\n--- | --- | ---\nSC-1 | s | lib/x.ts\n"), "bold first and last cell is a table row, not a heading").toBe("**Criterion** | Slice | **Files**");
  });

  test("#3813 round 6: a plan table with no leading pipe is read as a table", () => {
    const doc = (t: string, h = "## Decomposition") => `# ADR\n\n${h}\n\n${t}`;
    const bare = "Criterion | Slice | Files\n--- | --- | ---\nSC-1 | s | lib/x.ts\n";
    expect(unreadablePlanHeader(doc(bare)), "no leading pipe").toBe("Criterion | Slice | Files");
    expect(unreadablePlanHeader(doc("Criterion | Outcome | Notes\n--- | --- | ---\n", "## Options")), "Criterion|Outcome, any heading").not.toBeNull();
    expect(unreadablePlanHeader(doc(bare, "## Options")), "other section: a Criterion/Files header is a plan under any heading (#3827)").toBe("Criterion | Slice | Files");
    expect(unreadablePlanHeader(doc("Criterion | Slice\nprose without a delimiter row\n")), "no delimiter row").toBeNull();
  });

  test("#3813: adrPlacement reports a newly accepted ADR with an unreadable plan table as unmeasured, not placed", () => {
    const bad = "| Criterion | Slice | Files |\n|---|---|---|\n| SC-1 | s | lib/x.ts |\n";
    const adr = (status: string) => `---\nstatus: ${status}\n---\n# ADR\n\n## Decomposition\n\n${bad}`;
    const got = adrPlacement(adr("proposed"), adr("accepted"));
    expect(got.kind).toBe("unmeasured");
    expect(got.why).toContain("| Criterion | Slice | Files |");
    expect(got.rows).toEqual([]);
  });

  test("#3813: unreadablePlanHeader reads every table, not fenced text, and only plan-shaped ones", () => {
    const good = TABLE;
    const bad = "| Criterion | Slice | Files |\n|---|---|---|\n| SC-1 | s | lib/x.ts |\n";
    const doc = (body: string, heading = "## Decomposition") => `# ADR\n\n${heading}\n\n${body}`;
    // Refused: a valid table beside an unreadable one, `###`, a numbered heading, CRLF.
    expect(unreadablePlanHeader(doc(`${good}\n${bad}`)), "valid plus unreadable").toBe("| Criterion | Slice | Files |");
    expect(unreadablePlanHeader(doc(bad, "### Decomposition")), "###").not.toBeNull();
    expect(unreadablePlanHeader(doc(bad, "## 5. Decomposition of the work")), "numbered heading").not.toBeNull();
    expect(unreadablePlanHeader(doc(bad).replace(/\n/g, "\r\n")), "CRLF").not.toBeNull();
    // Not refused: the parser's own shape, a fenced quote, prose. A table about something else under
    // the Decomposition heading IS refused (#3827: any table there is read or refused).
    expect(unreadablePlanHeader(doc(good)), "parser's shape").toBeNull();
    expect(unreadablePlanHeader(doc("```\n| Criterion | Outcome | Notes |\n|---|---|---|\n```\n")), "fenced").toBeNull();
    expect(unreadablePlanHeader(doc("| Layer | Files |\n|---|---|\n| a | b |\n")), "unrelated table under Decomposition").toBe("| Layer | Files |");
    expect(unreadablePlanHeader(doc("| Layer | Files |\n|---|---|\n| a | b |\n", "## Options")), "unrelated Files table, other section").toBeNull();
    expect(unreadablePlanHeader(doc(bad, "## Options")), "a Criterion/Files table outside the Decomposition section (#3827)").toBe("| Criterion | Slice | Files |");
    expect(unreadablePlanHeader(doc("None, on purpose.")), "prose").toBeNull();
  });

  test("#3827: a table indented 4+ spaces, a plan header with no delimiter row, and any table under a Decomposition heading are read or refused", () => {
    const doc = (body: string, heading = "## Decomposition") => `# ADR\n\n${heading}\n\n${body}`;
    const row = "| SC-1 | s | lib/x.ts |\n";
    // 4+ spaces: the author sees a table, the parser's header (0-3 spaces) does not.
    const indented = `    | Criterion | Outcome | Files |\n    |---|---|---|\n    ${row}`;
    expect(unreadablePlanHeader(doc(indented)), "indent 4, Decomposition").toBe("| Criterion | Outcome | Files |");
    expect(unreadablePlanHeader(doc(indented, "## Options")), "indent 4, other heading").toBe("| Criterion | Outcome | Files |");
    expect(unreadablePlanHeader(doc(`\t| Criterion | Outcome | Files |\n\t|---|---|---|\n\t${row}`)), "tab indent").not.toBeNull();
    // No delimiter row: not a GFM table, still a plan to its author; the parser does not read a
    // header that is not its own.
    expect(unreadablePlanHeader(doc(`| Criterion | Slice | Files |\n${row}`)), "no delimiter, other header").toBe("| Criterion | Slice | Files |");
    expect(unreadablePlanHeader(doc(`| Criterion | Slice | Files |\n${row}`, "## Options")), "no delimiter, other heading").toBe("| Criterion | Slice | Files |");
    expect(unreadablePlanHeader(doc(TABLE.replace(/\n\|[-| ]+\|\n/, "\n"))), "the parser's header with no delimiter is the parser's").toBeNull();
    // Any table under the heading, whatever its columns.
    expect(unreadablePlanHeader(doc("| SC | Task |\n|---|---|\n| SC-1 | s |\n")), "no Criterion column").toBe("| SC | Task |");
    expect(unreadablePlanHeader(doc("| Layer | Files |\n|---|---|\n| a | b |\n", "## Context")), "outside the section").toBeNull();
    expect(unreadablePlanHeader(doc("a | b\n---\n")), "a setext underline is no delimiter row").toBeNull();
    // #3827 finding 1: a quoted non-plan table's delimiter row is read through the same strip.
    expect(unreadablePlanHeader(doc("> | ID | Outcome | Files |\n> |---|---|---|\n> | C-1 | s | lib/x.ts |\n")), "quoted table, quoted delimiter").not.toBeNull();
    // Backticked and italic header cells are normalised like bold ones, so the plan header is still the plan header.
    const marked = (m: string) => `| ${m}Criterion${m} | ${m}Outcome${m} | ${m}Files${m} |\n|---|---|---|\n| SC-1 | s | lib/x.ts |\n`;
    for (const m of ["`", "*", "_"]) expect(unreadablePlanHeader(`# A\n\n## Plan\n\n${marked(m)}`), `marks ${m}`).not.toBeNull();
    // The heading readers go through the same strip: a quoted Decomposition heading opens the section.
    const plain = "| ID | Outcome | Files |\n|---|---|---|\n| C-1 | s | lib/x.ts |\n";
    expect(unreadablePlanHeader(`# A\n\n> ## Decomposition\n\n${plain}`), "quoted atx heading").toBe("| ID | Outcome | Files |");
    expect(unreadablePlanHeader(`# A\n\n> Decomposition\n> ---\n\n${plain}`), "quoted setext heading").toBe("| ID | Outcome | Files |");
    expect(unreadablePlanHeader(`# A\n\n> **Decomposition**\n\n${plain}`), "quoted bold heading").toBe("| ID | Outcome | Files |");
  });

  test("#3813 round 12: a fenced example header ahead of the real plan is not the plan, and a plan after an unclosed fence is refused", () => {
    const good = TABLE;
    const fenced = "```\n| Criterion | Outcome | Files |\n|---|---|---|\n| SC-9 | example | lib/e.ts |\n```\n\n";
    // The parser skips the quoted header and reads the real table's rows.
    const read = parseDecompositionPlan(`# ADR\n\n## Decomposition\n\n${fenced}${good}`);
    expect(read.rows.length, "the real table's rows are read").toBeGreaterThan(0);
    expect(read.rows.some(r => r.criterion === "SC-9"), "the fenced example is not a row").toBe(false);
    // Only a fenced header: nothing to read, UNMEASURED rather than the example as a plan.
    expect(parseDecompositionPlan(`# ADR\n\n${fenced}`).reading).toBe("UNMEASURED");
    // An unclosed fence: a plan-shaped table after it reads as code, so it is refused by name.
    const bad = "| Criterion | Slice | Files |\n|---|---|---|\n| SC-1 | s | lib/x.ts |\n";
    expect(unreadablePlanHeader(`# ADR\n\n## Decomposition\n\n\`\`\`\nquote\n${bad}`)).toBe("| Criterion | Slice | Files |");
    // An unclosed fence with no plan-shaped line after it is not refused.
    expect(unreadablePlanHeader("# ADR\n\n```\njust code\n")).toBeNull();
  });

  test("#3813: the real docs/adr/ tree holds no ADR this check would refuse", () => {
    const dir = join(import.meta.dir, "..", "docs", "adr");
    for (const name of readdirSync(dir).filter(n => /^ADR-.*\.md$/.test(n))) {
      expect(unreadablePlanHeader(readFileSync(join(dir, name), "utf-8")), name).toBeNull();
    }
  });

  test("it is refused with the switch off too, and when the status is quoted or capitalised", () => {
    for (const status of ["proposed", '"Proposed"', "PROPOSED"]) {
      const root = checkout({ "ADR-901-a-fixture.md": adr(status) });
      const r = run(SCRIPT, payload([{ path: ADR, changeType: "ADDED" }]), THIS_REPO, {}, root);
      expect(r.code, `${status}: ${r.err}`).toBe(REFUSE_EXIT);
      expect(r.err).toContain(ADR);
    }
  });

  test("an accepted or superseded ADR with a plan, and a proposed one with none, are not refused", () => {
    for (const [label, text] of [
      ["accepted", adr("accepted")],
      ["superseded", adr("superseded")],
      ["proposed, no table", adr("proposed", false)],
    ] as const) {
      const root = checkout({ "ADR-901-a-fixture.md": text });
      const r = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(r.code, `${label}: ${r.err}`).toBe(0);
      expect(r.out).toContain("closing references OK");
    }
  });

  test("the ADR template is not an ADR, so editing it is not refused", () => {
    const root = checkout({ "TEMPLATE.md": adr("proposed") });
    const r = run(SCRIPT, payload([{ path: "docs/adr/TEMPLATE.md", changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(0);
  });

  test("a proposed ADR the pull request does not change is not refused", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed") });
    const r = run(SCRIPT, payload([{ path: "lib/x.ts", changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(0);
  });

  test("an ADR the pull request deletes is not refused; one missing from the checkout without being deleted is UNMEASURED", () => {
    const root = checkout({});
    const deleted = run(SCRIPT, payload([{ path: ADR, changeType: "DELETED" }]), THIS_REPO, ON, root);
    expect(deleted.code, deleted.err).toBe(0);
    const missing = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(missing.code).toBe(REFUSE_EXIT);
    expect(missing.err).toContain("UNMEASURED");
    expect(missing.err).toContain(ADR);
    const mutant = run(buildMutant(), payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached the refusal and printed it").toContain(`${ADR} is changed by this pull request and is not in the checkout`);
  });

  // #3149: an accepted ADR the pull request changes is refused while its
  // Criteria quotes, its table and the spec lines disagree.
  test("#3149: a changed accepted ADR whose quote differs from its spec line is refused by name, and the mutant does not refuse", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("accepted").replace(QUOTE, `${QUOTE}, reworded`) });
    const real = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, {}, root);
    expect(real.code, real.err + real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain(ADR);
    expect(real.err).toContain('quotes SC-2737 as "a criterion, reworded", and specs/S-SPEC.md:5 states "a criterion"');
    const mutant = run(buildMutant(), payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, {}, root);
    expect(mutant.code, "the mutant should not refuse").toBe(0);
    expect(mutant.err, "the mutant reached the refusal and printed it").toContain("whose plan does not agree");
  });

  test("#3149: a superseded ADR that disagrees, and an accepted one the pull request does not change, are not refused", () => {
    const drift = (status: string) => adr(status).replace(QUOTE, `${QUOTE}, reworded`);
    const superseded = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, checkout({ "ADR-901-a-fixture.md": drift("superseded") }));
    expect(superseded.code, superseded.err).toBe(0);
    const untouched = run(SCRIPT, payload([{ path: "lib/x.ts", changeType: "MODIFIED" }]), THIS_REPO, ON, checkout({ "ADR-901-a-fixture.md": drift("accepted") }));
    expect(untouched.code, untouched.err).toBe(0);
  });

  // Review of #2945: only an ADR in the checkout that is proposed with a plan
  // can be refused, so a list cut short at 100 matters only when one of those
  // sits outside it. A large pull request with none is not held up.
  const base = (files: Array<{ path: string; changeType?: string }>) =>
    ({ number: 42, body: `Fixes #7${REVIEW_SECTION}`, files, closingIssuesReferences: [closes(7)], closingIssuesTotal: 1, commits: [], commitsTotal: 0, author: HUMAN, title: "fix: a thing", headRefName: "chore/no-issue-branch" });
  const CODE_ONLY = [{ path: "lib/x.ts", changeType: "MODIFIED" }];

  test("a list cut short, or with no total, is not refused when no ADR in the checkout is proposed or accepted with a plan", () => {
    const root = checkout({ "ADR-902-superseded.md": adr("superseded") });
    for (const extra of [{}, { filesTotal: 101 }]) {
      const r = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), ...extra }) }, THIS_REPO, ON, root);
      expect(r.code, `${JSON.stringify(extra)}: ${r.err}`).toBe(0);
    }
  });

  test("a list cut short, or with no total, is UNMEASURED when a proposed ADR with a plan is outside it", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed") });
    for (const extra of [{}, { filesTotal: 101 }]) {
      const r = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), ...extra }) }, THIS_REPO, ON, root);
      expect(r.code, JSON.stringify(extra)).toBe(REFUSE_EXIT);
      expect(r.err).toContain("UNMEASURED");
      expect(r.err).toContain(ADR);
      const mutant = run(buildMutant(), { [RAW]: JSON.stringify({ ...base(CODE_ONLY), ...extra }) }, THIS_REPO, ON, root);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain(`whether it changes \`${ADR}\``);
    }
  });

  test("a complete list that does not hold the proposed ADR is not refused", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed") });
    const r = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), filesTotal: 1 }) }, THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(0);
  });

  // #3827: a hidden file may be any ADR a later check reads. An accepted ADR with no plan table
  // is read by none of them, but one whose plan the parser cannot read is refused, so a cut list
  // beside an accepted ADR is UNMEASURED, and a complete one is not.
  test("#3827: a list cut short, or with no total, is UNMEASURED beside an accepted ADR a later check reads", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("accepted") });
    for (const extra of [{}, { filesTotal: 101 }]) {
      const r = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), ...extra }) }, THIS_REPO, ON, root);
      expect(r.code, JSON.stringify(extra)).toBe(REFUSE_EXIT);
      expect(r.err).toContain("UNMEASURED");
      expect(r.err).toContain(ADR);
      const mutant = run(buildMutant(), { [RAW]: JSON.stringify({ ...base(CODE_ONLY), ...extra }) }, THIS_REPO, ON, root);
      expect(mutant.code).toBe(0);
    }
    const complete = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), filesTotal: 1 }) }, THIS_REPO, ON, root);
    expect(complete.code, complete.err).toBe(0);
  });

  // #3876 (SC-2820): the step pages the files query, so the payload the command
  // reads holds all 101 paths. An ADR past the first 100 is then read: refused
  // by name, not passed and not an UNMEASURED guess.
  test("#3876: a 101-file list whose ADR is the 101st path is read, and refused as proposed", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed") });
    const hundred = Array.from({ length: 100 }, (_, i) => ({ path: `lib/f${i}.ts`, changeType: "MODIFIED" }));
    const full = { ...base([...hundred, { path: ADR, changeType: "MODIFIED" }]), filesTotal: 101 };
    const r = run(SCRIPT, { [RAW]: JSON.stringify(full) }, THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain("still says `status: proposed`");
    expect(r.err, "refused on the merits, not as a guess about a hidden file").not.toContain("UNMEASURED");
    const mutant = run(buildMutant(), { [RAW]: JSON.stringify(full) }, THIS_REPO, ON, root);
    expect(mutant.code).toBe(0);
  });

  test("#3876: a 101-file list that changes no ADR is not refused beside a proposed one", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("proposed") });
    const files = Array.from({ length: 101 }, (_, i) => ({ path: `lib/f${i}.ts`, changeType: "MODIFIED" }));
    const r = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(files), filesTotal: 101 }) }, THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(0);
  });

  // #2955: one reading for every reader. A table indented by up to three
  // spaces is a table to GFM, and a status none of the readers knows is
  // UNMEASURED, never "not proposed".
  test("#2955: a proposed ADR whose plan table is indented by one to three spaces is refused like a flush one", () => {
    for (const n of [1, 3]) {
      const indented = TABLE.split("\n").map(l => (l === "" ? l : " ".repeat(n) + l)).join("\n");
      const root = checkout({ "ADR-901-a-fixture.md": adr("proposed").replace(TABLE, indented) });
      const r = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(r.code, `${n} spaces: ${r.err}`).toBe(REFUSE_EXIT);
      expect(r.err).toContain(`${ADR}\`, an ADR that carries a Decomposition`);
    }
  });

  test("#2955: a changed ADR whose status is none of the known ones is UNMEASURED, naming the value, and the mutant does not refuse", () => {
    for (const [status, table] of [["acepted", true], ["draft", false]] as const) {
      const root = checkout({ "ADR-901-a-fixture.md": adr(status, table) });
      const real = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(real.code, `${status}: ${real.err}${real.out}`).toBe(REFUSE_EXIT);
      expect(real.err).toContain("UNMEASURED");
      expect(real.err).toContain(`"${status}"`);
      expect(real.err).toContain(ADR);
      const mutant = run(buildMutant(), payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(mutant.code, "the mutant should not refuse").toBe(0);
      expect(mutant.err, "the mutant reached the refusal and printed it").toContain(`declares status "${status}"`);
    }
  });

  test("#2955, review of #2959: a changed ADR with no `status:` key, or one spelled `Status:`, is UNMEASURED, not \"no status\"", () => {
    for (const [label, text] of [
      ["no status key", adr(null)],
      ["Status: proposed", adr(null).replace("doc-type: adr", "doc-type: adr\nStatus: proposed")],
      // Round 2: no frontmatter at all, the status only in the body.
      ["no frontmatter", adr("proposed").replace(/^---\n[\s\S]*?\n---\n/, "status: proposed\n")],
    ] as const) {
      const root = checkout({ "ADR-901-a-fixture.md": text });
      const r = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(r.code, `${label}: ${r.err}`).toBe(REFUSE_EXIT);
      expect(r.err).toContain("UNMEASURED");
      expect(r.err).toContain("declares no `status:` key");
      expect(r.err).toContain(ADR);
    }
  });

  test("#2955: an unreadable status the pull request does not change is not refused, unless a list cut short may hide it", () => {
    const root = checkout({ "ADR-901-a-fixture.md": adr("acepted") });
    const complete = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), filesTotal: 1 }) }, THIS_REPO, ON, root);
    expect(complete.code, complete.err).toBe(0);
    const cut = run(SCRIPT, { [RAW]: JSON.stringify({ ...base(CODE_ONLY), filesTotal: 101 }) }, THIS_REPO, ON, root);
    expect(cut.code, cut.err).toBe(REFUSE_EXIT);
    expect(cut.err).toContain("UNMEASURED");
    expect(cut.err).toContain(ADR);
  });
  // #2964: a plain index note in docs/adr is not an ADR, so an edit to it is
  // not refused for its missing `status:`. An ADR whose frontmatter never
  // closes still is, by name.
  test("#2964: a pull request that edits only a docs/adr note with no frontmatter and no plan passes", () => {
    const root = checkout({ "README.md": "# Decisions\n\nAn index of this folder.\n", "ADR-901-a-fixture.md": adr("accepted") });
    const r = run(SCRIPT, payload([{ path: "docs/adr/README.md", changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toContain("README.md");
  });

  test("#2964: a changed ADR whose frontmatter never closes is UNMEASURED, though its body says accepted", () => {
    for (const [label, text] of [
      ["no closing fence", adr("accepted").replace("doc-type: adr\nstatus: accepted\n---\n", "doc-type: adr\n\nstatus: accepted\n")],
      // Round 1: the close mistyped as `----`, and a body `---` rule further down.
      ["mistyped close, body rule", adr("accepted").replace("doc-type: adr\nstatus: accepted\n---\n", "doc-type: adr\n----\nstatus: accepted\n\n---\n")],
    ] as const) {
      const root = checkout({ "ADR-901-a-fixture.md": text });
      const r = run(SCRIPT, payload([{ path: ADR, changeType: "MODIFIED" }]), THIS_REPO, ON, root);
      expect(r.code, `${label}: ${r.err}`).toBe(REFUSE_EXIT);
      expect(r.err).toContain("UNMEASURED");
      expect(r.err).toContain("never closes");
      expect(r.err).toContain(ADR);
    }
  });
});

/**
 * Covers SC-2827 (SPEC-TO-BOARD-PIPELINE-SPEC.md), ADR-031 decision 3.
 *
 * A dependency bump closes no issue. The update bot's pull request passes
 * when every file it changes is a dependency manifest or a file the scaffold
 * owns, and the bot is read off GitHub's `author` node: account type and
 * login, both. A person's pull request changing the same files, an account
 * that only looks like the bot, and a title, label or branch saying
 * "renovate" are all still refused, and so is the bot's pull request once it
 * changes any other file. Every case runs with the switch on.
 */
describe("SC-2827: closing-references passes a dependency bump the update bot opened", () => {
  const bump = (files: string[], author: unknown = RENOVATE, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      number: 3112,
      body: "This PR contains the following updates: typescript 5.9.3 -> 5.9.4\n",
      closingIssuesReferences: [],
      files: files.map(path => ({ path })),
      author,
      ...extra,
    });
  const BUMP_OK = "is a dependency bump renovate[bot] opened";

  test("the bot's bump of manifests and owned files passes, and says it passed as a bump", () => {
    for (const files of [
      ["package.json", "bun.lock"],
      [".bun-version"],
      ["Dockerfile", "Dockerfile.hero"],
      ["dashboard/package.json", "dashboard/bun.lock"],
      ["package.json", "AGENTS.md", ".github/workflows/closing-references.yml", ".claude/agents/marcus.md"],
    ]) {
      const r = run(SCRIPT, bump(files), THIS_REPO, ON);
      expect(r.code, `${files.join(", ")}: ${r.err}`).toBe(0);
      expect(r.out, files.join(", ")).toContain(BUMP_OK);
    }
  });

  test("a person's pull request changing the same files still owes a reference, and the mutant reaches that refusal", () => {
    const payload = bump(["package.json", "bun.lock"], HUMAN);
    const real = run(SCRIPT, payload, THIS_REPO, ON);
    expect(real.code).toBe(REFUSE_EXIT);
    expect(real.err).toContain("closes no issue");
    const mutant = run(buildMutant(), payload, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err).toContain("closes no issue");
    expect(mutant.out).not.toContain(BUMP_OK);
  });

  test("an account that only looks like the bot is refused", () => {
    for (const author of [
      { login: "renovate", __typename: "User" },
      // A login GraphQL never gives a bot: REST's spelling in GraphQL's place.
      { login: "renovate[bot]", __typename: "User" },
      { login: "renovate[bot]", __typename: "Bot" },
      { login: "dependabot", __typename: "Bot" },
      { login: "renovate-approve", __typename: "Bot" },
      { login: "Renovate", __typename: "Bot" },
      // A deleted account reads as no author at all.
      null,
    ]) {
      const r = run(SCRIPT, bump(["package.json"], author), THIS_REPO, ON);
      expect(r.code, JSON.stringify(author)).toBe(REFUSE_EXIT);
      expect(r.err, JSON.stringify(author)).toContain("closes no issue");
    }
  });

  test("a title, label, branch or login field saying renovate does not make a person's pull request a bump", () => {
    const r = run(
      SCRIPT,
      bump(["package.json"], HUMAN, {
        title: "chore(deps): update dependency typescript to v5.9.4",
        headRefName: "renovate/typescript-5.x",
        labels: [{ name: "dependencies" }],
        authorLogin: "renovate[bot]",
        authorType: "Bot",
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("closes no issue");
  });

  test("ONE other file and the bot's pull request is an ordinary one again", () => {
    for (const files of [
      ["package.json", "lib/x.ts"],
      ["package.json.bak"],
      ["docs/bun.lock.md"],
      ["scripts/notDockerfile"],
      [".github/workflows/mine.yml"],
      // No files is not a bump.
      [],
    ]) {
      const r = run(SCRIPT, bump(files), THIS_REPO, ON);
      expect(r.code, `${files.join(", ")}: ${r.out}`).toBe(REFUSE_EXIT);
      expect(r.err, files.join(", ")).toContain("closes no issue");
    }
  });

  test("review of #3162: a bot bump whose file list GitHub cut short, or sent with no total, is UNMEASURED, never a bump", () => {
    // GitHub's files(first: 100): the first 100 all qualify, and the 101st,
    // never fetched, may be lib/x.ts. The exemption is a claim about EVERY file.
    const hundred = Array.from({ length: 100 }, (_, i) => `pkg${i}/package.json`);
    // #3172: a checkout holding no ADR. In the real tree, a proposed ADR with
    // a plan, which every ADR draft pull request carries, is refused first for
    // the same cut list, and this case's message never appears.
    const root = checkout({});
    for (const [label, payload] of [
      ["cut at 100 of 101", bump(hundred, RENOVATE, { filesTotal: 101 })],
      [
        "no filesTotal",
        {
          [RAW]: JSON.stringify({
            number: 3112,
            body: "Bump.\n",
            closingIssuesReferences: [],
            closingIssuesTotal: 0,
            files: [{ path: "package.json" }],
            commits: [],
            commitsTotal: 0,
            author: RENOVATE,
            headRefName: "renovate/bump",
          }),
        },
      ],
    ] as const) {
      const real = run(SCRIPT, payload, THIS_REPO, ON, root);
      expect(real.code, `${label}: ${real.out}`).toBe(REFUSE_EXIT);
      expect(real.err, label).toContain("UNMEASURED");
      expect(real.err, label).toContain("whether every file it changes is a dependency manifest");
      const mutant = run(buildMutant(), payload, THIS_REPO, ON, root);
      expect(mutant.code, label).toBe(0);
      expect(mutant.err, `${label}: the mutant reached the refusal`).toContain("whether every file it changes is a dependency manifest");
    }
    // The control: the same hundred files, every one fetched, is a bump.
    const whole = run(SCRIPT, bump(hundred, RENOVATE, { filesTotal: 100 }), THIS_REPO, ON, root);
    expect(whole.code, whole.err).toBe(0);
    expect(whole.out).toContain(BUMP_OK);
  });

  test("the exemption is step 4 only: the bot's bump carrying an inert reference is still refused", () => {
    const r = run(SCRIPT, bump(["package.json"], RENOVATE, { body: `${BACKTICKED}\n` }), THIS_REPO, ON);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).toContain("inside a code-span");
  });

  test("an ABSENT author is UNMEASURED, and the mutant does not refuse", () => {
    // Everything else in this payload passes: it closes an issue naming a
    // ticked criterion. Only the missing reading can refuse it.
    const payload = {
      [RAW]: JSON.stringify({
        number: 8,
        body: "Fixes #9\n",
        closingIssuesReferences: [closes(9)],
        closingIssuesTotal: 1,
        files: CODE,
        filesTotal: 1,
        commits: [],
        commitsTotal: 0,
        headRefName: "chore/no-issue-branch",
      }),
    };
    const real = run(SCRIPT, payload, THIS_REPO, ON);
    expect(real.code, real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain("carries no author");
    const mutant = run(buildMutant(), payload, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached the refusal and printed it").toContain("carries no author");
  });

  test("an author that is not GitHub's node is UNMEASURED, not a person", () => {
    for (const author of ["renovate[bot]", { login: "renovate" }, { __typename: "Bot" }, ["renovate", "Bot"]]) {
      const r = run(SCRIPT, bump(["package.json"], author), THIS_REPO, ON);
      expect(r.code, JSON.stringify(author)).toBe(REFUSE_EXIT);
      expect(r.err, JSON.stringify(author)).toContain("UNMEASURED");
      expect(r.err, JSON.stringify(author)).toContain("author");
    }
  });
});

/**
 * #3193 and #3129, ADR-033 decisions 1 to 3, and ADR-053: closing-references
 * reads the body for the project's test command with its output, and for a
 * `Pre-PR review` section, and names each one that is missing. The test output
 * is annotated and never refused (ADR-033 decision 2, ADR-053 decision 3); a
 * missing review section is refused (ADR-053), so those cases assert the exit
 * code beside the message, and run the mutant whose `REFUSE_EXIT` is zeroed.
 * What counts as each artefact is `test/pre-pr-evidence.test.ts`'s; these cases
 * are about the wiring: the warning's fixed prefix, the command read from the
 * checkout, the review read even when the command is not, and the exit.
 */
describe("#3193, #3129, ADR-053: a body missing its test output is annotated, one missing its review is refused", () => {
  const WARNING = `::warning title=Pre-PR evidence (not enforced)::${PRE_PR_EVIDENCE_PREFIX}`;
  const FENCE = "```";
  const REVIEWED = "\n## Pre-PR review\n\nA fresh-context subagent found nothing to fix.\n";
  const OUTPUT = `Fixes #9\n\n${FENCE}\n$ bun test test/x.test.ts\n 3 pass\n${FENCE}\n`;
  const SHOWN = `${OUTPUT}${REVIEWED}`;
  // `bareReview`: these cases are about the section, so the harness does not add one (see `withTotal`).
  const pr = (body: string, files: unknown[] = CODE, refs: unknown[] = [closes(9)], extra: object = {}) =>
    JSON.stringify({ number: 3193, body, closingIssuesReferences: refs, files, bareReview: true, ...extra });
  const warnings = (out: string) => out.split("\n").filter(l => l.startsWith(WARNING));

  test("a pull request that closes its issue and shows no output passes with the switch on, under one warning", () => {
    const r = run(SCRIPT, pr(`Fixes #9\n\nAll tests pass.\n${REVIEWED}`), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("closing references OK");
    expect(warnings(r.out), r.out).toHaveLength(1);
    expect(warnings(r.out)[0]).toContain("`bun test`");
  });

  test("one that shows its output but no review section is refused, naming the section, with the switch on or off, and the mutant does not refuse", () => {
    for (const env of [ON, {}]) {
      const r = run(SCRIPT, pr(OUTPUT), THIS_REPO, env);
      expect(r.code, r.err).toBe(REFUSE_EXIT);
      expect(r.err).toContain("CLOSING-REFERENCE REFUSED");
      expect(r.err).toContain("CRC-A2");
      expect(r.err).toContain("Pre-PR review");
      expect(r.out).not.toContain("closing references OK");
      // Refused, so it is not also printed as an annotation that says it is not enforced.
      expect(warnings(r.out), r.out).toHaveLength(0);
      const mutant = run(buildMutant(), pr(OUTPUT), THIS_REPO, env);
      expect(mutant.code).toBe(0);
      expect(mutant.err, "the mutant reached the refusal").toContain("CRC-A2");
    }
  });

  test("one that shows neither refuses for the review and still annotates the missing output", () => {
    const r = run(SCRIPT, pr("Fixes #9\n"), THIS_REPO, ON);
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain("CRC-A2");
    expect(warnings(r.out), r.out).toHaveLength(1);
    expect(warnings(r.out)[0]).toContain("CRC-A1");
  });

  test("the same pull request showing the command, its output and its review carries no such warning", () => {
    const r = run(SCRIPT, pr(SHOWN), THIS_REPO, ON);
    expect(r.code, r.err).toBe(0);
    expect(r.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
  });

  test("a refusal elsewhere is unchanged: the output warning is printed and the refusal still exits", () => {
    const r = run(SCRIPT, pr(`Some change.\n${REVIEWED}`, CODE, []), THIS_REPO, ON);
    expect(r.code).toBe(REFUSE_EXIT);
    expect(r.err).not.toContain("PRE-PR EVIDENCE");
    expect(warnings(r.out), r.out).toHaveLength(1);
  });

  test("#5189: the command is the base branch's own: a base whose test script is another command must show that one", () => {
    const base = treeWith(null, JSON.stringify({ scripts: { test: "npm test" } }));
    const head = checkout({});
    const bun = run(SCRIPT, pr(SHOWN), THIS_REPO, ON, head, ["--base-tree", base]);
    expect(bun.code, bun.err).toBe(0);
    expect(warnings(bun.out), bun.out).toHaveLength(1);
    expect(warnings(bun.out)[0]).toContain("`npm test`");
    const npm = run(SCRIPT, pr(SHOWN.replace("bun test", "npm test")), THIS_REPO, ON, head, ["--base-tree", base]);
    expect(npm.code, npm.err).toBe(0);
    expect(npm.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
  });

  test("#5320: the base config's dev.agentTestCmd wrapper line passes the test-output check beside dev.testCmd; without the key the same block is annotated", () => {
    const wrapped = SHOWN.replace("bun test", "scripts/check-unit-suite.sh");
    const head = checkout({});
    const config = (dev: object) => JSON.stringify({ dev });
    const withKey = treeWith(config({ testCmd: "bun test --isolate", agentTestCmd: "scripts/check-unit-suite.sh <changed test files>" }));
    const ok = run(SCRIPT, pr(wrapped), THIS_REPO, ON, head, ["--base-tree", withKey]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
    const without = treeWith(config({ testCmd: "bun test --isolate" }));
    const bare = run(SCRIPT, pr(wrapped), THIS_REPO, ON, head, ["--base-tree", without]);
    expect(warnings(bare.out), bare.out).toHaveLength(1);
    expect(warnings(bare.out)[0]).toContain("CRC-A1");
  });

  test("a session record and a pull request changing only docs/adr/ carry no warning and no refusal", () => {
    const record = run(SCRIPT, pr("State update.\n", [{ path: "project-state.json" }], []), THIS_REPO, ON);
    expect(record.code, record.err).toBe(0);
    expect(record.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
    const root = checkout({ "README.md": "# Decisions\n" });
    const adr = run(SCRIPT, pr("Fixes #9\n", [{ path: "docs/adr/README.md", changeType: "MODIFIED" }]), THIS_REPO, ON, root);
    expect(adr.code, adr.err).toBe(0);
    expect(adr.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
  });

  test("ADR-053 decision 2: a docs/adr/-only list GitHub cut short is annotated, never refused; a code path in a cut list is refused", () => {
    const root = checkout({ "README.md": "# Decisions\n" });
    const adrs = [{ path: "docs/adr/README.md", changeType: "MODIFIED" }];
    const cut = run(SCRIPT, pr("Fixes #9\n", adrs, [closes(9)], { filesTotal: 101 }), THIS_REPO, ON, root);
    expect(cut.code, cut.err).toBe(0);
    expect(warnings(cut.out).some(w => w.includes("CRC-A2")), cut.out).toBe(true);
    const code = run(SCRIPT, pr("Fixes #9\n", [...adrs, ...CODE], [closes(9)], { filesTotal: 101 }), THIS_REPO, ON, root);
    expect(code.code, code.err).toBe(REFUSE_EXIT);
    expect(code.err).toContain("CRC-A2");
  });

  test("a config the checkout cannot read is not read at all (#5189): no warning, no crash, and the review is still read and still refused; a base one it cannot read is an UNMEASURED warning", () => {
    const root = checkout({});
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), "{ not json");
    const bare = run(SCRIPT, pr("Fixes #9\n"), THIS_REPO, ON, root);
    expect(bare.code, bare.err).toBe(REFUSE_EXIT);
    expect(bare.err).toContain("CRC-A2");
    expect(warnings(bare.out).filter(w => w.includes("UNMEASURED")), bare.out).toHaveLength(0);
    const badBase = ["--base-tree", treeWith("{ not json")];
    const unreadable = run(SCRIPT, pr("Fixes #9\n"), THIS_REPO, ON, root, badBase);
    expect(unreadable.code, unreadable.err).toBe(REFUSE_EXIT);
    expect(unreadable.err).toContain("CRC-A2");
    expect(warnings(unreadable.out).filter(w => w.includes("UNMEASURED")), unreadable.out).toHaveLength(2);
    const reviewed = run(SCRIPT, pr(`Fixes #9\n${REVIEWED}`), THIS_REPO, ON, root, badBase);
    expect(reviewed.code, reviewed.err).toBe(0);
    expect(warnings(reviewed.out), reviewed.out).toHaveLength(1);
    expect(warnings(reviewed.out)[0]).toContain("UNMEASURED");
  });

  // #5031: a consumer's BASE config can turn CRC-A2's refusal into an annotation. Offline, the base is the
  // directory `--base-tree` names (or nothing), so no case reaches GitHub (P-055).
  const OFF_CONFIG = JSON.stringify({ closingReferences: { prePrReview: "off" } });
  /** A tree whose `.claude/rungate/config.json` is `config`, standing for a branch's committed files. */
  const treeWith = (config: string | null, manifest: string | null = null): string => {
    const root = mkdtempSync(join(scratch, "tree-"));
    if (config !== null) {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate", "config.json"), config);
    }
    if (manifest !== null) writeFileSync(join(root, "package.json"), manifest);
    return root;
  };
  const withBase = (body: string, base: string | null, head: string | null, refs: unknown[] = [closes(9)]) =>
    run(SCRIPT, pr(body, CODE, refs), THIS_REPO, ON, head === null ? checkout({}) : head, base === null ? [] : ["--base-tree", base]);

  test("#5031: with the base config's prePrReview \"off\", a body with no review section is annotated, not refused, and the annotation names the key", () => {
    const r = withBase(OUTPUT, treeWith(OFF_CONFIG), null);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("closing references OK");
    const note = warnings(r.out).filter(w => w.includes("CRC-A2"));
    expect(note, r.out).toHaveLength(1);
    expect(note[0]).toContain("closingReferences.prePrReview");
    // The mutant (REFUSE_EXIT zeroed) is not what made this pass: the real script exited 0 and printed no refusal.
    expect(r.err).not.toContain("CRC-A2");
  });

  test("#5031: with the key absent from the base config, from no base config, or not exactly \"off\", the same body is refused as before", () => {
    const bases = [
      treeWith(JSON.stringify({ closingReferences: {} })),
      treeWith(JSON.stringify({ project: "x" })),
      treeWith(null),
      treeWith(JSON.stringify({ closingReferences: { prePrReview: "OFF" } })),
      treeWith(JSON.stringify({ closingReferences: { prePrReview: false } })),
    ];
    for (const base of bases) {
      const r = withBase(OUTPUT, base, null);
      expect(r.code, r.err).toBe(REFUSE_EXIT);
      expect(r.err).toContain("CRC-A2");
    }
    const noTree = withBase(OUTPUT, null, null);
    expect(noTree.code, noTree.err).toBe(REFUSE_EXIT);
    expect(noTree.err).toContain("CRC-A2");
  });

  test("#5031: the pull request's own checkout cannot turn it off: only the base config is read", () => {
    const head = checkout({});
    mkdirSync(join(head, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(head, ".claude", "rungate", "config.json"), OFF_CONFIG);
    for (const base of [treeWith(null), treeWith(JSON.stringify({ closingReferences: { prePrReview: "on" } }))]) {
      const r = withBase(OUTPUT, base, head);
      expect(r.code, r.err).toBe(REFUSE_EXIT);
      expect(r.err).toContain("CRC-A2");
    }
    // And with no base given at all, a head that says off is still not read.
    const bare = withBase(OUTPUT, null, head);
    expect(bare.code, bare.err).toBe(REFUSE_EXIT);
  });

  test("#5031: a base config that cannot be read is an UNMEASURED warning and CRC-A2 still refuses", () => {
    const r = withBase(OUTPUT, treeWith("{ not json"), null);
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain("CRC-A2");
    expect(warnings(r.out).some(w => w.includes("UNMEASURED") && w.includes("closingReferences.prePrReview")), r.out).toBe(true);
  });

  test("#5031: GOAL-PREDICTED still refuses with the key off, and a body with its Predicted line and no review passes", () => {
    const base = treeWith(OFF_CONFIG);
    const goal = (body: string) =>
      run(SCRIPT, pr(body, CODE, [closes(9, THIS_REPO, `${SERVES}\nSource: goal (lane goal 2)\n`)]), THIS_REPO, ON, checkout({}), ["--base-tree", base]);
    const refused = goal(OUTPUT);
    expect(refused.code, refused.err).toBe(REFUSE_EXIT);
    expect(refused.err).toContain("GOAL-PREDICTED");
    expect(refused.err).not.toContain("CRC-A2");
    const passed = goal(`${OUTPUT}\nPredicted: the round count falls from 4.5 to 2 by 2027-01-15.\n`);
    expect(passed.code, passed.err).toBe(0);
  });

  // #5189: the test-output rule's command is the BASE branch's, so a pull request cannot rewrite the command its body must show.
  const testCmdConfig = (cmd: string) => JSON.stringify({ dev: { testCmd: cmd } });
  /** A checkout (the pull request's merge commit) whose own config sets `dev.testCmd`. */
  const headWithCmd = (cmd: string): string => {
    const head = checkout({});
    mkdirSync(join(head, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(head, ".claude", "rungate", "config.json"), testCmdConfig(cmd));
    return head;
  };
  const shows = (cmd: string) => `Fixes #9\n\n${FENCE}\n$ ${cmd}\n 3 pass\n${FENCE}\n${REVIEWED}`;
  const crcA1 = (out: string) => warnings(out).filter(w => w.includes("CRC-A1"));

  test("#5189: a checkout that names `true` does not change the command: the base's `bun test` is the one a body must show", () => {
    const base = treeWith(testCmdConfig("bun test"));
    const r = withBase(shows("true"), base, headWithCmd("true"));
    expect(r.code, r.err).toBe(0);
    expect(crcA1(r.out), r.out).toHaveLength(1);
    expect(crcA1(r.out)[0]).toContain("`bun test`");
    expect(crcA1(r.out)[0]).not.toContain("`true`");
  });

  test("#5189: the reverse: a body showing the base's `bun test` carries no warning while the checkout names `true`", () => {
    const base = treeWith(testCmdConfig("bun test"));
    const r = withBase(shows("bun test"), base, headWithCmd("true"));
    expect(r.code, r.err).toBe(0);
    expect(r.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
  });

  test("#5189: a base with no `dev.testCmd` and a manifest `scripts.test` uses that script; a base config's command beats the script", () => {
    const script = withBase(shows("bun test"), treeWith(null, JSON.stringify({ scripts: { test: "npm test" } })), null);
    expect(script.code, script.err).toBe(0);
    expect(crcA1(script.out), script.out).toHaveLength(1);
    expect(crcA1(script.out)[0]).toContain("`npm test`");
    const noKey = withBase(shows("bun test"), treeWith(JSON.stringify({ project: "x" }), JSON.stringify({ scripts: { test: "npm test" } })), null);
    expect(crcA1(noKey.out)[0]).toContain("`npm test`");
    const both = withBase(shows("make check"), treeWith(testCmdConfig("make check"), JSON.stringify({ scripts: { test: "npm test" } })), null);
    expect(both.code, both.err).toBe(0);
    expect(both.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
  });

  test("#5189: a base with neither a command nor a script uses `bun test`, whatever the checkout's manifest says", () => {
    const head = checkout({});
    writeFileSync(join(head, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
    const r = withBase(shows("true"), treeWith(null), head);
    expect(crcA1(r.out), r.out).toHaveLength(1);
    expect(crcA1(r.out)[0]).toContain("`bun test`");
  });

  test("#5189: a base package.json that does not parse is an UNMEASURED test-output warning, not the default `bun test`", () => {
    const r = withBase(shows("bun test"), treeWith(null, "{ not json"), headWithCmd("true"));
    expect(r.code, r.err).toBe(0);
    expect(crcA1(r.out), r.out).toHaveLength(1);
    expect(crcA1(r.out)[0]).toContain("UNMEASURED");
    expect(crcA1(r.out)[0]).toContain("package.json");
  });

  test("#5189: a base config that does not parse is an UNMEASURED test-output warning naming it; the checkout's command is not read", () => {
    const r = withBase(shows("true"), treeWith("{ not json"), headWithCmd("true"));
    expect(r.code, r.err).toBe(0);
    const a1 = crcA1(r.out);
    expect(a1, r.out).toHaveLength(1);
    expect(a1[0]).toContain("UNMEASURED");
    expect(a1[0]).toContain("base branch");
    // Neither the checkout's command nor the default was taken as the answer: the body showing `true` is not "shown".
    expect(a1[0]).not.toContain("`true`");
    expect(a1[0]).not.toContain("`bun test`");
  });
});

// #5201: `--body-file` checks a body file on its own, before `gh pr create`, with the reading CI uses.
describe("#5201: --body-file reads the pull request body before the pull request opens", () => {
  const FENCE = "```";
  const REVIEWED = "\n## Pre-PR review\n\nA fresh-context subagent found nothing to fix.\n";
  const BOTH = `Fixes #9\n\n${FENCE}\n$ bun test\n 3 pass\n${FENCE}\n${REVIEWED}`;
  const NEITHER = "Fixes #9\n\nWhat this does.\n";
  const A2 = `${PRE_PR_EVIDENCE_PREFIX} CRC-A2 not shown:`;
  const A1 = `${PRE_PR_EVIDENCE_PREFIX} CRC-A1 not shown:`;

  /** A `gh` that records every call and fails: a body-file run that reaches it has read the network. */
  const stubGh = (): { dir: string; log: string } => {
    const dir = mkdtempSync(join(scratch, "bf-gh-"));
    const log = join(dir, "gh.log");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
    return { dir, log };
  };
  const tree = (): string => {
    const root = mkdtempSync(join(scratch, "bf-tree-"));
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ dev: { testCmd: "bun test" } }));
    return root;
  };
  const bodyFile = (body: string): string => {
    const file = join(mkdtempSync(join(scratch, "bf-body-")), "body.md");
    writeFileSync(file, body);
    return file;
  };
  const check = (script: string, body: string, extra: string[] = [], env: Record<string, string> = {}) => {
    const gh = stubGh();
    const base: Record<string, string | undefined> = { ...process.env, PATH: `${gh.dir}:${process.env.PATH}`, ...env };
    delete base.GITHUB_TOKEN;
    delete base.GH_TOKEN;
    const r = spawnSync(process.execPath, [script, "--body-file", bodyFile(body), "--repo", THIS_REPO, "--base-tree", tree(), ...extra], {
      encoding: "utf-8",
      env: base,
      cwd: join(import.meta.dir, ".."),
    });
    return { code: r.status ?? -1, out: String(r.stdout ?? ""), err: String(r.stderr ?? ""), calls: existsSync(gh.log) ? readFileSync(gh.log, "utf-8") : "" };
  };

  test("a body with neither the review section nor the test block fails with CI's two lines, and the mutant does not", () => {
    const real = check(SCRIPT, NEITHER);
    expect(real.code, real.err + real.out).toBe(REFUSE_EXIT);
    expect(real.err).toContain(A2);
    expect(real.out + real.err).toContain(A1);
    expect(real.err).toContain("Pre-PR review");
    const mutant = check(buildMutant(), NEITHER);
    expect(mutant.code, "the mutant must not fail").toBe(0);
    expect(mutant.err, "the mutant reaches the refusal").toContain(A2);
  });

  test("a body with both parts passes, and says what it did not read", () => {
    const r = check(SCRIPT, BOTH);
    expect(r.code, r.err + r.out).toBe(0);
    expect(r.out).not.toContain(PRE_PR_EVIDENCE_PREFIX);
    expect(r.out).toContain("body file OK");
    expect(r.out).toContain("Not run");
    expect(r.out).toContain("closingIssuesReferences");
  });

  test("a body with the review section and no test block fails on the test-output reading alone", () => {
    const r = check(SCRIPT, `Fixes #9\n${REVIEWED}`);
    expect(r.code, r.err + r.out).toBe(REFUSE_EXIT);
    expect(r.err + r.out).toContain(A1);
    expect(r.err + r.out).not.toContain(A2);
    const mutant = check(buildMutant(), `Fixes #9\n${REVIEWED}`);
    expect(mutant.code, "the mutant must not fail").toBe(0);
    expect(mutant.err + mutant.out, "the mutant reaches the failure").toContain(A1);
  });

  test("a block that shows another command than the base branch's fails the test-output reading, so the test reads the base config", () => {
    const r = check(SCRIPT, `Fixes #9\n\n${FENCE}\n$ npm test\n 3 pass\n${FENCE}\n${REVIEWED}`);
    expect(r.code, r.err + r.out).toBe(REFUSE_EXIT);
    expect(r.err + r.out).toContain("`bun test`");
  });

  test("no network call is made and no token is needed: the stub gh is never run", () => {
    for (const body of [NEITHER, BOTH]) {
      const r = check(SCRIPT, body, [], { GITHUB_TOKEN: "", GH_TOKEN: "" });
      expect(r.err, "the body file was read, not an empty payload").not.toContain("payload is empty");
      expect(r.code, r.err + r.out).toBe(body === BOTH ? 0 : REFUSE_EXIT);
      expect(r.calls, "gh was called").toBe("");
    }
  });

  test("with no --base-tree the command is read from the local origin/main, still with no gh call", () => {
    const repo = mkdtempSync(join(scratch, "bf-git-"));
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf-8" });
    git("init", "-q");
    mkdirSync(join(repo, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(repo, ".claude", "rungate", "config.json"), JSON.stringify({ dev: { testCmd: "make check" } }));
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const gh = stubGh();
    const run1 = (body: string) =>
      spawnSync(process.execPath, [SCRIPT, "--body-file", bodyFile(body), "--repo", THIS_REPO], {
        encoding: "utf-8",
        env: { ...process.env, PATH: `${gh.dir}:${process.env.PATH}` },
        cwd: repo,
      });
    const bad = run1(BOTH);
    expect(bad.status, String(bad.stderr) + String(bad.stdout)).toBe(REFUSE_EXIT);
    expect(String(bad.stderr) + String(bad.stdout)).toContain("`make check`");
    const good = run1(`Fixes #9\n\n${FENCE}\n$ make check\n ok\n${FENCE}\n${REVIEWED}`);
    expect(good.status, String(good.stderr) + String(good.stdout)).toBe(0);
    expect(existsSync(gh.log)).toBe(false);
  });

  test("an unreadable body file is UNMEASURED and fails, never a clean read", () => {
    const r = spawnSync(process.execPath, [SCRIPT, "--body-file", join(scratch, "no-such-body.md"), "--base-tree", tree()], { encoding: "utf-8" });
    expect(r.status).toBe(REFUSE_EXIT);
    expect(String(r.stderr)).toContain("UNMEASURED");
    const m = spawnSync(process.execPath, [buildMutant(), "--body-file", join(scratch, "no-such-body.md"), "--base-tree", tree()], { encoding: "utf-8" });
    expect(m.status, "the mutant must not fail").toBe(0);
    expect(String(m.stderr)).toContain("UNMEASURED");
  });

  test("a checkout with no origin/main cannot read the base command: it fails as UNMEASURED, never OK", () => {
    const repo = mkdtempSync(join(scratch, "bf-nobase-"));
    spawnSync("git", ["-C", repo, "init", "-q"]);
    const args = [SCRIPT, "--body-file", bodyFile(NEITHER.replace("What this does.", `\n${FENCE}\n\$ bun test\n${FENCE}`) + REVIEWED)];
    const r = spawnSync(process.execPath, args, { encoding: "utf-8", cwd: repo });
    expect(r.status, String(r.stderr) + String(r.stdout)).toBe(REFUSE_EXIT);
    expect(String(r.stderr)).toContain("UNMEASURED");
    expect(String(r.stdout)).not.toContain("body file OK");
    const m = spawnSync(process.execPath, [buildMutant(), ...args.slice(1)], { encoding: "utf-8", cwd: repo });
    expect(m.status, "the mutant must not fail").toBe(0);
    expect(String(m.stderr)).toContain("UNMEASURED");
  });

  test("--body-file with no value is refused, not read as a payload on stdin", () => {
    const r = spawnSync(process.execPath, [SCRIPT, "--body-file"], { encoding: "utf-8", input: "" });
    expect(r.status).toBe(REFUSE_EXIT);
    expect(String(r.stderr)).toContain("names no file");
  });

  // A base that names nothing must be refused, never read as "every file absent" (CRC-A1 would fall back to `bun test`).
  const withBaseFlags = (script: string, flags: string[]) =>
    spawnSync(process.execPath, [script, "--body-file", bodyFile(BOTH), "--repo", THIS_REPO, ...flags], {
      encoding: "utf-8",
      cwd: join(import.meta.dir, ".."),
    });

  test("a --base-tree naming a missing, empty, or valueless directory is refused, and the mutant is not", () => {
    const missing = join(scratch, "bf-no-such-tree");
    const empty = mkdtempSync(join(scratch, "bf-empty-"));
    for (const flags of [["--base-tree", missing], ["--base-tree", empty], ["--base-tree", ""], [`--base-tree=${missing}`], ["--base-tree="], ["--base-tree"]]) {
      const real = withBaseFlags(SCRIPT, flags);
      expect(real.status, `${flags.join(" ")}: ${real.stderr}${real.stdout}`).toBe(REFUSE_EXIT);
      expect(String(real.stderr)).toMatch(/--base-tree|could not be read/);
    }
    const mutant = withBaseFlags(buildMutant(), ["--base-tree", missing]);
    expect(mutant.status).toBe(0);
  });

  test("--base-tree=<dir> names the directory the same as the spaced form", () => {
    const r = withBaseFlags(SCRIPT, [`--base-tree=${tree()}`]);
    expect(r.status, r.stderr + r.stdout).toBe(0);
  });
});

/**
 * #5261: a slice of a multi-slice card (asaCommandCenter PR #3342, "slice 1 (groups A and B of the
 * PLAN at #3316)", `Fixes #3316`) listed #3316 in closingIssuesReferences, passed, and its merge
 * closed the card with 21 files left. Refused whatever the switch says: it closes live work.
 */
describe("#5261: a slice pull request that closes the card it is a slice of is refused", () => {
  const MARKER = "calls itself a slice";
  const pr = (over: Record<string, unknown>) =>
    JSON.stringify({
      number: 3342,
      title: "SC-149 baseline slice 1 (groups A and B of the PLAN at #3316)",
      headRefName: "w/3316-nuc-w1",
      body: "Slice 1 (groups A and B of the PLAN at #3316).\n\nFixes #3316\n",
      closingIssuesReferences: [closes(3316)],
      files: CODE,
      ...over,
    });

  test("PR #3342's shape is refused naming the slice issue and `last slice`, switch ON or OFF, and the mutant does not refuse", () => {
    const p = pr({});
    for (const env of [ON, {}]) {
      const real = run(SCRIPT, p, THIS_REPO, env);
      expect(real.code, real.out).toBe(REFUSE_EXIT);
      expect(real.err).toContain(MARKER);
      expect(real.err).toContain("last slice of #3316");
      expect(real.err).toContain("Part of #3316");
    }
    const mutant = run(buildMutant(), p, THIS_REPO, ON);
    expect(mutant.code).toBe(0);
    expect(mutant.err, "the mutant reached this refusal and printed it").toContain(MARKER);
  });

  test("the slice closing its own slice issue and saying Part of #3316 passes", () => {
    const r = run(
      SCRIPT,
      pr({
        headRefName: "w/5300-nuc-w1",
        body: "Slice 1 (groups A and B of the PLAN at #3316).\n\nFixes #5300\nPart of #3316\n",
        closingIssuesReferences: [closes(5300)],
      }),
      THIS_REPO,
      ON,
    );
    expect(r.code, r.out).toBe(0);
  });

  test("the last slice of #3316, saying so, closes #3316", () => {
    const r = run(SCRIPT, pr({ body: "Slice 3 (groups E and F of the PLAN at #3316).\n\nThe last slice of #3316.\n\nFixes #3316\n" }), THIS_REPO, ON);
    expect(r.code, r.out).toBe(0);
  });
});
