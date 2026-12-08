/**
 * Covers SC-2738, SC-2744 (SPEC-TO-BOARD-PIPELINE-SPEC.md): merging an ADR whose
 * status changes to accepted places its plan on the board with no command
 * typed by hand, and `rungate scaffold` writes the workflow that does it
 * (#2046, ADR-014 row 3), so a consumer gets it and this repository's copy is
 * the generated one.
 *
 * ADR-013 row 5. Until this shipped, step 4 of the four-step process was a
 * person remembering five commands in order — `plan-spec`, `plan-issues
 * --decompose`, `plan-deps`, `board-mirror`, `board-ready --top-up` — and the
 * first ADR-013 dry run found the order links had never been written.
 *
 * Three layers, each executed rather than described:
 *
 *   1. `newlyAccepted` — the one decider for "did this push accept it".
 *   2. `plan-issues --accepted-since <sha>` against a real git history, so the
 *      read of the ADR at the earlier commit is inside what is measured.
 *   3. The GENERATED workflow, parsed: the trigger, the order of the six
 *      steps, and which credential each step holds — and the committed copy
 *      compared with what the generator writes.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { adrPlacement, adrStatus, closedIssueCounts, newlyAccepted, SUCCESSOR_ISSUE_MARKER, trustedAuthored } from "../lib/issue-decomposition";
import { TRUSTED_ASSOCIATIONS, WORKFLOW_BOT_LOGIN } from "../lib/github";
import { REFUSAL_EXIT, hasUnreadablePlanTable, main as planIssuesMain } from "../scripts/plan-issues";
import { CLI_COMMANDS } from "../lib/cli-commands";
import { actionRef } from "../lib/workflow-actions";
import {
  ADR_ACCEPTED_COMMANDS,
  ADR_ACCEPTED_DISPATCH_JOB,
  ADR_ACCEPTED_JOB,
  ADR_ACCEPTED_WORKFLOW_FILE,
  MEMBERSHIP_STEP,
  boardInput,
  buildMergedGateScript,
  mergeWorkflowWarning,
} from "../lib/scaffold/adr-accepted-workflow";
import { CRITERION_LABEL_JOB, CRITERION_LABEL_WORKFLOW_FILE, CRITERION_SWEEP_STEP_ID } from "../lib/scaffold/criterion-label-workflow";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { workflowCensus } from "../lib/scaffold/workflow-census";

const ROOT = join(import.meta.dir, "..");

const adr = (status: string, table = true) =>
  [
    "---",
    "doc-type: adr",
    `status: ${status}`,
    "---",
    "",
    "# ADR-099 — a decision",
    "",
    ...(table
      ? [
          "| Criterion | Outcome | Files | Milestone | Blocked by |",
          "|---|---|---|---|---|",
          "| CRC-C2 | a row this ADR plans | lib/a.ts | — | — |",
        ]
      : ["No decomposition: this ADR decides and files nothing."]),
    "",
  ].join("\n");

/** A decision-only ADR's section, as docs/adr/TEMPLATE.md leaves it (ADR-019, -038, -041, -042): prose, no table (#3814). */
const PROSE_PLAN = ["", "## Decomposition", "", "None: this ADR decides and files nothing. On merge adr-accepted.yml places nothing.", ""].join("\n");

/** A `## Decomposition` section whose table has no Criterion | Outcome header, so the reader finds none (#3814). */
const UNREADABLE_PLAN = [
  "",
  "## Decomposition",
  "",
  "| Criterion | Slice | Files |",
  "|---|---|---|",
  "| SC-1 | split the repo | lib/a.ts |",
  "",
].join("\n");

describe("SC-2738: newlyAccepted reads the frontmatter status at both ends", () => {
  test("SC-2738: proposed → accepted is a new acceptance", () => {
    expect(newlyAccepted(adr("proposed"), adr("accepted"))).toBe(true);
  });

  test("SC-2738: a file that did not exist before and lands accepted is a new acceptance", () => {
    expect(newlyAccepted(null, adr("accepted"))).toBe(true);
  });

  test("SC-2738: accepted → accepted is NOT — an edit to an accepted ADR re-files nothing", () => {
    expect(newlyAccepted(adr("accepted"), adr("accepted"))).toBe(false);
  });

  test("SC-2738: accepted → superseded, and proposed → proposed, are not acceptances", () => {
    expect(newlyAccepted(adr("accepted"), adr("superseded"))).toBe(false);
    expect(newlyAccepted(adr("proposed"), adr("proposed"))).toBe(false);
  });

  test("SC-2738: quotes and case are spelling — `\"accepted\"` and `Accepted` are accepted", () => {
    // Security review of #2009: an exact-match read skipped these silently,
    // with a green run and nothing placed.
    expect(newlyAccepted(adr("proposed"), adr('"accepted"'))).toBe(true);
    expect(newlyAccepted(adr("proposed"), adr("Accepted"))).toBe(true);
    expect(newlyAccepted(adr("'accepted'"), adr("accepted"))).toBe(false);
  });

  test("SC-2738: only the FRONTMATTER decides — a body line reading `status: accepted` does not", () => {
    const body = adr("proposed").replace("# ADR-099 — a decision", "# ADR-099\n\nstatus: accepted");
    expect(adrStatus(body)).toBe("proposed");
    expect(newlyAccepted(adr("proposed"), body)).toBe(false);
    // And a file with no frontmatter is not accepted. Review of #2959: it is
    // UNMEASURED, never "no status".
    expect(adrStatus("status: accepted\n")).toEqual({ unmeasured: null });
    // Frontmatter with no status, and the body says accepted: still not accepted.
    // Review of #2959: a frontmatter with no `status:` key is UNMEASURED, not "no status".
    expect(adrStatus("---\ndoc-type: adr\n---\n\nstatus: accepted\n")).toEqual({ unmeasured: null });
    expect(newlyAccepted(adr("proposed"), "---\ndoc-type: adr\n---\n\nstatus: accepted\n")).toBe(false);
  });
});

/** An ADR whose Decomposition holds exactly these rows, each `[criterion, outcome]` or a raw line. */
const adrRows = (status: string, rows: Array<[string, string] | string>, prose = "") =>
  [
    "---",
    "doc-type: adr",
    `status: ${status}`,
    "---",
    "",
    "# ADR-099 — a decision",
    "",
    prose,
    "| Criterion | Outcome | Files | Milestone | Blocked by |",
    "|---|---|---|---|---|",
    ...rows.map(r => (typeof r === "string" ? r : `| ${r[0]} | ${r[1]} | lib/a.ts | — | — |`)),
    "",
  ].join("\n");

describe("#2366: an accepted ADR's Decomposition can grow, and only its new rows are placed", () => {
  const outcomes = (p: ReturnType<typeof adrPlacement>) => p.rows.map(r => r.outcome);

  test("GR-1: newly accepted places every row, as SC-2738 already reads it", () => {
    const p = adrPlacement(adrRows("proposed", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]]), adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]]));
    expect(p.kind).toBe("accepted");
    expect(outcomes(p)).toEqual(["a first planned row", "a second planned row"]);
    expect(adrPlacement(null, adrRows("accepted", [["CRC-C2", "a first planned row"]])).kind).toBe("accepted");
  });

  test("GR-2: accepted before and after with a row added places only that row", () => {
    const p = adrPlacement(
      adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]]),
      adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"], ["CRC-C2", "a third row added after acceptance"]]),
    );
    expect(p.kind).toBe("grew");
    expect(outcomes(p)).toEqual(["a third row added after acceptance"]);
  });

  test("GR-3: an edit to an accepted ADR that adds no row places nothing — SC-2738's case is unchanged", () => {
    const p = adrPlacement(adrRows("accepted", [["CRC-C2", "a first planned row"]]), adrRows("accepted", [["CRC-C2", "a first planned row"]], "A paragraph added later."));
    expect(p.kind).toBe("none");
    expect(p.rows).toEqual([]);
  });

  test("GR-4: rows added while it is not accepted, or as it stops being accepted, place nothing", () => {
    expect(adrPlacement(adrRows("proposed", [["CRC-C2", "a first planned row"]]), adrRows("proposed", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]])).kind).toBe("none");
    expect(adrPlacement(adrRows("accepted", [["CRC-C2", "a first planned row"]]), adrRows("superseded", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]])).kind).toBe("none");
  });

  test("GR-5: a row's identity is its outcome, the title decompose files and dedupes by", () => {
    const p = adrPlacement(adrRows("accepted", [["CRC-C2", "a first planned row"]]), adrRows("accepted", [["CRC-C2", "a first planned row reworded later"]]));
    expect(p.kind).toBe("grew");
    expect(outcomes(p)).toEqual(["a first planned row reworded later"]);
  });

  test("GR-6: an added row the parser rejects still counts as growth, so decompose refuses it out loud", () => {
    // Judged on the table's lines, not its parsed rows: a rejected row is not
    // in `rows`, and growth read from rows alone would skip it in silence.
    const p = adrPlacement(adrRows("accepted", [["CRC-C2", "a first planned row"]]), adrRows("accepted", [["CRC-C2", "a first planned row"], "| CRC-C2 | no files named |  | — | — |"]));
    expect(p.kind).toBe("grew");
    expect(p.rows).toEqual([]);
  });

  test("GR-8: a row without its leading pipe is a table row, so growth and placement read the same table", () => {
    // GFM renders a row that omits its leading `|`, and parseDecompositionPlan
    // reads it; the growth check used to stop at it. An appended pipe-less row
    // was then no growth at all, and one already in the table hid every row
    // added after it. Found by the AI review of #2582.
    const appended = adrPlacement(
      adrRows("accepted", [["CRC-C2", "a first planned row"]]),
      adrRows("accepted", [["CRC-C2", "a first planned row"], "CRC-C2 | a row with no leading pipe | lib/b.ts | — | — |"]),
    );
    expect(appended.kind).toBe("grew");
    expect(outcomes(appended)).toEqual(["a row with no leading pipe"]);

    const hidden = adrPlacement(
      adrRows("accepted", [["CRC-C2", "a first planned row"], "CRC-C2 | a row with no leading pipe | lib/b.ts | — | — |"]),
      adrRows("accepted", [["CRC-C2", "a first planned row"], "CRC-C2 | a row with no leading pipe | lib/b.ts | — | — |", ["CRC-C2", "a row added after the pipe-less one"]]),
    );
    expect(hidden.kind).toBe("grew");
    expect(outcomes(hidden)).toEqual(["a row added after the pipe-less one"]);
  });

  test("GR-9: a row pasted twice is growth, so decompose refuses the duplicate out loud", () => {
    // The table's lines are counted, not collected into a set: a second,
    // byte-identical copy of a row is a line the earlier table had once, not
    // a line it already had. As a set it read as no growth, and the parser's
    // "appears twice" refusal never ran. Found by the AI review of #2582.
    const p = adrPlacement(
      adrRows("accepted", [["CRC-C2", "a first planned row"]]),
      adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a first planned row"]]),
    );
    expect(p.kind).toBe("grew");
    expect(p.rows).toEqual([]);
    // Moving rows around adds none.
    expect(adrPlacement(
      adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]]),
      adrRows("accepted", [["CRC-C2", "a second planned row"], ["CRC-C2", "a first planned row"]]),
    ).kind).toBe("none");
  });
});

describe("SC-2738: plan-issues --accepted-since lists what a push accepted", () => {
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-"));
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
      return r.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "docs", "adr"), { recursive: true });
    return { dir, git };
  }

  async function since(dir: string, sha: string) {
    const said: string[] = [];
    const errs: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      const code = await planIssuesMain(["--accepted-since", sha, "--project-root", dir]);
      return { code, out: said.join("\n"), err: errs.join("\n") };
    } finally {
      console.log = real.log;
      console.error = real.error;
    }
  }

  test("SC-2738: exactly the ADR this push accepted is listed — not the one already accepted", async () => {
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-098-old.md"), adr("accepted"));
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("proposed"));
      writeFileSync(join(dir, "docs/adr/ADR-100-decides.md"), adr("proposed", false));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("accepted"));
      writeFileSync(join(dir, "docs/adr/ADR-100-decides.md"), adr("accepted", false));
      writeFileSync(join(dir, "docs/adr/ADR-101-born.md"), adr("accepted"));
      git("add", "-A");
      git("commit", "-q", "-m", "accept");

      const r = await since(dir, before);
      expect(r.code).toBe(0);
      // ADR-098 was accepted already; ADR-100 was accepted but plans nothing.
      expect(r.out.split("\n").filter(Boolean)).toEqual([
        "docs/adr/ADR-099-new.md",
        "docs/adr/ADR-101-born.md",
      ]);
      expect(r.err).toContain("ADR-100-decides.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2738 (#3814): an accepted ADR with a Decomposition section the parser cannot read REFUSES — it is not 'nothing to place'", async () => {
    // hornjason/fleetglass run 47542804573: the ADR had a `## Decomposition`
    // section, the reader found no table in it, said "nothing to place" on
    // stderr, and the job completed success with nothing placed.
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("proposed"));
      writeFileSync(join(dir, "docs/adr/ADR-102-unreadable.md"), adr("proposed", false));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("accepted"));
      writeFileSync(join(dir, "docs/adr/ADR-102-unreadable.md"), adr("accepted", false) + UNREADABLE_PLAN);
      git("add", "-A");
      git("commit", "-q", "-m", "accept");

      const r = await since(dir, before);
      expect(r.code).toBe(REFUSAL_EXIT);
      expect(r.err).toContain("UNMEASURED — docs/adr/ADR-102-unreadable.md");
      expect(r.err).toContain("Decomposition");
      // The readable one is still listed; the refusal is about the other.
      expect(r.out.split("\n").filter(Boolean)).toEqual(["docs/adr/ADR-099-new.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2738 (#3814) CONTROL: an accepted ADR whose Decomposition section is prose (the template's decision-only shape) still passes", async () => {
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-103-prose.md"), adr("proposed", false) + PROSE_PLAN);
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-103-prose.md"), adr("accepted", false) + PROSE_PLAN);
      git("add", "-A");
      git("commit", "-q", "-m", "accept");
      const r = await since(dir, before);
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toContain("nothing to place");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2738 (#3814): hasUnreadablePlanTable reads the section's table, not the heading, and not a fenced one", () => {
    expect(hasUnreadablePlanTable(adr("accepted", false) + UNREADABLE_PLAN)).toBe(true);
    expect(hasUnreadablePlanTable(adr("accepted", false) + PROSE_PLAN)).toBe(false);
    expect(hasUnreadablePlanTable(adr("accepted", false))).toBe(false);
    // A table under a LATER heading of the same level is not the section's.
    expect(hasUnreadablePlanTable(adr("accepted", false) + PROSE_PLAN + "\n## Consequences\n\n| a | b |\n|---|---|\n| 1 | 2 |\n")).toBe(false);
    // A table quoted in a fence is an example, not a plan.
    expect(hasUnreadablePlanTable(adr("accepted", false) + PROSE_PLAN + "\n```\n| a | b |\n|---|---|\n```\n")).toBe(false);
  });

  test("SC-2738 (#3814): a table with no outer pipes is still a table, and a longer closing fence still closes", () => {
    const head = adr("accepted", false);
    const bare = "\n## Decomposition\n\nCriterion | Slice | Files\n--- | --- | ---\nSC-1 | split the repo | lib/a.ts\n";
    expect(hasUnreadablePlanTable(head + bare)).toBe(true);
    // Prose with one pipe and a thematic break below it is not a table.
    expect(hasUnreadablePlanTable(head + "\n## Decomposition\n\nchoose a | b\n---\nmore prose\n")).toBe(false);
    // A four-backtick close of a three-backtick fence ends the fence; the
    // unreadable table after it is read, not blanked with the later fence.
    const longClose = "\n```\nquoted\n````\n" + bare + "\n```\nlater\n```\n";
    expect(hasUnreadablePlanTable(head + longClose)).toBe(true);
  });

  test("SC-2738 (#3814): heading spelling, a second section, and a readable header elsewhere do not hide an unreadable plan", () => {
    const head = adr("accepted", false);
    const bad = "| Criterion | Slice | Files |\n|---|---|---|\n| SC-1 | x | a.ts |\n";
    const good = "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n| SC-1 | x | a.ts | — | — |\n";
    for (const h of ["## Decompositions", "## decomposition", "## 4. Decomposition", "### Decomposition"]) {
      expect(hasUnreadablePlanTable(`${head}\n${h}\n\n${bad}`)).toBe(true);
    }
    // A second Decomposition section is read too.
    expect(hasUnreadablePlanTable(`${head}\n## Decomposition\n\nprose\n\n## Other\n\n## Decomposition\n\n${bad}`)).toBe(true);
    // A readable header in a fenced example elsewhere does not mask the real section.
    expect(hasUnreadablePlanTable(`${head}\n## Context\n\n\`\`\`\n${good}\`\`\`\n\n## Decomposition\n\n${bad}`)).toBe(true);
    // CONTROL: a readable table in the section passes.
    expect(hasUnreadablePlanTable(`${head}\n## Decomposition\n\n${good}`)).toBe(false);
  });

  test("SC-2738 (#3814) CONTROL: an accepted ADR with no Decomposition section still passes, and says so", async () => {
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-100-decides.md"), adr("proposed", false));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-100-decides.md"), adr("accepted", false));
      git("add", "-A");
      git("commit", "-q", "-m", "accept");
      const r = await since(dir, before);
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toContain("nothing to place");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SC-2738 CONTROL: a commit the clone does not hold REFUSES — it is not 'nothing was accepted'", async () => {
    // A shallow checkout cannot read the earlier commit. Reading every ADR
    // as absent there would list every accepted ADR in the repository and
    // re-run all of their plans.
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("accepted"));
      git("add", "-A");
      git("commit", "-q", "-m", "only");
      const r = await since(dir, "0123456789abcdef0123456789abcdef01234567");
      expect(r.code).toBe(REFUSAL_EXIT);
      expect(r.out).toBe("");
      expect(r.err).toMatch(/UNMEASURED/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2366 GR-7: an accepted ADR whose table grew is listed; one whose prose changed is not", async () => {
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-097-grows.md"), adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"]]));
      writeFileSync(join(dir, "docs/adr/ADR-098-prose.md"), adrRows("accepted", [["CRC-C2", "a first planned row"]]));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-097-grows.md"), adrRows("accepted", [["CRC-C2", "a first planned row"], ["CRC-C2", "a second planned row"], ["CRC-C2", "a third row added after acceptance"]]));
      writeFileSync(join(dir, "docs/adr/ADR-098-prose.md"), adrRows("accepted", [["CRC-C2", "a first planned row"]], "A paragraph added later."));
      git("add", "-A");
      git("commit", "-q", "-m", "grow");

      const r = await since(dir, before);
      expect(r.code).toBe(0);
      expect(r.out.split("\n").filter(Boolean)).toEqual(["docs/adr/ADR-097-grows.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2955: an ADR whose status none of the readers knows REFUSES, naming it and the value, and is never listed", async () => {
    // Read as "not accepted", a misspelled `accepted` placed nothing and said
    // nothing: the plan was simply never filed, on a green run.
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-099-typo.md"), adr("proposed"));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-099-typo.md"), adr("acepted"));
      git("add", "-A");
      git("commit", "-q", "-m", "typo");
      const r = await since(dir, before);
      expect(r.code, r.err).toBe(REFUSAL_EXIT);
      expect(r.out).not.toContain("ADR-099-typo.md");
      expect(r.err).toContain("UNMEASURED");
      expect(r.err).toContain("docs/adr/ADR-099-typo.md");
      expect(r.err).toContain(`"acepted"`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2955, review of #2959: an unreadable status this push did not touch holds up nothing", async () => {
    // Read as unmeasured on every run, one old ADR would stop every later plan from being placed.
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/ADR-098-old-typo.md"), adr("accepted, superseded by ADR-099"));
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("proposed"));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-099-new.md"), adr("accepted"));
      git("add", "-A");
      git("commit", "-q", "-m", "accept");
      const r = await since(dir, before);
      expect(r.code, r.err).toBe(0);
      expect(r.out.split("\n").filter(Boolean)).toEqual(["docs/adr/ADR-099-new.md"]);
      expect(r.err).not.toContain("ADR-098-old-typo.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("#2964: a note in docs/adr with no frontmatter and no plan is neither listed nor refused", async () => {
    const { dir, git } = repo();
    try {
      writeFileSync(join(dir, "docs/adr/README.md"), "# Decisions\n");
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/README.md"), "# Decisions\n\n- ADR-099: a decision\n");
      git("add", "-A");
      git("commit", "-q", "-m", "index");
      const r = await since(dir, before);
      expect(r.code, r.err).toBe(0);
      expect(r.out.trim()).toBe("");
      expect(r.err).not.toContain("README.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Scaffold a throwaway consumer with `board` in its config; hand back the generated adr-accepted.yml. */
function generated(board: Record<string, unknown> = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine" }): string {
  const root = mkdtempSync(join(tmpdir(), "rg-adr-accepted-"));
  try {
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board }),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
    createCiWorkflows(root, [], { force: true });
    const path = join(root, ".github", "workflows", ADR_ACCEPTED_WORKFLOW_FILE);
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("SC-2744: scaffold emits adr-accepted.yml as an owned workflow", () => {
  const yml = generated();

  test("a consumer's scaffold writes it, stamped as the harness's", () => {
    expect(yml, `scaffold wrote no ${ADR_ACCEPTED_WORKFLOW_FILE}`).not.toBe("");
    expect(yml).toContain("generated-sha:");
    expect(Object.keys((Bun.YAML.parse(yml) as any).jobs)).toEqual([ADR_ACCEPTED_JOB]);
  });

  test("it calls the published CLI, never a script path or a lib/ import a consumer does not have", () => {
    expect(yml, "a consumer has node_modules/rungate, not scripts/").not.toContain("bun scripts/");
    expect(yml, "a consumer has no ./lib to import at run time").not.toContain("./lib/");
    for (const cmd of ADR_ACCEPTED_COMMANDS) {
      expect(yml).toMatch(new RegExp(`bunx rungate@\\S+ ${cmd} `));
      expect(cmd in CLI_COMMANDS, `the workflow calls ${cmd}, which the CLI does not register`).toBe(true);
    }
  });

  test("every action is the reference lib/workflow-actions.ts declares for it", () => {
    const steps = (Bun.YAML.parse(yml) as any).jobs[ADR_ACCEPTED_JOB].steps as any[];
    const uses = steps.map(s => s.uses).filter(Boolean) as string[];
    expect(uses.map(u => u.split("@")[0])).toEqual(["actions/checkout", "oven-sh/setup-bun"]);
    // The YAML parser drops the trailing `# vN` comment actionRef appends.
    expect(uses.filter(u => u !== actionRef(u.split("@")[0]!).split(" #")[0])).toEqual([]);
  });

  test("this repository's copy is the generated one, untouched", () => {
    const row = workflowCensus(ROOT).files.find(f => f.name === ADR_ACCEPTED_WORKFLOW_FILE);
    expect(row?.status, row?.detail).toBe("generated-and-unchanged");
  });
});

/**
 * #2239 / SC-2738: a refusal before the board steps cannot skip them.
 *
 * An `if:` with no status function carries an implicit `success()`, so on
 * 2026-11-15 a `plan-deps` exit 1 — every engine issue in one phase — would
 * have skipped the Criteria column and the Ready top-up for every issue the
 * merge had just created. `phase-order.yml` already runs its writes on
 * `!cancelled()` for the same reason. Both board steps are idempotent, read
 * the whole board, and never depend on what an earlier step wrote.
 *
 * Quoted inside `${{ }}`: a bare YAML scalar starting with `!` is a tag.
 */
const BOARD_STEP_IF = "${{ !cancelled() && steps.accepted.outputs.any == 'true' }}";

describe("#2239: the board steps run whether or not an earlier step refused", () => {
  const doc = Bun.YAML.parse(generated()) as any;
  const steps: any[] = doc.jobs[ADR_ACCEPTED_JOB].steps;
  const runOf = (s: any) => String(s.run ?? "");

  test("#2239: board membership, the Criteria column and the Ready top-up carry !cancelled() and the acceptance gate", () => {
    const board = steps.filter(s => /board-init |board-mirror |board-ready /.test(runOf(s)));
    expect(board.map(s => s.name)).toEqual([MEMBERSHIP_STEP, "Criteria column on the board", "Top up Ready from the new issues"]);
    for (const s of board) expect(s.if, `${s.name} is skipped by an earlier refusal`).toBe(BOARD_STEP_IF);
  });

  test("#2239: the filing steps keep the implicit success() — a refused plan-spec stops plan-issues", () => {
    // The pair: without it the case above passes against a workflow that put
    // `!cancelled()` on every step, where a refused engine plan-spec would hand
    // plan-issues milestones that do not exist.
    const filing = steps.filter(s => /plan-spec "\$SPEC"|plan-issues --decompose/.test(runOf(s)));
    expect(filing.map(s => s.name)).toEqual(["Milestones from the engine spec's placement table", "Issues and blocked-by edges from each accepted ADR or merged plan"]);
    for (const s of filing) expect(s.if).toBe("steps.accepted.outputs.any == 'true'");
    // And neither swallows its own failure: a continue-on-error on decompose
    // would let placement run AND turn the job green (#4064).
    for (const s of filing) expect(s["continue-on-error"], s.name).toBeUndefined();
  });

  test("#4064: the placement steps run after a refused decompose, so a board-add refusal under GITHUB_TOKEN does not lose the milestones", () => {
    // Run 47921301478 (2026-12-07): plan-issues filed #4036 and #4037, its own
    // board add was refused under GITHUB_TOKEN, and every step below it was
    // skipped — the issues were never placed in a phase. --place and the
    // links read the whole tracker and write what is missing, so they depend on
    // no earlier step succeeding; the run is still red when decompose failed.
    const placement = steps.filter(s => /families\.tsv|plan-issues --place|plan-deps /.test(runOf(s)));
    // families read, per-family milestones, --place, links (engine prefix), links (each family).
    expect(placement).toHaveLength(5);
    for (const s of placement) expect(s.if, `${s.name} is skipped by a refused decompose`).toBe(BOARD_STEP_IF);
    // None of them swallows the failure with continue-on-error: the run stays red.
    for (const s of placement) expect(s["continue-on-error"], s.name).toBeUndefined();
  });
});

describe("#2895 review: links follow --place into every opted-in family", () => {
  test("a plan-deps loop over families.tsv runs after --place, not only the engine prefix", () => {
    const steps: any[] = (Bun.YAML.parse(generated()) as any).jobs[ADR_ACCEPTED_JOB].steps;
    const at = (re: RegExp) => steps.findIndex(s => re.test(String(s.run ?? "")));
    const place = at(/plan-issues --place/);
    const loop = steps.findIndex(s => /families\.tsv/.test(String(s.run ?? "")) && /plan-deps /.test(String(s.run ?? "")));
    expect(place).toBeGreaterThan(-1);
    expect(loop).toBeGreaterThan(place);
  });
});

describe("SC-2738: the generated workflow runs the six steps in order", () => {
  const doc = Bun.YAML.parse(generated()) as any;
  const job = doc.jobs[ADR_ACCEPTED_JOB];
  const steps: any[] = job.steps;
  const runOf = (s: any) => String(s.run ?? "");

  test("SC-2738: it fires on a push to main that touches docs/adr or docs/plans, and on nothing else", () => {
    expect(Object.keys(doc.on)).toEqual(["push"]);
    expect(doc.on.push.branches).toEqual(["main"]);
    expect(doc.on.push.paths).toEqual(["docs/adr/**", "docs/plans/**"]);
  });

  test("SC-2738: the earlier commit is fetched, or the acceptance read refuses on every run", () => {
    const checkout = steps.find(s => String(s.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout.with["fetch-depth"]).toBe(0);
  });

  test("SC-2738: the six board commands run in plan order, each after the acceptance read", () => {
    const order = [
      "plan-issues --accepted-since",
      "plan-spec ",
      "plan-issues --decompose",
      "plan-deps ",
      "board-init ",
      "board-mirror ",
      "board-ready ",
    ];
    const at = order.map(cmd => steps.findIndex(s => runOf(s).includes(cmd)));
    expect(at.every(i => i >= 0), `every command is present: ${JSON.stringify(at)}`).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // Every step after the read is gated on it, so an edit to an accepted ADR
    // runs nothing. The placement and board steps are ALSO not gated on the
    // filing steps before them (#4064 and #2239, below), so their condition
    // carries `!cancelled()`; only plan-spec and decompose keep success().
    for (const i of at.slice(1, 3)) expect(steps[i].if).toBe("steps.accepted.outputs.any == 'true'");
    for (const i of at.slice(3)) expect(steps[i].if).toBe(BOARD_STEP_IF);
    // #3202: membership comes first, so the Criteria column and the top-up see
    // the issues this run filed.
    expect(runOf(steps[at[4]])).toContain("--write");
    expect(runOf(steps[at[6]])).toContain("--top-up");
    expect(runOf(steps[at[6]])).toContain("--write");
  });

  test("SC-2738: the engine spec and family come from config, into the job's env", () => {
    expect(job.env).toEqual({ SPEC: "specs/ENGINE.md", PREFIX: "Engine" });
    const planSpec = steps.find(s => runOf(s).includes("plan-spec "));
    expect(runOf(planSpec)).toContain('"$SPEC"');
    expect(runOf(planSpec)).toContain('--prefix "$PREFIX"');
  });

  test("SC-2738: the board token reaches only the three board steps, through env", () => {
    // `RUNGATE_PROJECT_TOKEN` is never widened (ADR-013 row 5's note): the
    // issue, milestone and edge writes use the job's own GITHUB_TOKEN.
    const holders = steps
      .filter(s => JSON.stringify(s.env ?? {}).includes("secrets.RUNGATE_PROJECT_TOKEN"))
      .map(runOf);
    expect(holders).toHaveLength(3);
    expect(holders[0]).toContain("board-init ");
    expect(holders[1]).toContain("board-mirror ");
    expect(holders[2]).toContain("board-ready ");
    for (const s of steps) expect(runOf(s), "no secret is interpolated into a script line").not.toMatch(/\$\{\{\s*secrets\./);
    // plan-issues drops GH_TOKEN, so the issue writes get it as GITHUB_TOKEN.
    const decompose = steps.find(s => runOf(s).includes("plan-issues --decompose"));
    expect(decompose.env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(doc.permissions).toEqual({ contents: "read", issues: "write" });
  });

  test("SC-2738: the package is fetched by a step that holds no token, before any step that holds the PAT", () => {
    const firstBunx = steps.findIndex(s => runOf(s).includes("bunx rungate@"));
    expect(steps[firstBunx].id).toBe("accepted");
    expect(JSON.stringify(steps[firstBunx].env ?? {})).not.toContain("secrets.");
  });
});

describe("SC-2738: a closed issue stands for a row only when it is finished work by a trusted author", () => {
  // An ordinary person, so the association alone decides here; the plan's own
  // issues, filed by the workflow bot, are #2953's case in test/issue-decomposition.test.ts.
  const PERSON = { user_login: "someone", user_type: "User", body: null };
  // Security review of #2009: anyone can open an issue on a public repository
  // titled with a row's outcome and close it themselves.
  test("SC-2738: completed, by an owner, member or collaborator → counts", () => {
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(closedIssueCounts({ state_reason: "completed", author_association: a, ...PERSON })).toBe(true);
    }
  });

  // #2905: lib/issue-decomposition.ts spells the associations and the bot's
  // login itself (it imports nothing); lib/github.ts is the other copy.
  test("#2905: the decider agrees with lib/github.ts on every association and on the bot", () => {
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR", "NONE", "CONTRIBUTOR", "FIRST_TIMER", ""]) {
      expect(trustedAuthored({ association: a, login: "someone", type: "User", body: null }), a).toBe(TRUSTED_ASSOCIATIONS.has(a));
    }
    const successor = `${SUCCESSOR_ISSUE_MARKER} when #1 closed.`;
    expect(trustedAuthored({ association: "NONE", login: WORKFLOW_BOT_LOGIN, type: "Bot", body: successor })).toBe(true);
    expect(trustedAuthored({ association: "NONE", login: "dependabot[bot]", type: "Bot", body: successor })).toBe(false);
  });

  test("SC-2738: completed by a stranger does NOT count — the row is filed", () => {
    for (const a of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER"]) {
      expect(closedIssueCounts({ state_reason: "completed", author_association: a, ...PERSON })).toBe(false);
    }
  });

  test("SC-2738: closed as not planned or duplicate does NOT count, even by the owner", () => {
    for (const r of ["not_planned", "duplicate", null]) {
      expect(closedIssueCounts({ state_reason: r, author_association: "OWNER", ...PERSON })).toBe(false);
    }
  });
});

describe("SC-2738: an engine input that would read as something else is never written", () => {
  // The hand-written file read these at run time and guarded GITHUB_OUTPUT
  // against a newline (security review of #2009). The generator reads them at
  // scaffold time, so the guard moved with the read: an unwritable value is
  // not written, and the acceptance step refuses naming it.
  const acceptance = (board: Record<string, unknown>) => {
    const doc = Bun.YAML.parse(generated(board)) as any;
    const job = doc.jobs[ADR_ACCEPTED_JOB];
    return { env: job.env, run: String(job.steps.find((s: any) => s.id === "accepted").run) };
  };

  /** Run the acceptance step's script under bash -e, with a stub `bunx` that lists one accepted ADR. */
  const execute = (run: string, env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-step-"));
    try {
      // #4102: the step now reads git for changed plans, as it always runs inside a checkout.
      spawnSync("git", ["init", "-q"], { cwd: dir });
      writeFileSync(join(dir, "bunx"), "#!/bin/sh\necho docs/adr/ADR-099.md\n", { mode: 0o755 });
      const out = join(dir, "output");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-e", "-c", run], {
        cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, BEFORE: "abc", ...env },
        encoding: "utf-8",
      });
      return { status: r.status, stdout: r.stdout, output: readFileSync(out, "utf-8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("SC-2738: a newline or an Actions expression is refused by name, and the step refuses UNMEASURED", () => {
    expect(boardInput("engineSpec", "specs/A.md\nany=false")).toEqual({ value: null, why: "board.engineSpec contains a newline" });
    expect(boardInput("milestonePrefix", "${{ secrets.X }}").value).toBeNull();
    const { env, run } = acceptance({ engineSpec: "specs/A.md\nany=false", milestonePrefix: "Engine" });
    expect(env.SPEC, "the forged value reached the job's env").toBe("");
    const r = execute(run, { SPEC: env.SPEC, PREFIX: env.PREFIX });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("UNMEASURED — board.engineSpec contains a newline");
    expect(r.output, "the refusal wrote a GITHUB_OUTPUT key").not.toContain("any=");
  });

  test("SC-2738: an unset family refuses UNMEASURED naming the key", () => {
    const { run, env } = acceptance({ engineSpec: "specs/A.md" });
    const r = execute(run, { SPEC: env.SPEC, PREFIX: env.PREFIX });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("UNMEASURED — board.milestonePrefix is not set");
  });

  test("SC-2738 CONTROL: plain values pass, and the step says what it accepted", () => {
    const { run, env } = acceptance({ engineSpec: "specs/A.md", milestonePrefix: "Engine" });
    expect(run, "a configured project carries no refusal").not.toContain("UNMEASURED");
    const r = execute(run, { SPEC: env.SPEC, PREFIX: env.PREFIX });
    expect(r.status).toBe(0);
    expect(r.output).toBe("any=true\n");
  });
});

describe("a repository with no board: both board-field steps warn and pass instead of failing every accepted ADR", () => {
  const doc = Bun.YAML.parse(generated()) as any;
  const steps: any[] = doc.jobs[ADR_ACCEPTED_JOB].steps;
  const runIn = (script: string, bunx: string) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-board-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "bunx"), `#!/usr/bin/env bash\necho "$*" >> "${join(dir, "calls.log")}"\n${bunx}\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", script], { cwd: dir, encoding: "utf-8", env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/r", ACTOR: "someone", RUNNER_TEMP: dir } });
      const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8").trim().split("\n") : [];
      return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: calls.map(c => c.replace(/^rungate@\S+ /, "")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const noBoard = 'case "$*" in *board-id*) echo "UNMEASURED: no board — set board.id in the rungate config under /x. Nothing was printed." >&2; exit 2;; esac; exit 0';

  for (const [name, title, write] of [
    ["Criteria column on the board", "Criteria column", "board-mirror --project PVT_cfg --write"],
    ["Top up Ready from the new issues", "Ready top-up", "board-ready --repo o/r --project PVT_cfg --actor someone --top-up --write"],
  ] as const) {
    test(`${name}: no board configured is a warning and exit 0; a configured board is written`, () => {
      const run = String(steps.find(s => s.name === name)?.run ?? "");
      expect(run, `${name} is missing`).not.toBe("");
      const none = runIn(run, noBoard);
      expect(none.code, none.out).toBe(0);
      expect(none.out).toContain(`::warning title=${title}::UNMEASURED — no board is configured`);
      expect(none.calls).toStrictEqual(["board-id"]);
      const some = runIn(run, 'case "$*" in *board-id*) echo PVT_cfg;; esac; exit 0');
      expect(some.code, some.out).toBe(0);
      expect(some.calls).toStrictEqual(["board-id", write]);
    });
  }
});

/**
 * #3202 / SC-2738: the issues `place-the-plan` files reach the board.
 *
 * `board-intake.yml` adds an issue on `issues: opened`, and an issue
 * plan-issues creates with the job's GITHUB_TOKEN starts no workflow, so it
 * never ran for the plan's own issues. On 2026-11-30 an ADR merge filed four
 * issues and none reached the board until `board-init --write` was run by
 * hand. board-init owns membership (#2941), so the job runs it.
 */
describe("#3202: an accepted ADR's issues are put on the board by the run that files them", () => {
  const doc = Bun.YAML.parse(generated()) as any;
  const steps: any[] = doc.jobs[ADR_ACCEPTED_JOB].steps;
  const step = steps.find(s => s.name === MEMBERSHIP_STEP);

  test("#3202: the membership step runs board-init --write after the issues are filed, holding the board token", () => {
    expect(step, `${MEMBERSHIP_STEP} is missing`).toBeDefined();
    const run = String(step.run);
    expect(run).toMatch(/bunx rungate@\S+ board-init --repo "\$GITHUB_REPOSITORY" --write/);
    const filed = steps.findIndex(s => String(s.run ?? "").includes("plan-issues --decompose"));
    expect(steps.indexOf(step)).toBeGreaterThan(filed);
    // board-init reads GITHUB_TOKEN (or GH_TOKEN); the job's own token cannot write a project.
    expect(step.env.GITHUB_TOKEN).toBe("${{ secrets.RUNGATE_PROJECT_TOKEN }}");
  });

  /** Run the step's script under bash -e with a stub bunx that logs each call. */
  const runIn = (bunx: string, env: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-membership-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "bunx"), `#!/usr/bin/env bash\necho "$*" >> "${join(dir, "calls.log")}"\n${bunx}\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", String(step.run)], {
        cwd: dir,
        encoding: "utf-8",
        env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/r", RUNNER_TEMP: dir, ...env },
      });
      const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf-8").trim().split("\n") : [];
      return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: calls.map(c => c.replace(/^rungate@\S+ /, "")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const noBoard = 'case "$*" in *board-id*) echo "UNMEASURED: no board — set board.id in the rungate config under /x. Nothing was printed." >&2; exit 2;; esac; exit 0';

  test("#3202: a configured board.id runs board-init, which adds what the board lacks", () => {
    const r = runIn('case "$*" in *board-id*) echo PVT_cfg;; esac; exit 0');
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toStrictEqual(["board-id", "board-init --repo o/r --write"]);
  });

  test("#3202: no board.id is a warning and exit 0, and board-init never runs, even with the variable set", () => {
    // board-init reads board.id from the config; with none it looks for a
    // board by title and makes one. A RUNGATE_PROJECT_ID variable is not a
    // board.id, so it cannot make the step go on. PROJECT_ID is set below for
    // the wrong fix: a step that resolved the board through boardProjectRun
    // reads it, skips board-id, and runs board-init.
    expect(JSON.stringify(step.env)).not.toContain("vars.");
    const r = runIn(noBoard, { PROJECT_ID: "PVT_var" });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("::warning title=Board membership::UNMEASURED — no board.id in the rungate config");
    expect(r.calls).toStrictEqual(["board-id"]);
  });

  test("#3202: any other board-id refusal, or a board-init refusal, keeps the step red", () => {
    const broken = runIn('case "$*" in *board-id*) echo "UNMEASURED: the config is malformed" >&2; exit 2;; esac; exit 0');
    expect(broken.code).toBe(2);
    expect(broken.calls).toStrictEqual(["board-id"]);
    const refused = runIn('case "$*" in *board-id*) echo PVT_cfg;; *board-init*) exit 1;; esac; exit 0');
    expect(refused.code).toBe(1);
  });
});

/**
 * Covers SC-2788 (SPEC-TO-BOARD-PIPELINE-SPEC.md), #2497, ADR-022: a pull
 * request merged into main by automation closes the issues it declares.
 *
 * A merge made with GITHUB_TOKEN runs none of GitHub's closing keywords, so
 * every issue a bot-merged pull request declared stayed open. With
 * `board.mergeWorkflow` named, a run that workflow's completion starts now
 * runs `rungate close-merged-references` over every pull request merged since
 * this workflow's last successful run. Which issues close, and which are left,
 * is decided in `lib/closing-reference-audit.ts` and tested in
 * `test/close-merged-references.test.ts` (#2496, #2522); this file proves the
 * generated workflow runs it, when, and with what credential.
 */
describe("SC-2788: a merge-triggered run closes the issues the merged pull requests declare", () => {
  const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine" };
  const doc = Bun.YAML.parse(generated({ ...BOARD, mergeWorkflow: "approve-on-green" })) as any;
  const steps: any[] = doc.jobs[ADR_ACCEPTED_JOB].steps;
  const runOf = (s: any) => String(s?.run ?? "");
  const close = steps.find(s => runOf(s).includes("close-merged-references"));

  test("SC-2788: the step runs the published command over the range since this workflow's last successful run, and writes", () => {
    expect(close, "no step runs close-merged-references").toBeDefined();
    expect(runOf(close)).toMatch(
      new RegExp(`bunx rungate@\\S+ close-merged-references --since-last-run ${ADR_ACCEPTED_WORKFLOW_FILE.replace(".", "\\.")} --repo "\\$GITHUB_REPOSITORY" --write`),
    );
    expect("close-merged-references" in CLI_COMMANDS, "the workflow calls a command the CLI does not register").toBe(true);
  });

  test("SC-2788: it runs only on a merge-triggered run, whether or not anything was accepted or a planning step refused", () => {
    // A push run is a person's merge, and GitHub closes its issues itself.
    // #2842: and only when the gate found that something merged.
    expect(close.if).toBe("${{ !cancelled() && github.event_name == 'workflow_run' && steps.merged.outputs.go != 'false' }}");
    expect(close.if, "gated on an ADR being accepted, so a bot merge of any other change closed nothing").not.toContain("steps.accepted");
  });

  test("SC-2788: it holds the job's own token and never the board's, and the package was fetched before any step held one", () => {
    expect(close.env).toEqual({ GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
    const firstBunx = steps.findIndex(s => runOf(s).includes("bunx rungate@"));
    expect(firstBunx).toBeLessThan(steps.indexOf(close));
    expect(JSON.stringify(steps[firstBunx].env ?? {})).not.toContain("secrets.");
  });

  test("SC-2788: reading the merged pull requests needs pull-requests: read, and nothing else is widened", () => {
    // actions: read for the range read. #2978's dispatch holds actions: write
    // in its own job since #2997, never at the workflow level.
    expect(doc.permissions).toEqual({ contents: "read", issues: "write", actions: "read", "pull-requests": "read" });
  });

  test("SC-2788: with no merge workflow named, or one refused by name, there is no such step and no wider permission", () => {
    for (const board of [BOARD, { ...BOARD, mergeWorkflow: "x ${{ secrets.A }}" }]) {
      const d = Bun.YAML.parse(generated(board)) as any;
      const s: any[] = d.jobs[ADR_ACCEPTED_JOB].steps;
      expect(s.some(x => runOf(x).includes("close-merged-references")), JSON.stringify(board)).toBe(false);
      expect(d.permissions, JSON.stringify(board)).toEqual({ contents: "read", issues: "write" });
    }
  });
});

/**
 * #2978: a close made with the job's own token starts no workflow, so
 * criterion-label.yml's `issues: closed` run never fired for these closes, and
 * a criterion they left owed waited for the next daily sweep. When the close
 * step closed anything, the workflow dispatches criterion-label.yml:
 * `workflow_dispatch` is one of the two events a GITHUB_TOKEN call does start
 * a run for, and a dispatched run sweeps.
 *
 * #2997 narrowed it three ways. The signal is the count the command records
 * with `--github-output`, never a grep of the lines it prints, so a reworded
 * line cannot silently stop the dispatch. The dispatch is a job of its own, so
 * `actions: write` is held by that job alone and not by every step that runs
 * the CLI with GITHUB_TOKEN. And a dispatched run of criterion-label.yml
 * sweeps only: the labelling pass stays on the schedule and issue events.
 */
describe("#2978 / #2997: an automated merge's closes start the successor sweep, from the one job that may dispatch", () => {
  const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine", mergeWorkflow: "approve-on-green" };
  /** adr-accepted.yml, as text and parsed, and criterion-label.yml, from one scaffold run. */
  const both = (() => {
    const root = mkdtempSync(join(tmpdir(), "rg-adr-accepted-2978-"));
    try {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(
        join(root, ".claude", "rungate", "config.json"),
        JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board: BOARD }),
      );
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
      createCiWorkflows(root, [], { force: true });
      const text = (f: string) => readFileSync(join(root, ".github", "workflows", f), "utf-8");
      return { adrText: text(ADR_ACCEPTED_WORKFLOW_FILE), adr: Bun.YAML.parse(text(ADR_ACCEPTED_WORKFLOW_FILE)) as any, label: Bun.YAML.parse(text(CRITERION_LABEL_WORKFLOW_FILE)) as any };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();
  const jobs: Record<string, any> = both.adr.jobs;
  const steps: any[] = jobs[ADR_ACCEPTED_JOB].steps;
  const dispatchJob = jobs[ADR_ACCEPTED_DISPATCH_JOB];
  const runOf = (s: any) => String(s?.run ?? "");
  const close = steps.find(s => runOf(s).includes("close-merged-references"));
  const dispatch = ((dispatchJob?.steps ?? []) as any[]).find(s => runOf(s).includes("gh workflow run"));

  /**
   * The close step's script under bash -e, with a stub `bunx` that prints
   * `line`, records `closed=<closed>` in the file named after
   * `--github-output` (nothing when null, as a refusal does), and exits `code`.
   */
  const runClose = (line: string, closed: number | null, code: number) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-close-"));
    try {
      const stub = [
        "#!/usr/bin/env bash",
        'out=""',
        'while [ $# -gt 0 ]; do if [ "$1" = "--github-output" ]; then out="$2"; fi; shift; done',
        `echo ${JSON.stringify(line)}`,
        closed === null ? "" : `if [ -n "$out" ]; then echo "closed=${closed}" >> "$out"; fi`,
        `exit ${code}`,
      ];
      writeFileSync(join(dir, "bunx"), `${stub.join("\n")}\n`, { mode: 0o755 });
      const out = join(dir, "output");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-e", "-c", runOf(close)], {
        cwd: dir,
        encoding: "utf-8",
        env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", RUNNER_TEMP: dir },
      });
      return { status: r.status, stdout: r.stdout, output: readFileSync(out, "utf-8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("#2997: the close step's signal is the count the command records, whatever its printed lines say", () => {
    // The printed wording of a close changed: the count still reaches the output.
    const reworded = runClose("Closed issue 12, which #34 declared", 1, 0);
    expect(reworded.status).toBe(0);
    expect(reworded.output).toBe("closed=1\n");
    expect(reworded.stdout, "the command's own lines are still printed").toContain("Closed issue 12, which #34 declared");
    // A line that reads like the old close line is not the signal either.
    const bait = runClose("closed #12 (declared by #34)", 0, 0);
    expect(bait.output, "a printed line, not the count, decided the signal").toBe("closed=0\n");
    // A later close failed after one succeeded: the step is red, and the one it closed is still counted.
    const partial = runClose("close-merged-references: 1 close(s) failed", 1, 1);
    expect(partial.status).toBe(1);
    expect(partial.output).toBe("closed=1\n");
    // A refusal records nothing, which the dispatch reads as no close.
    const refused = runClose("close-merged-references: UNMEASURED — no range. Nothing was closed.", null, 2);
    expect(refused.status).toBe(2);
    expect(refused.output).toBe("");
    expect(runOf(close), "the step reads the printed text again").not.toMatch(/\bgrep\b|\btee\b/);
  });

  test("#2997: the flag the step passes is one the command reads, and the key it records is the one the job hands on", () => {
    expect(close.id).toBe("close");
    expect(runOf(close)).toContain(`close-merged-references --since-last-run ${ADR_ACCEPTED_WORKFLOW_FILE} --repo "$GITHUB_REPOSITORY" --write --github-output "$GITHUB_OUTPUT"`);
    // The real command, given the flag as the step spells it, offline: a fixture of no pull requests closes none.
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-flag-"));
    try {
      const prs = join(dir, "prs.json");
      const out = join(dir, "output");
      writeFileSync(prs, "[]");
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.GITHUB_TOKEN;
      delete env.GH_TOKEN;
      const r = spawnSync("bun", [join(ROOT, "scripts", "close-merged-references.ts"), "--fixture", prs, "--repo", "o/r", "--github-output", out], { encoding: "utf-8", env, timeout: 30_000 });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
      const recorded = readFileSync(out, "utf-8");
      expect(recorded).toBe("closed=0\n");
      const key = recorded.split("=")[0];
      expect(jobs[ADR_ACCEPTED_JOB].outputs).toEqual({ [key!]: `\${{ steps.close.outputs.${key} }}` });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#2997: the dispatch is a job of its own after place-the-plan, run when the close step closed one, even if it went red", () => {
    expect(Object.keys(jobs)).toEqual([ADR_ACCEPTED_JOB, ADR_ACCEPTED_DISPATCH_JOB]);
    expect(dispatchJob.needs).toBe(ADR_ACCEPTED_JOB);
    // `!cancelled()`: a place-the-plan that went red after closing one still
    // starts it. Job outputs are evaluated at the end of the job, and an empty
    // or absent count compares as 0 (GitHub's expression coercion).
    expect(dispatchJob.if).toBe(`\${{ !cancelled() && needs.${ADR_ACCEPTED_JOB}.outputs.closed > 0 }}`);
    expect(dispatch, "no step dispatches the successor filing").toBeDefined();
    expect(dispatchJob.steps).toHaveLength(1);
    expect(dispatchJob.steps.some((s: any) => s.uses !== undefined), "the dispatch checks out or sets up nothing").toBe(false);
    expect(runOf(dispatch)).toContain(`gh workflow run ${CRITERION_LABEL_WORKFLOW_FILE} --repo "$GITHUB_REPOSITORY" --ref "$REF"`);
    expect(dispatch.env).toEqual({ GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}", REF: "${{ github.event.repository.default_branch }}" });
    expect(steps.some(s => runOf(s).includes("gh workflow run")), "place-the-plan still dispatches").toBe(false);
  });

  /** The dispatch step's script under bash -e, with a stub `gh` that logs its arguments and exits `code`. */
  const runDispatch = (code: number) => {
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-dispatch-"));
    try {
      const log = join(dir, "gh.log");
      writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(log)}\nexit ${code}\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-e", "-c", runOf(dispatch)], {
        cwd: dir,
        encoding: "utf-8",
        env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/r", REF: "main" },
      });
      return { status: r.status, stdout: r.stdout, calls: readFileSync(log, "utf-8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // Review of #2979: the closes have already landed when this step runs, and
  // the daily sweep still files what they left owed. So a dispatch that cannot
  // start — the consumer deleted or disabled the workflow — is a warning that
  // says so, not a red run for closes that worked.
  test("a dispatch that cannot start warns, naming the workflow and the daily sweep, and does not fail the run", () => {
    const ok = runDispatch(0);
    expect(ok.status).toBe(0);
    expect(ok.calls.trim()).toBe(`workflow run ${CRITERION_LABEL_WORKFLOW_FILE} --repo o/r --ref main`);
    expect(ok.stdout, "a dispatch that started says nothing").not.toContain("::warning");
    const refused = runDispatch(1);
    expect(refused.status, "the closes landed; a missing dispatch must not turn the run red").toBe(0);
    expect(refused.stdout).toContain("::warning");
    expect(refused.stdout).toContain(CRITERION_LABEL_WORKFLOW_FILE);
    expect(refused.stdout).toContain("daily sweep");
  });

  test("#2997: actions: write is held by the dispatching job alone, and the permissions comment names it", () => {
    expect(both.adr.permissions).toEqual({ contents: "read", issues: "write", actions: "read", "pull-requests": "read" });
    expect(dispatchJob.permissions).toEqual({ actions: "write" });
    const others = Object.entries(jobs).filter(([name, job]) => name !== ADR_ACCEPTED_DISPATCH_JOB && job.permissions !== undefined);
    expect(others.map(([name]) => name), "another job sets its own permissions").toEqual([]);
    // The comment block over the workflow's permissions says who holds actions: write.
    const lines = both.adrText.split("\n");
    const from = lines.indexOf("permissions:");
    const block = lines.slice(from, lines.indexOf("", from)).join("\n");
    expect(block).toContain(ADR_ACCEPTED_DISPATCH_JOB);
    expect(block).toContain("actions: write");
    expect(block, "the comment still says nothing else is reachable, with no exception").not.toMatch(/Nothing else this job writes is\s+# reachable with GITHUB_TOKEN\.\n/);
  });

  test("#2997: the workflow it dispatches accepts a dispatch, and a dispatched run sweeps only", () => {
    expect(both.label.on).toHaveProperty("workflow_dispatch");
    const labelSteps: any[] = both.label.jobs[CRITERION_LABEL_JOB].steps;
    const sweep = labelSteps.find(s => s.id === CRITERION_SWEEP_STEP_ID);
    expect(String(sweep.if)).toContain("github.event_name == 'workflow_dispatch'");
    expect(String(sweep.run)).toContain("criterion-successor --sweep");
    // The labelling pass reads every open issue; on a dispatch it does not run (test/criterion-label-workflow.test.ts, #2997).
    const label = labelSteps.find(s => String(s.run ?? "").includes(" criterion-label "));
    expect(label, "no labelling step").toBeDefined();
    expect(label.if).toBe("github.event_name != 'workflow_dispatch' && github.event.action != 'closed'");
    expect(String(dispatch.name)).toContain("sweep");
    expect(String(dispatch.name), "the step still says it starts the daily pass").not.toContain("daily pass");
  });

  test("with no merge workflow named there is no close, no dispatch job, no job output, and no actions permission", () => {
    const d = Bun.YAML.parse(generated({ engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine" })) as any;
    expect(Object.keys(d.jobs)).toEqual([ADR_ACCEPTED_JOB]);
    const s: any[] = d.jobs[ADR_ACCEPTED_JOB].steps;
    expect(s.some(x => runOf(x).includes("gh workflow run"))).toBe(false);
    expect(d.jobs[ADR_ACCEPTED_JOB].outputs).toBeUndefined();
    expect(d.permissions).toEqual({ contents: "read", issues: "write" });
  });
});

/**
 * #2842: three defects in the merge trigger, found by a consumer's upgrade.
 * The trigger's name was never checked, a changed name was never written
 * back, and every completion of the merge workflow did a full checkout and
 * bun setup before asking whether anything merged.
 */
describe("#2842: the merge trigger's name is checked, kept current, and a run that merged nothing ends before the checkout", () => {
  const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine" };
  const stepsOf = (yml: string): any[] => (Bun.YAML.parse(yml) as any).jobs[ADR_ACCEPTED_JOB].steps;

  test("with a merge workflow named, the gate is the first step and every step that costs a checkout waits on it", () => {
    const steps = stepsOf(generated({ ...BOARD, mergeWorkflow: "approve-on-green" }));
    expect(steps[0].id).toBe("merged");
    expect(steps[0].if).toBe("${{ github.event_name == 'workflow_run' }}");
    expect(steps[0].uses, "the gate checks out the tree it is meant to spare").toBeUndefined();
    const gated = steps.filter(s => String(s.if ?? "").includes("steps.merged.outputs.go != 'false'"));
    expect(gated.length).toBeGreaterThanOrEqual(5);
    for (const s of steps.slice(1, 5)) expect(String(s.if), JSON.stringify(s.uses ?? s.name)).toContain("steps.merged.outputs.go != 'false'");
    expect(steps.find(s => String(s.uses ?? "").startsWith("actions/checkout"))?.if).toBe("${{ steps.merged.outputs.go != 'false' }}");
  });

  test("with no merge workflow named, the file has no gate at all", () => {
    expect(generated(BOARD)).not.toContain("steps.merged");
  });

  // The failure matrix, written before the gate: each row runs the real
  // script under bash with a stand-in gh that logs its calls.
  describe("the gate skips only when main has not moved, and an unread answer never skips the work", () => {
    const run = (env: Record<string, string>, gh: { main?: string; last?: string; fail?: boolean }) => {
      const dir = mkdtempSync(join(tmpdir(), "rg-2842-gate-"));
      try {
        const out = join(dir, "out");
        const log = join(dir, "calls");
        writeFileSync(out, "");
        writeFileSync(
          join(dir, "gh"),
          [
            "#!/bin/bash",
            `echo "$*" >> ${JSON.stringify(log)}`,
            gh.fail ? "exit 1" : "",
            `case "$2" in *commits/*) echo ${JSON.stringify(gh.main ?? "")} ;; *runs*) echo ${JSON.stringify(gh.last ?? "")} ;; esac`,
          ].join("\n"),
        );
        chmodSync(join(dir, "gh"), 0o755);
        const r = spawnSync("bash", ["-e", "-c", buildMergedGateScript()], {
          encoding: "utf-8",
          env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "main", ...env },
        });
        return { status: r.status, stdout: r.stdout, go: readFileSync(out, "utf-8").trim(), calls: existsSync(log) ? readFileSync(log, "utf-8") : "" };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // Review round 1 of #2847: a skipped run still concludes success and its
    // head becomes the next range base, so a skip while main moved hides the
    // merge. A merge can land before a later step of the merge workflow fails.
    test("a merge workflow that concluded failure after main moved still runs: the merge may have landed first", () => {
      const r = run({ CONCLUSION: "failure" }, { main: "a", last: "b" });
      expect([r.status, r.go]).toEqual([0, "go=true"]);
    });
    test("a run started by a fork's pull request still runs when main moved: the job is this repository's own file", () => {
      const r = run({ HEAD_REPO: "fork/r" }, { main: "a", last: "b" });
      expect([r.status, r.go]).toEqual([0, "go=true"]);
    });
    test("the gate reads only main and this workflow's last success, nothing about the triggering run", () => {
      expect(buildMergedGateScript()).not.toMatch(/CONCLUSION|HEAD_REPO|workflow_run\./);
    });
    test("nothing reached main since the last successful placement: skip", () => {
      expect(run({}, { main: "abc", last: "abc" }).go).toBe("go=false");
    });
    test("main moved since the last successful placement: run", () => {
      expect(run({}, { main: "abc", last: "old" }).go).toBe("go=true");
    });
    test("no successful placement yet: run", () => {
      expect(run({}, { main: "abc", last: "" }).go).toBe("go=true");
    });
    test("the API refused: whether anything merged is UNMEASURED, so the full work runs", () => {
      const r = run({}, { fail: true });
      expect([r.status, r.go]).toEqual([0, "go=true"]);
      expect(r.stdout).toContain("UNMEASURED");
    });
  });

  test("scaffold warns by name when board.mergeWorkflow names no workflow, and is silent when one has that name", () => {
    expect(mergeWorkflowWarning("Approve", ["CI", "Approve"])).toBeNull();
    expect(mergeWorkflowWarning(null, [])).toBeNull();
    const warn = mergeWorkflowWarning("Aprove", ["CI", "Approve"], [".github/workflows/x.yml (bad)"])!;
    for (const part of ['"Aprove"', '"Approve"', '"CI"', "x.yml", "UNMEASURED", "never fires"]) expect(warn, part).toContain(part);

    const root = mkdtempSync(join(tmpdir(), "rg-2842-name-"));
    try {
      const config = (mergeWorkflow: string) =>
        writeFileSync(
          join(root, ".claude", "rungate", "config.json"),
          JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board: { ...BOARD, mergeWorkflow } }),
        );
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(join(root, ".github", "workflows", "approve.yml"), "name: Approve\non: pull_request\njobs: {}\n");
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
      config("Aprove");
      const typo: string[] = [];
      createCiWorkflows(root, typo, { force: true });
      expect(typo.filter(a => a.startsWith("WARN: board.mergeWorkflow"))).toHaveLength(1);
      config("Approve");
      const exact: string[] = [];
      createCiWorkflows(root, exact, { force: true });
      expect(exact.filter(a => a.startsWith("WARN: board.mergeWorkflow"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #2873: GitHub shows a workflow with no name: by its path, and its
  // documentation does not say a workflow_run trigger matches one that way.
  // A nameless workflow is named by its path in the warning, never left out.
  test("#2873: a workflow with no name: is named by its path, and naming it so is UNMEASURED, not 'none found'", () => {
    const path = ".github/workflows/merge.yml";
    const byPath = mergeWorkflowWarning(path, ["CI"], [], [path])!;
    for (const part of [JSON.stringify(path), "no name:", "UNMEASURED", "Give that workflow a name:"]) expect(byPath, part).toContain(part);
    expect(byPath).not.toContain("none found");
    const typo = mergeWorkflowWarning("Merge", [], [], [path])!;
    expect(typo).toContain(`${path} (no name:)`);
    expect(typo).not.toContain("none found");
    // CONTROL: no workflow at all still reads "none found", and a name that matches is silent.
    expect(mergeWorkflowWarning("Merge", [], [], [])).toContain("none found");
    expect(mergeWorkflowWarning("Merge", [], [], [])).toContain("so the trigger never fires");
    // #2915 review round 3: the unreadable list also holds a name: that was read and is not text, so both sentences say so.
    const unread = mergeWorkflowWarning("Merge", [], [".github/workflows/x.yml (bad)"], [])!;
    expect(unread).toContain("x.yml (bad) could not be read, or have a name: that is not text, so whether one of them has it is UNMEASURED.");
    expect(unread).toContain("unless one of the files that could not be read, or whose name: is not text, has it, the trigger never fires");
    expect(mergeWorkflowWarning("Merge", ["Merge"], [], [path])).toBeNull();
    // A named workflow given by its path is UNMEASURED too, and the warning gives its name.
    const namedByPath = mergeWorkflowWarning(".github/workflows/ci.yml", ["CI"], [], [], new Map([[".github/workflows/ci.yml", "CI"]]))!;
    for (const part of ["UNMEASURED", 'Set board.mergeWorkflow to "CI"']) expect(namedByPath, part).toContain(part);
    expect(namedByPath).not.toContain("never fires");

    const root = mkdtempSync(join(tmpdir(), "rg-2873-nameless-"));
    try {
      const config = (mergeWorkflow: string) =>
        writeFileSync(
          join(root, ".claude", "rungate", "config.json"),
          JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board: { ...BOARD, mergeWorkflow } }),
        );
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(join(root, ".github", "workflows", "merge.yml"), "on: pull_request\njobs: {}\n");
      writeFileSync(join(root, ".github", "workflows", "approve.yml"), "name: Approve\non: pull_request\njobs: {}\n");
      // An empty name:, or a blank quoted one, is no name either; a number is a name as written.
      writeFileSync(join(root, ".github", "workflows", "blank.yml"), "name:\non: pull_request\njobs: {}\n");
      writeFileSync(join(root, ".github", "workflows", "quoted.yml"), 'name: "  "\non: pull_request\njobs: {}\n');
      writeFileSync(join(root, ".github", "workflows", "year.yml"), "name: 2024\non: pull_request\njobs: {}\n");
      // Files that are not one workflow mapping are named as unreadable, never as nameless.
      writeFileSync(join(root, ".github", "workflows", "empty.yml"), "");
      writeFileSync(join(root, ".github", "workflows", "multi.yml"), "name: A\n---\nname: B\n");
      writeFileSync(join(root, ".github", "workflows", "listname.yml"), "name: [a, b]\non: push\njobs: {}\n");
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
      const warnings = (mergeWorkflow: string) => {
        config(mergeWorkflow);
        const actions: string[] = [];
        createCiWorkflows(root, actions, { force: true });
        return actions.filter(a => a.startsWith("WARN: board.mergeWorkflow"));
      };
      const nameless = warnings(path);
      expect(nameless).toHaveLength(1);
      // Only the nameless branch says UNMEASURED and never says "never fires".
      for (const w of [nameless[0], warnings(".github/workflows/quoted.yml")[0], warnings(`./${path}`)[0]]) {
        expect(w).toContain("UNMEASURED");
        expect(w).not.toContain("never fires");
      }
      expect(warnings("Approve")).toEqual([]);
      const approveByPath = warnings(".github/workflows/approve.yml");
      expect(approveByPath).toHaveLength(1);
      expect(approveByPath[0]).toContain('Set board.mergeWorkflow to "Approve"');
      expect(approveByPath[0]).not.toContain("never fires");
      // A name that is not text is never guessed at: 2024 and 1.0 are read as numbers, so the name GitHub shows is unread.
      const number = warnings("2024");
      expect(number).toHaveLength(1);
      expect(number[0]).toContain(".github/workflows/year.yml (its name: is not text");
      expect(number[0]).toContain("could not be read, or have a name: that is not text, so whether one of them has it is UNMEASURED.");
      expect(number[0]).toContain("unless one of the files that could not be read, or whose name: is not text, has it, the trigger never fires");
      const missing = warnings(".github/workflows/absent.yml");
      expect(missing).toHaveLength(1);
      expect(missing[0]).toContain(`${path} (no name:)`);
      expect(missing[0]).toContain(".github/workflows/blank.yml (no name:)");
      expect(missing[0]).toContain(".github/workflows/quoted.yml (no name:)");
      expect(missing[0]).toContain(".github/workflows/listname.yml (its name: is not text");
      for (const f of ["empty.yml", "multi.yml"]) {
        expect(missing[0]).toContain(`.github/workflows/${f} (not one workflow mapping)`);
        expect(missing[0]).not.toContain(`.github/workflows/${f} (no name:)`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a changed board.mergeWorkflow is written into an existing adr-accepted.yml by a plain re-scaffold", () => {
    const root = mkdtempSync(join(tmpdir(), "rg-2842-rename-"));
    try {
      const config = (mergeWorkflow: string) =>
        writeFileSync(
          join(root, ".claude", "rungate", "config.json"),
          JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board: { ...BOARD, mergeWorkflow } }),
        );
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
      config("Old name");
      createCiWorkflows(root, [], { force: true });
      const path = join(root, ".github", "workflows", ADR_ACCEPTED_WORKFLOW_FILE);
      expect((Bun.YAML.parse(readFileSync(path, "utf-8")) as any).on.workflow_run.workflows).toEqual(["Old name"]);
      config("New name");
      createCiWorkflows(root, []);
      expect((Bun.YAML.parse(readFileSync(path, "utf-8")) as any).on.workflow_run.workflows).toEqual(["New name"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * #2877: the merge-trigger block was written twice, and each round of #2872
 * fixed a sibling in one copy, then the other. Both generators now call
 * `buildMergeTriggerBlock`. Two deciders that agree are one decider no
 * behavioural test can tell apart, so this asserts the property across the
 * sources: the four pieces of text live in the helper once, and the generated
 * files carry what the helper made.
 */
describe("#2877: adr-accepted.yml and specs-placed.yml build the merge-trigger block from one helper", () => {
  const read = (rel: string) => readFileSync(join(ROOT, rel), "utf-8");
  const HELPER = read("lib/scaffold/adr-accepted-workflow.ts");
  const SPECS_GENERATOR = read("lib/scaffold/specs-placed-workflow.ts");
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  // The text of each of the four pieces, as it would be written twice again.
  const PIECES = ["Merge workflow trigger UNMEASURED", "workflow_run:", "Did the merge workflow merge anything?", `boardInput("mergeWorkflow"`];

  test("each piece is written once, in the helper, and in neither generator's own body", () => {
    // the generator body is what follows the helper in one file, and the whole of the other
    const adrBody = HELPER.slice(HELPER.indexOf("export function buildAdrAcceptedWorkflow"));
    for (const piece of PIECES) {
      expect(count(HELPER, piece), `${piece} in the helper`).toBeGreaterThanOrEqual(1);
      expect(count(adrBody.replace(/^\s*(\/\/|\*).*$/gm, ""), piece), `${piece} in buildAdrAcceptedWorkflow`).toBe(0);
      expect(count(SPECS_GENERATOR.replace(/^\s*(\/\/|\*).*$/gm, ""), piece), `${piece} in specs-placed-workflow.ts`).toBe(0);
    }
    expect(count(HELPER, "buildMergeTriggerBlock({"), "adr-accepted calls the helper").toBe(1);
    expect(count(SPECS_GENERATOR, "buildMergeTriggerBlock({"), "specs-placed calls the helper").toBe(1);
  });

  test("a name the helper refuses reaches both generated files as the same warning, and writes no trigger in either", () => {
    const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine" };
    const warningOf = (yml: string) => yml.split("\n").filter(l => l.includes("Merge workflow trigger UNMEASURED"));
    for (const bad of ["a\nb", "x ${{ secrets.A }}"]) {
      const adr = generated({ ...BOARD, mergeWorkflow: bad });
      const root = mkdtempSync(join(tmpdir(), "rg-2877-"));
      try {
        mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
        writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board: { ...BOARD, mergeWorkflow: bad } }));
        writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
        createCiWorkflows(root, [], { force: true });
        const specs = readFileSync(join(root, ".github", "workflows", "specs-placed.yml"), "utf-8");
        expect(warningOf(adr), JSON.stringify(bad)).toHaveLength(1);
        expect(warningOf(specs), JSON.stringify(bad)).toEqual(warningOf(adr));
        for (const yml of [adr, specs]) expect(yml).not.toContain("workflow_run:");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("a name the helper accepts reaches both as the same trigger and the same gate step", () => {
    const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine", mergeWorkflow: "approve-on-green" };
    const adr = Bun.YAML.parse(generated(BOARD)) as any;
    const root = mkdtempSync(join(tmpdir(), "rg-2877-"));
    try {
      mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
      writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ project: "fixture", repo: "fixture/fixture", ci: { bunVersion: "1.3.14" }, test: { command: "bun test" }, board: BOARD }));
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
      createCiWorkflows(root, [], { force: true });
      const specs = Bun.YAML.parse(readFileSync(join(root, ".github", "workflows", "specs-placed.yml"), "utf-8")) as any;
      expect(specs.on.workflow_run).toEqual(adr.on.workflow_run);
      const gate = (d: any) => Object.values(d.jobs as Record<string, any>).flatMap((j: any) => j.steps).find((s: any) => s.id === "merged");
      expect(gate(specs).name).toBe(gate(adr).name);
      expect(gate(specs).if).toBe(gate(adr).if);
      expect(gate(specs).env).toEqual(gate(adr).env);
      // the two read their own runs, and nothing else differs in the first lines of the script
      const head = (d: any) => String(gate(d).run).split("\n").slice(0, 3).join("\n").replace(/workflows\/[\w-]+\.yml/, "workflows/F");
      expect(head(specs)).toBe(head(adr));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * #2895: the merge places what it files.
 *
 * `plan-issues --decompose` files each row with milestone `—` whenever the
 * phase's milestone does not exist before the merge, and `specs-placed.yml`
 * only runs `--place` on a push that touches `specs/`. An ADR accepted by a
 * PR that edits only `docs/adr/` therefore left its issues unphased. So this
 * workflow runs `--place` itself, after `--decompose` and before `plan-deps`,
 * and makes every family's milestones first: `--place` refuses the whole run
 * when an issue's phase has no milestone.
 */
describe("#2895: adr-accepted places what it files, in every spec family", () => {
  const doc = Bun.YAML.parse(generated()) as any;
  const steps: any[] = doc.jobs[ADR_ACCEPTED_JOB].steps;
  const runOf = (s: any) => String(s.run ?? "");
  const at = (needle: string) => steps.findIndex(s => runOf(s).includes(needle));

  test("#2895: --place runs after --decompose and before plan-deps, under the same if:", () => {
    const decompose = at("plan-issues --decompose");
    const place = at("plan-issues --place");
    const deps = at("plan-deps ");
    expect([decompose, place, deps].every(i => i >= 0), JSON.stringify([decompose, place, deps])).toBe(true);
    expect(decompose).toBeLessThan(place);
    expect(place).toBeLessThan(deps);
    // #4064: --place does NOT share decompose's if: — it runs after a refused decompose.
    expect(steps[decompose].if).toBe("steps.accepted.outputs.any == 'true'");
    expect(steps[place].if).toBe(BOARD_STEP_IF);
    expect(runOf(steps[place])).toContain("--write");
    expect(steps[place].env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  test("#2895: every family's milestones are made before --place, from the families the specs declare", () => {
    const families = at("plan-issues --families");
    const perFamily = steps.findIndex(s => runOf(s).includes("plan-spec") && runOf(s).includes("families.tsv"));
    expect(families, "the families are read").toBeGreaterThanOrEqual(0);
    expect(perFamily, "plan-spec loops over families.tsv").toBeGreaterThan(families);
    expect(perFamily).toBeLessThan(at("plan-issues --place"));
    expect(JSON.stringify(steps[families].env ?? {}), "the families read holds no token").not.toContain("secrets.");
    expect(steps[perFamily].env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(steps[perFamily].if).toBe(BOARD_STEP_IF);
  });

  /**
   * Run the three steps for real, with a `bunx` that records its arguments and
   * answers `--families` from the fixture: two families, one of them the phase
   * only this merge adds. The order the calls arrive in is what is asserted.
   */
  function execute(familiesOut: string) {
    const dir = mkdtempSync(join(tmpdir(), "rg-2895-"));
    try {
      const log = join(dir, "calls");
      writeFileSync(log, "");
      writeFileSync(
        join(dir, "bunx"),
        ["#!/bin/bash", `echo "$*" >> ${JSON.stringify(log)}`, `case "$*" in *--families*) printf %b ${JSON.stringify(familiesOut)} ;; esac`].join("\n"),
      );
      chmodSync(join(dir, "bunx"), 0o755);
      writeFileSync(join(dir, "accepted.txt"), "docs/adr/ADR-099.md\n");
      for (const needle of ["plan-issues --families", "plan-spec \"$spec\"", "plan-issues --decompose", "plan-issues --place"]) {
        const step = steps[at(needle)];
        const r = spawnSync("bash", ["-e", "-c", runOf(step)], {
          cwd: dir,
          encoding: "utf-8",
          env: { PATH: `${dir}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/r", SPEC: "specs/ENGINE.md", PREFIX: "Engine" },
        });
        expect(r.status, `${needle}: ${r.stderr}`).toBe(0);
        if (needle === "plan-issues --families") writeFileSync(join(dir, "families.tsv"), r.stdout.split("\n").filter(l => /\t/.test(l)).join("\n") + "\n");
      }
      return readFileSync(log, "utf-8").trim().split("\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("#2895: a family only the merge adds has its milestones made before --place runs", () => {
    const calls = execute("Engine\\tspecs/ENGINE.md\\nUpstream\\tspecs/UPSTREAM.md\\n");
    const place = calls.findIndex(c => c.includes("plan-issues --place"));
    const made = (prefix: string) => calls.findIndex(c => c.includes("plan-spec") && c.includes(`--prefix ${prefix}`));
    expect(place, calls.join("\n")).toBeGreaterThan(-1);
    expect(made("Engine")).toBeGreaterThan(-1);
    expect(made("Upstream")).toBeGreaterThan(-1);
    expect(made("Upstream")).toBeLessThan(place);
    expect(calls.findIndex(c => c.includes("plan-issues --decompose")), "decompose still precedes --place").toBeLessThan(place);
  });

  test("#2895 CONTROL: no opted-in family still runs --place, and makes no family milestone", () => {
    const calls = execute("");
    expect(calls.some(c => c.includes("plan-issues --place"))).toBe(true);
    expect(calls.filter(c => c.includes("plan-spec"))).toEqual([]);
  });
});

describe("SC-2738 (#3814): the generated acceptance step is red when it would place nothing for an accepted plan", () => {
  // The step runs under bash -e with `bunx rungate@<v> plan-issues ...` pointed
  // at this checkout's own CLI, against a real two-commit git history, so the
  // exit code is the one a runner would see, not a stub's.
  const runStep = (board: Record<string, unknown>, accepted: string) => {
    const doc = Bun.YAML.parse(generated(board)) as any;
    const job = doc.jobs[ADR_ACCEPTED_JOB];
    const run = String(job.steps.find((s: any) => s.id === "accepted").run);
    const dir = mkdtempSync(join(tmpdir(), "rg-adr-accepted-real-"));
    try {
      const git = (...args: string[]) => {
        const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
        if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
        return r.stdout.trim();
      };
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      mkdirSync(join(dir, "docs", "adr"), { recursive: true });
      writeFileSync(join(dir, "docs/adr/ADR-099-x.md"), adr("proposed"));
      git("add", "-A");
      git("commit", "-q", "-m", "before");
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(dir, "docs/adr/ADR-099-x.md"), accepted);
      git("add", "-A");
      git("commit", "-q", "-m", "accept");
      const bin = join(dir, ".stub");
      mkdirSync(bin);
      writeFileSync(join(bin, "bunx"), `#!/bin/sh\nshift\nexec bun ${join(ROOT, "bin", "rungate.ts")} "$@"\n`, { mode: 0o755 });
      const out = join(dir, "..", `output-${process.pid}-${Math.random().toString(36).slice(2)}`);
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-e", "-c", run], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, BEFORE: before, SPEC: String(job.env.SPEC), PREFIX: String(job.env.PREFIX) },
        encoding: "utf-8",
        timeout: 60_000,
      });
      const output = readFileSync(out, "utf-8");
      rmSync(out, { force: true });
      return { status: r.status, text: r.stdout + r.stderr, output };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine" };

  test("an accepted ADR whose Decomposition the parser refuses exits non-zero and writes no any=", () => {
    const r = runStep(BOARD, adr("accepted", false) + UNREADABLE_PLAN);
    expect(r.status).not.toBe(0);
    expect(r.text).toContain("UNMEASURED — docs/adr/ADR-099-x.md");
    expect(r.output).not.toContain("any=");
  });

  test("an empty milestone prefix with an accepted plan exits non-zero, naming the key", () => {
    const r = runStep({ engineSpec: "specs/ENGINE.md" }, adr("accepted"));
    expect(r.status).not.toBe(0);
    expect(r.text).toContain("UNMEASURED — board.milestonePrefix is not set");
    expect(r.output).not.toContain("any=");
  });

  test("an empty milestone prefix with an unreadable plan ALSO exits non-zero", () => {
    const r = runStep({ engineSpec: "specs/ENGINE.md" }, adr("accepted", false) + UNREADABLE_PLAN);
    expect(r.status).not.toBe(0);
    expect(r.output).not.toContain("any=");
  });

  test("CONTROL: a readable plan with both inputs set exits 0 and says any=true", () => {
    const r = runStep(BOARD, adr("accepted"));
    expect(r.status).toBe(0);
    expect(r.output).toBe("any=true\n");
  });

  test("CONTROL: an accepted ADR with a prose Decomposition section exits 0 and says any=false", () => {
    const r = runStep(BOARD, adr("accepted", false) + PROSE_PLAN);
    expect(r.status).toBe(0);
    expect(r.output).toBe("any=false\n");
  });

  test("CONTROL: an accepted ADR with no Decomposition section exits 0 and says any=false", () => {
    const r = runStep(BOARD, adr("accepted", false));
    expect(r.status).toBe(0);
    expect(r.output).toBe("any=false\n");
  });
});

/**
 * #4102 (Claim 7): a merged `docs/plans/*.md` decomposition plan files its rows
 * as an accepted ADR's table does. fleetglass #214 merged `docs/plans/aw-moves.md`
 * (13 rows) and nothing filed them for ~7 hours: this workflow ran on `docs/adr/**`
 * only. The acceptance step now also lists each plan the push added or changed
 * that holds a `| Criterion | Outcome | Files |` table, and the decompose loop
 * files each one — a plan already filed matches by title, so a re-touch files nothing.
 */
describe("#4102: a merged docs/plans decomposition plan is filed like an accepted ADR", () => {
  const PLAN_TABLE = "| Criterion | Outcome | Files | Milestone | Blocked by |\n|---|---|---|---|---|\n| X-1 | does a thing | a.ts | — | — |\n";
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const acceptStep = (board?: Record<string, unknown>) => {
    const steps: any[] = (Bun.YAML.parse(generated(board)) as any).jobs[ADR_ACCEPTED_JOB].steps;
    return steps.find(s => s.id === "accepted");
  };

  test("the push trigger holds docs/plans/** beside docs/adr/**", () => {
    const doc = Bun.YAML.parse(generated()) as any;
    expect(doc.on.push.paths).toEqual(["docs/adr/**", "docs/plans/**"]);
  });

  test("the decompose loop is named for ADRs and plans, and still carries the implicit success()", () => {
    const steps: any[] = (Bun.YAML.parse(generated()) as any).jobs[ADR_ACCEPTED_JOB].steps;
    const decompose = steps.find(s => /plan-issues --decompose/.test(String(s.run ?? "")));
    expect(decompose.name).toBe("Issues and blocked-by edges from each accepted ADR or merged plan");
    expect(decompose.if).toBe("steps.accepted.outputs.any == 'true'");
  });

  // Run the generated acceptance step for real, in a git history, with `bunx`
  // stubbed to list no ADR: what is left in accepted.txt is the plans read.
  function runAccept(board: Record<string, unknown> | undefined, setup: (dir: string) => string, env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "rg-4102-"));
    try {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.email", "t@example.com");
      git(dir, "config", "user.name", "t");
      mkdirSync(join(dir, "docs", "plans"), { recursive: true });
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "bunx"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, "bin", "bunx"), 0o755);
      const before = setup(dir);
      const script = String(acceptStep(board).run);
      writeFileSync(join(dir, "acceptstep.sh"), script);
      const r = spawnSync("bash", ["-e", join(dir, "acceptstep.sh")], {
        cwd: dir,
        encoding: "utf-8",
        env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, GITHUB_OUTPUT: join(dir, "out.txt"), BEFORE: before, ...env },
      });
      return {
        status: r.status,
        err: r.stderr,
        accepted: existsSync(join(dir, "accepted.txt")) ? readFileSync(join(dir, "accepted.txt"), "utf-8").split("\n").filter(Boolean) : null,
        out: existsSync(join(dir, "out.txt")) ? readFileSync(join(dir, "out.txt"), "utf-8") : "",
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const commit = (dir: string, msg: string) => {
    git(dir, "add", "-A", ".");
    git(dir, "commit", "-q", "-m", msg);
    return git(dir, "rev-parse", "HEAD");
  };

  test("a plan whose table has the Criterion header but no Files column is listed, so plan-issues refuses it by name instead of the run skipping it", () => {
    const r = runAccept(undefined, dir => {
      const base = commit(dir, "base");
      writeFileSync(
        join(dir, "docs/plans/status.md"),
        "| Criterion | Outcome | Status |\n|---|---|---|\n| C1 | x | done |\n",
      );
      writeFileSync(join(dir, "docs/plans/ok.md"), PLAN_TABLE);
      commit(dir, "add plans");
      return base;
    });
    expect(r.err).toBe("");
    expect(r.accepted).toEqual(["docs/plans/ok.md", "docs/plans/status.md"]);
  });

  test("a plan that shows the header only inside a code fence is not listed", () => {
    const r = runAccept(undefined, dir => {
      const base = commit(dir, "base");
      writeFileSync(join(dir, "docs/plans/guide.md"), "# Format\n\n```md\n| Criterion | Outcome | Files |\n```\n");
      commit(dir, "add guide");
      return base;
    });
    expect(r.err).toBe("");
    expect(r.accepted).toEqual([]);
  });

  test("a plan whose file name holds a non-ASCII character or a double quote is listed on the diff path and on the no-base fallback", () => {
    const names = ["pläne.md", 'a"b.md'];
    for (const useFallback of [false, true]) {
      const r = runAccept(undefined, dir => {
        const base = commit(dir, "base");
        for (const n of names) writeFileSync(join(dir, "docs/plans", n), PLAN_TABLE);
        commit(dir, "add plans");
        return useFallback ? "0000000000000000000000000000000000000000" : base;
      });
      expect(r.err).toBe("");
      expect(r.accepted?.slice().sort()).toEqual(names.map(n => `docs/plans/${n}`).sort());
    }
  });

  test("a push that adds a plan with the table lists it; a plan with no table and an untouched plan are not listed", () => {
    const r = runAccept(undefined, dir => {
      writeFileSync(join(dir, "docs/plans/old.md"), PLAN_TABLE);
      const base = commit(dir, "base");
      writeFileSync(join(dir, "docs/plans/new.md"), PLAN_TABLE);
      writeFileSync(join(dir, "docs/plans/notes.md"), "# Notes\n\nNo table here.\n");
      commit(dir, "add plans");
      return base;
    });
    expect(r.err).toBe("");
    expect(r.status).toBe(0);
    expect(r.accepted).toEqual(["docs/plans/new.md"]);
    expect(r.out).toContain("any=true");
  });

  test("a push that touches no plan lists nothing and says any=false", () => {
    const r = runAccept(undefined, dir => {
      writeFileSync(join(dir, "docs/plans/old.md"), PLAN_TABLE);
      const base = commit(dir, "base");
      writeFileSync(join(dir, "README.md"), "x\n");
      commit(dir, "unrelated");
      return base;
    });
    expect(r.status).toBe(0);
    expect(r.accepted).toEqual([]);
    expect(r.out).toContain("any=false");
  });

  test("a plan edited in place is listed again: the re-run is plan-issues' match by title, not a skip here", () => {
    const r = runAccept(undefined, dir => {
      writeFileSync(join(dir, "docs/plans/p.md"), PLAN_TABLE);
      const base = commit(dir, "base");
      writeFileSync(join(dir, "docs/plans/p.md"), PLAN_TABLE + "\nA later paragraph.\n");
      commit(dir, "touch");
      return base;
    });
    expect(r.accepted).toEqual(["docs/plans/p.md"]);
  });

  test("a push whose before sha is not in the clone (a new branch's all-zero sha) lists every plan with the table", () => {
    const r = runAccept(undefined, dir => {
      writeFileSync(join(dir, "docs/plans/a.md"), PLAN_TABLE);
      writeFileSync(join(dir, "docs/plans/b.md"), "# b\n");
      commit(dir, "first");
      return "0000000000000000000000000000000000000000";
    });
    expect(r.status).toBe(0);
    expect(r.accepted).toEqual(["docs/plans/a.md"]);
  });

  test("a merge-triggered run reads the range from this workflow's last successful run, and lists every plan when there is none", () => {
    const BOARD = { engineSpec: "specs/ENGINE.md", milestonePrefix: "Engine", mergeWorkflow: "approve-on-green" };
    const script = String(acceptStep(BOARD).run);
    expect(script).toContain("actions/workflows/adr-accepted.yml/runs?status=success");
    // With `gh` stubbed to name a base sha, only plans changed since it are listed.
    const r = runAccept(
      BOARD,
      dir => {
        writeFileSync(join(dir, "docs/plans/old.md"), PLAN_TABLE);
        const base = commit(dir, "base");
        writeFileSync(join(dir, "docs/plans/new.md"), PLAN_TABLE);
        commit(dir, "add");
        writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\necho ${base}\n`);
        chmodSync(join(dir, "bin", "gh"), 0o755);
        return "0000000000000000000000000000000000000000";
      },
      { EVENT: "workflow_run", GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "main", GITHUB_TOKEN: "t" },
    );
    expect(r.err).toBe("");
    expect(r.accepted).toEqual(["docs/plans/new.md"]);
    const none = runAccept(
      BOARD,
      dir => {
        writeFileSync(join(dir, "docs/plans/old.md"), PLAN_TABLE);
        commit(dir, "base");
        writeFileSync(join(dir, "bin", "gh"), "#!/bin/sh\nexit 1\n");
        chmodSync(join(dir, "bin", "gh"), 0o755);
        return "0000000000000000000000000000000000000000";
      },
      { EVENT: "workflow_run", GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "main", GITHUB_TOKEN: "t" },
    );
    expect(none.accepted).toEqual(["docs/plans/old.md"]);
  });

  test("the committed copy of the workflow is the generated one", () => {
    const committed = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "adr-accepted.yml"), "utf-8");
    expect(committed).toContain('paths: ["docs/adr/**", "docs/plans/**"]');
  });
});
