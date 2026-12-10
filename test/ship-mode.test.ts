/**
 * #911 — `ship.mode` is a declared project fact, and the generated rule says so.
 *
 * `.claude/rules/ship-workflow.md` hard-coded *"All implementation work must
 * go through the ship workflow"*. A project that has decided to bypass the
 * harness therefore shipped every agent into a standing rule conflict, and a
 * swarm agent working agentgrit #314/#315 closed its report unable to tell
 * whether the bypass it had been instructed to perform was legitimate.
 *
 * ## The control that makes the rest mean anything
 *
 * *"Absent `ship` block changes nothing"* is the claim every existing
 * consumer depends on, and `expect(a).toEqual(b)` over two strings this file
 * wrote would be satisfied by two empty strings. So the harness arm is pinned
 * to **`b4eaa1a38ec2127a`** — the body-sha the PRE-#911 generator produced,
 * recorded independently in the `generated-sha:` frontmatter of the
 * `ship-workflow.md` shipped in this repository and in agentgrit. Nothing in
 * this file computed it; a reformat of one character in the harness text
 * moves it and the case goes red.
 *
 * ## The cheapest wrong fix, named before the repair
 *
 * **Make an unrecognised `ship.mode` fall back to `"harness"`.** It is the
 * one-line repair for "a consumer with a typo now crashes", and it is the
 * exact defect #911 is about: a typo'd `"dierct"` silently reinstates the
 * harness, the run looks like it honoured the flag, and the generated rule
 * says the opposite of the project's decision. The refusal cases below
 * survive it really and not vacuously — each asserts the throw AND that the
 * returned policy is not a harness policy, so a fallback turns them red
 * rather than green.
 *
 * ## What was broken to prove it, over this file as it stood then (28 tests)
 *
 * The counts below are #911's, measured before #2944 added three unusable
 * dates and three cases of its own; the file now holds 44 tests, and #2944's
 * battery is recorded in its pull request, not here.
 *
 * Every count predicted before the battery ran, and **the baseline row was
 * read before any mutation row** — the first attempt at this battery had a
 * red baseline (the live-tree case was still pinned to the harness sha after
 * rungate itself went `"direct"`), which made all four rows unreadable.
 *
 * | Row | Predicted | Measured | The input on which mutant and original differ |
 * |---|---|---|---|
 * | **baseline** — unmutated | 0 fail | **28 pass, 0 fail** | — |
 * | M1 the cheapest wrong fix: an unrecognised mode falls back to `"harness"` | 7 | **7 of 28** | `{mode:"dierct"}` — the original throws, the mutant returns `{mode:"harness"}` |
 * | M2 `shipWorkflowRule`'s direct arm renders the harness text | 6 | **7 of 28** | a direct policy — the original's output contains `2026-10-19` and no prohibition, the mutant's contains `NEVER spawn Marcus` and no date |
 * | M3 one character of the harness text (`Required` → `required`) | 3 | **3 of 28** | a harness policy — body-sha `b4eaa1a38ec2127a` against `08e1cccbe6e12c67` |
 * | M4 the direct-mode `since`/`reason` requirement removed | 4 | **4 of 28** | `{mode:"direct",reason:"because"}` — the original throws, the mutant returns a dateless direct policy |
 * | M5 the genuinely pre-#911 generator: the rule ignores config entirely | 7 | **8 of 28** | any config — the generator stops consulting `scan.harnessConfig` |
 *
 * **M2 and M5 came back HIGH, and both extra reds are the real kind.**
 * M2's is the live-tree case: rungate's own config says `"direct"`, so a
 * mutant rendering harness text puts this repository's rule file out of
 * agreement with its own declaration — which is precisely what that control
 * is for. M5's two extras are the refusal cases, because a generator that
 * never calls `resolveShipPolicy` cannot refuse a typo. Neither mutant is
 * broken: 21 and 20 cases respectively still pass, and every red is about
 * the mutated behaviour. Per `.claude/rules/checks-must-be-able-to-fail.md`
 * that is "the prediction was wrong and the check is better than you
 * thought", and the fact it records is that the live-tree control witnesses
 * the renderer and not only the tree.
 *
 * None of the five mutations is left in the tree; all were run and reverted,
 * and `lib/ship-mode.ts` and `lib/generators/agents-md.ts` were confirmed
 * byte-identical to the measured source afterwards by sha256.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  DEFAULT_SHIP_MODE,
  SHIP_MODES,
  SHIP_LAUNCH_SCRIPT,
  ShipModeError,
  resolveShipPolicy,
  shipWorkflowRule,
} from "../lib/ship-mode";
import { issueClosingReference } from "../lib/prior-branch";
import { generateScopedRules } from "../lib/generators/agents-md";
import { mockProjectScan } from "../lib/generators/types";
import { bodySha, declaredSha, ruleBody } from "../lib/rule-provenance";
import { generateAgentsMdContent } from "../lib/scaffold/steps";
import { RULES_NOT_MINIMAL } from "../lib/scaffold/profiles";
import { tryLoadRungateConfig } from "../lib/config-loader";
import { structuralCut } from "../lib/source-slice";
import { prePrEvidenceViolations } from "../lib/pre-pr-evidence";
import { processFiles, WORK_LOOP_COMMAND_PATH } from "../lib/scaffold/process-files";

const REPO = join(import.meta.dir, "..");

/** The body-sha the pre-#911 generator emitted. Not computed here. */
const PRE_911_BODY_SHA = "b4eaa1a38ec2127a";

/** The body that sha covers, byte for byte: what a consumer scaffolded before #911 holds. */
const PRE_911_BODY = `---
description: All implementation work must go through the ship workflow — never spawn agents directly
---

## Ship Workflow Required

When shipping an issue or implementing code changes, use the ship workflow:

\`\`\`
Skill("ship")  →  Workflow({ scriptPath: "workflows/ship.js" })
\`\`\`

**NEVER spawn Marcus, Quinn, or Rook directly with the Agent tool.** The ship workflow captures transcripts, runs compliance grading, and enforces gates. Spawning agents directly bypasses all measurement.

If Skill("harness") or Skill("goal") fails, fall back to Skill("ship") with the issue number.
`;

const DIRECT = {
  ship: { mode: "direct", since: "2026-10-19", reason: "stabilising RunGate and clearing backlogs" },
};

/** The line #2930 adds: what to do on a machine where the renamed skill is not installed. */
const MISSING_SKILL_LINE = `If Skill("ship-issue") is not available, invoke Workflow({ scriptPath: "${SHIP_LAUNCH_SCRIPT}" }) directly with the issue number.`;

/**
 * Every change made to the pre-#911 harness body since, and nothing else:
 * the launch path (#2288), then the skill's new name and the line for a
 * machine without it (#2930, ADR-029). Any other drift is still caught,
 * because both callers compare whole bodies.
 */
function currentHarnessBody(pre911Body: string): string {
  const launched = pre911Body.replace('scriptPath: "workflows/ship.js"', `scriptPath: "${SHIP_LAUNCH_SCRIPT}"`);
  return launched.replaceAll('Skill("ship")', 'Skill("ship-issue")') + MISSING_SKILL_LINE + "\n";
}

/** The old skill name as a call, exactly. `Skill("ship-issue")` does not match it. */
const OLD_CALL = /Skill\("ship"\)/;

/**
 * Phrases that FORBID direct shipping. The direct-mode rule must contain none
 * of them; the harness-mode rule must contain all of them. Asserted against
 * the rendered text and not against a flag, because the agent reads the text.
 */
const PROHIBITIONS = [
  "must go through the ship workflow",
  "never spawn agents directly",
  "NEVER spawn Marcus, Quinn, or Rook directly",
];

function ruleFor(config: Record<string, unknown> | null): string {
  const rules = generateScopedRules(mockProjectScan({ harnessConfig: config as any }));
  const rule = rules.find(r => r.filename === "ship-workflow.md");
  if (!rule) throw new Error("the generator emitted no ship-workflow.md at all");
  return rule.content;
}

describe("#911 AC-1: an absent ship block is byte-identical to the pre-#911 generator", () => {
  // Two changes since: the launch path (#2288), because `workflows/ship.js`
  // is over the Workflow tool's script cap, and the skill's name with its
  // fallback (#2930). These two cases pin "the pre-#911 body with only those
  // changed", so any other drift is still caught.
  test("the harness body is the pre-#911 one with only the launch path (#2288) and the skill's name and fallback (#2930) changed", () => {
    expect(bodySha(PRE_911_BODY)).toBe(PRE_911_BODY_SHA);
    expect(currentHarnessBody(PRE_911_BODY)).not.toBe(PRE_911_BODY);
    expect(shipWorkflowRule({ mode: "harness" })).toBe(currentHarnessBody(PRE_911_BODY));
  });

  test("absent config, absent ship block and an explicit harness mode all render that same body", () => {
    for (const config of [null, {}, { project: "x" }, { ship: { mode: "harness" } }]) {
      expect(bodySha(ruleFor(config))).toBe(bodySha(currentHarnessBody(PRE_911_BODY)));
    }
  });

  test("this repository's own rule file agrees with the mode this repository declares", () => {
    // Deliberately NOT pinned to the harness sha: rungate itself went
    // `"direct"` in this change, so a case asserting the pre-#911 body here
    // would assert that the flag does not work. It compares the live file to
    // whatever the live CONFIG resolves to, which is the property that has to
    // hold in both modes and which catches the tree drifting from its own
    // declaration.
    //
    // A prefix match rather than an equality because the live file carries a
    // hand-added launch-base section below the generated part (#644); the
    // scaffold reports it PRESERVED, so the `generated-sha:` records what the
    // GENERATOR would write and not the whole body.
    // Through the loader, never by path — `.claude/rules/config-access.md`.
    const config = tryLoadRungateConfig(REPO);
    expect(config).not.toBeNull();
    const expected = shipWorkflowRule(resolveShipPolicy(config as Record<string, unknown>));
    const live = readFileSync(join(REPO, ".claude", "rules", "ship-workflow.md"), "utf-8");
    expect(declaredSha(live)).toBe(bodySha(expected));
    expect(ruleBody(live).startsWith(ruleBody(expected))).toBe(true);
  });

  test("DEFAULT_SHIP_MODE is harness, and absent resolves to it carrying no date or reason", () => {
    expect(DEFAULT_SHIP_MODE).toBe("harness");
    expect(resolveShipPolicy(null)).toEqual({ mode: "harness" });
    expect(resolveShipPolicy({})).toEqual({ mode: "harness" });
  });
});

describe('#911 AC-2: "harness" forbids direct shipping and "direct" does not', () => {
  // The non-vacuity guard for this whole describe: two empty strings are
  // byte-identical and contain no prohibition either, so both renderings are
  // established as real documents before anything is asserted about absence.
  const harness = ruleFor(null);
  const direct = ruleFor(DIRECT);

  test("both renderings are substantial documents, not empty strings", () => {
    expect(harness.length).toBeGreaterThan(400);
    expect(direct.length).toBeGreaterThan(400);
    expect(harness).not.toBe(direct);
  });

  test("the harness rule forbids direct shipping, in those words", () => {
    for (const phrase of PROHIBITIONS) expect(harness).toContain(phrase);
  });

  test("the direct rule contains none of those prohibitions", () => {
    for (const phrase of PROHIBITIONS) expect(direct).not.toContain(phrase);
  });

  test("the direct rule states the configured date and reason", () => {
    expect(direct).toContain("2026-10-19");
    expect(direct).toContain("stabilising RunGate and clearing backlogs");
  });

  test("the date and reason are read from config, not baked in", () => {
    const other = ruleFor({ ship: { mode: "direct", since: "2025-01-02", reason: "a different reason entirely" } });
    expect(other).toContain("2025-01-02");
    expect(other).toContain("a different reason entirely");
    expect(other).not.toContain("2026-10-19");
    expect(other).not.toContain("stabilising RunGate");
  });

  test("the direct rule says what to do INSTEAD, not merely what not to do", () => {
    // "Do not use the harness" is not an instruction anybody can follow.
    expect(direct).toContain("--add-assignee @me");
    expect(direct).toContain("origin/main");
    expect(direct).toContain("regression test first");
    expect(direct).toContain("auto-merge");
  });

  test("the direct rule says the ship workflow was retired by ADR-051, so nobody looks for a launch path", () => {
    expect(direct).toContain('"harness"');
    expect(direct).toContain("ADR-051");
    expect(direct).not.toContain("workflows/ship.js");
  });
});

/**
 * #925: the lane told agents to open a PR and said nothing about who CLOSES
 * the issue, so the lane closed it by hand — and GitHub attributes a hand-typed
 * close to nobody. `issue-audit.yml` went red on 2026-10-17 and stayed red five
 * days reporting the lane's own output: 63 of 100 closed issues with no ship
 * record, #900 closed 26 seconds after its own PR merged.
 *
 * The instruction and the audit are two positions describing ONE grammar with
 * nothing comparing them, which is #621's shape. So none of this asserts that
 * the rule contains a phrase. It runs the audit's own reader —
 * `issueClosingReference` from `lib/prior-branch.ts`, the #887 binding that
 * matches the same text GitHub does — over the rule's own step. Reword the step
 * into something GitHub would not honour and the reader says so.
 *
 * **The cheapest wrong fix, named: drop the `<N>` placeholder and write a
 * concrete issue number so the example "looks right".** Every future PR would
 * then be instructed to close one particular issue. The cases survive it
 * NON-vacuously — the step is substituted with several unrelated numbers and
 * all are required, so a hardcoded number is red for every number but its own.
 */
describe("#925: the direct-ship lane instructs a close the AUDIT'S OWN reader recognises", () => {
  const direct = ruleFor(DIRECT);

  /**
   * Search the slice, not the document. The whole rule is thousands of
   * characters and mentions issues in several places; a closing keyword
   * anywhere in it would satisfy a document-wide search while the PR step said
   * nothing. The cut is asserted non-empty AND bounded before anything is read
   * off it, because a slice that failed to find its section is an empty string
   * and an empty string contains nothing — indistinguishable from a clean read.
   */
  const MARKER = "6. **Let the PR close the issue";
  function closeStep(rule: string): string {
    const at = rule.indexOf(MARKER);
    if (at === -1) return "";
    const end = rule.indexOf("\n## ", at);
    return rule.slice(at, end === -1 ? rule.length : end);
  }

  const step = closeStep(direct);

  test("the cut found its section and stops before the next heading", () => {
    expect(step.length).toBeGreaterThan(80);
    expect(step).not.toContain("\n## ");
    expect(step.startsWith(MARKER)).toBe(true);
  });

  test("filled in, the step is a closing reference by the reader the audit uses", () => {
    // Several unrelated numbers, not one: a step carrying a hardcoded issue
    // number would pass for that number and fail for every other, which is
    // exactly the cheap repair named above.
    for (const n of [925, 7, 1769, 100000]) {
      expect(issueClosingReference(n)(step.replace("<N>", String(n)))).toBe(true);
    }
  });

  test("the reader REJECTS the pre-#925 step, so these cases are witnesses", () => {
    // The genuine prior wording, verbatim. Without this the cases above could
    // not tell a rule that fixed the gap from a reader that accepts anything.
    const before =
      "5. **Open a PR and enable auto-merge.** Review happens there, where it is\n" +
      "   durable and where CI already runs.";
    for (const n of [925, 7, 1769, 100000]) {
      expect(issueClosingReference(n)(before.replace("<N>", String(n)))).toBe(false);
    }
  });

  test("the step names the hand-close that actually fires first, so it can be avoided", () => {
    // Prose, and asserted as prose: a reader cannot execute this half. What it
    // buys is that the lane's instruction names the specific command whose
    // output the audit reports, rather than a general exhortation. The
    // behavioural half is the three cases above.
    expect(step).toContain("gh issue close");
    expect(step).toContain("attributed to nobody");
  });

  test("the harness-mode rule is untouched by this — it has no such lane", () => {
    expect(closeStep(ruleFor(null))).toBe("");
  });
});

describe("#911 AC-3: an unreadable ship block REFUSES rather than defaulting", () => {
  const unusable: Array<[string, unknown]> = [
    ["a typo'd mode", { mode: "dierct" }],
    ["a mode from another vocabulary", { mode: "manual" }],
    ["an empty-string mode", { mode: "" }],
    ["a non-string mode", { mode: true }],
    ["a block declaring no mode at all", {}],
    ["a block that is a string", "direct"],
    ["a block that is an array", [{ mode: "direct" }]],
    ["direct with no since", { mode: "direct", reason: "because" }],
    ["direct with a prose date", { mode: "direct", since: "October 19", reason: "because" }],
    ["direct with no reason", { mode: "direct", since: "2026-10-19" }],
    ["direct with a blank reason", { mode: "direct", since: "2026-10-19", reason: "   " }],
    // #2944: the shape of a date is not a date.
    ["direct on a day that does not exist", { mode: "direct", since: "2026-02-31", reason: "because" }],
    ["direct in a month that does not exist", { mode: "direct", since: "2026-13-01", reason: "because" }],
    ["direct on 29 February of a year that is not a leap year", { mode: "direct", since: "2026-02-29", reason: "because" }],
  ];

  test("#2944 review: a real date in years 0000 to 0099 resolves, so no century offset is applied", () => {
    // `Date.UTC` reads years 0 to 99 as 1900 to 1999, and the read-back then refused a real day.
    for (const since of ["0050-06-01", "0099-06-15", "0004-02-29"]) {
      expect(resolveShipPolicy({ ship: { mode: "direct", since, reason: "because" } }), since).toEqual({ mode: "direct", since, reason: "because" });
    }
  });

  test("#2944: a real leap day resolves, so the calendar check is not refusing every 29 February", () => {
    expect(resolveShipPolicy({ ship: { mode: "direct", since: "2028-02-29", reason: "because" } })).toEqual({
      mode: "direct", since: "2028-02-29", reason: "because",
    });
  });

  test("#2944: the refusal names the impossible date", () => {
    expect(() => resolveShipPolicy({ ship: { mode: "direct", since: "2026-02-31", reason: "because" } })).toThrow(/2026-02-31.*calendar/);
  });

  for (const [label, ship] of unusable) {
    test(`${label} throws, and does NOT resolve to "${DEFAULT_SHIP_MODE}"`, () => {
      let resolved: unknown = "nothing was returned";
      expect(() => {
        resolved = resolveShipPolicy({ ship } as Record<string, unknown>);
      }).toThrow(ShipModeError);
      // The second half is the one that survives the cheapest wrong fix: a
      // silent fallback makes the throw disappear AND makes this value a
      // harness policy, so the case is red either way.
      expect(resolved).toBe("nothing was returned");
    });
  }

  test("the refusal names the offending value and every mode that exists", () => {
    try {
      resolveShipPolicy({ ship: { mode: "dierct" } });
      throw new Error("expected a refusal");
    } catch (e) {
      const message = (e as Error).message;
      expect(e).toBeInstanceOf(ShipModeError);
      expect(message).toContain('"dierct"');
      for (const mode of SHIP_MODES) expect(message).toContain(`"${mode}"`);
      expect(message).toContain(".claude/rungate/config.json");
    }
  });

  test("the refusal reaches the generator, so a scaffold cannot emit a rule over a typo", () => {
    expect(() => ruleFor({ ship: { mode: "dierct" } })).toThrow(ShipModeError);
  });
});

describe("#911 AC-4: the UPDATE path replaces an existing consumer's rule, not just the create path", () => {
  /** A consumer that already carries the pre-#911 rule, stamped as the harness wrote it. */
  function existingConsumer(ship: unknown): { root: string; rulePath: string } {
    const root = mkdtempSync(join(tmpdir(), "rg-911-consumer-"));
    mkdirSync(join(root, ".claude", "rules"), { recursive: true });
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "consumer-911" }, null, 2));
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ project: "consumer-911", repo: "o/consumer-911", issueRepo: "o/consumer-911", ...(ship === undefined ? {} : { ship }) }, null, 2),
    );
    // Byte-for-byte what a consumer scaffolded before #911 holds on disk.
    const rulePath = join(root, ".claude", "rules", "ship-workflow.md");
    writeFileSync(
      rulePath,
      `---
description: All implementation work must go through the ship workflow — never spawn agents directly
generated-sha: ${PRE_911_BODY_SHA}
---

## Ship Workflow Required

When shipping an issue or implementing code changes, use the ship workflow:

\`\`\`
Skill("ship")  →  Workflow({ scriptPath: "workflows/ship.js" })
\`\`\`

**NEVER spawn Marcus, Quinn, or Rook directly with the Agent tool.** The ship workflow captures transcripts, runs compliance grading, and enforces gates. Spawning agents directly bypasses all measurement.

If Skill("harness") or Skill("goal") fails, fall back to Skill("ship") with the issue number.
`,
    );
    return { root, rulePath };
  }

  test("the planted file is genuinely the pre-#911 one the harness recognises as its own", () => {
    // Without this the UPDATE below could be a `create` wearing an update's
    // name, or a `preserve` nobody noticed, and the case would pass over a
    // generator that never ran.
    const { root, rulePath } = existingConsumer(undefined);
    try {
      const before = readFileSync(rulePath, "utf-8");
      expect(declaredSha(before)).toBe(PRE_911_BODY_SHA);
      expect(bodySha(before)).toBe(PRE_911_BODY_SHA);
      for (const phrase of PROHIBITIONS) expect(before).toContain(phrase);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('re-scaffolding an EXISTING consumer with "direct" actually replaces the file on disk', () => {
    const { root, rulePath } = existingConsumer(DIRECT.ship);
    try {
      const actions: string[] = [];
      generateAgentsMdContent(root, "code", actions);

      const after = readFileSync(rulePath, "utf-8");
      expect(actions).toContain("UPDATED: .claude/rules/ship-workflow.md");
      // Assert the TEXT, not that a write happened: a generator that threw
      // halfway leaves a file, and an empty one compares equal to an empty one.
      expect(after.length).toBeGreaterThan(400);
      expect(after).toContain("2026-10-19");
      expect(after).toContain("stabilising RunGate and clearing backlogs");
      for (const phrase of PROHIBITIONS) expect(after).not.toContain(phrase);
      // And it is stamped, so the NEXT re-scaffold still owns it.
      expect(declaredSha(after)).toBe(bodySha(after));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the same existing consumer with no ship block gets the launch path (#2288), the skill's name and fallback (#2930), and nothing else", () => {
    const { root, rulePath } = existingConsumer(undefined);
    try {
      const before = readFileSync(rulePath, "utf-8");
      generateAgentsMdContent(root, "code", []);
      const after = readFileSync(rulePath, "utf-8");
      expect(ruleBody(after)).toBe(currentHarnessBody(ruleBody(before)));
      expect(declaredSha(after)).toBe(bodySha(after));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an existing consumer with a typo'd mode refuses the whole scaffold and leaves the file alone", () => {
    const { root, rulePath } = existingConsumer({ mode: "dierct", since: "2026-10-19", reason: "x" });
    try {
      const before = readFileSync(rulePath, "utf-8");
      expect(() => generateAgentsMdContent(root, "code", [])).toThrow(ShipModeError);
      expect(readFileSync(rulePath, "utf-8")).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#2930: the generated ship rule names the ship-issue skill, and says what to do without it", () => {
  const harness = ruleFor(null);
  const direct = ruleFor(DIRECT);

  test("the harness rule calls the ship-issue skill, and never the old name", () => {
    expect(harness).toContain('Skill("ship-issue")  →  Workflow');
    expect(harness).not.toMatch(OLD_CALL);
  });

  test("on a machine without the skill, the harness rule says to launch the workflow directly, with the issue number", () => {
    const line = harness.split("\n").find(l => l.includes('Skill("ship-issue") is not available'));
    expect(line, "no line says what to do when the skill is missing").toBeDefined();
    expect(line).toContain(`Workflow({ scriptPath: "${SHIP_LAUNCH_SCRIPT}" })`);
    expect(line).toContain("issue number");
  });

  test("the direct rule names the ship-issue skill where it says not to call it, and never the old name", () => {
    expect(direct).toContain('Do not call `Skill("ship-issue")`');
    expect(direct).not.toMatch(OLD_CALL);
  });

  // Review round 1 of #2937: until ADR-029 step 1 the skill is installed on
  // one machine, so the direct rule must not say it works everywhere.
  test("the direct rule does not claim the skill launches a workflow, which ADR-051 retired", () => {
    expect(direct).not.toContain("where that skill is installed");
    expect(direct).not.toMatch(/Skill\("ship-issue"\)`? and\s+`?workflows\/ship\.js`? are unchanged and still work/);
  });

  test("the minimal profile's reason for leaving the rule out names the ship-issue skill", () => {
    const reason = RULES_NOT_MINIMAL.get("ship-workflow.md");
    expect(reason).toContain('Skill("ship-issue")');
    expect(reason).not.toMatch(OLD_CALL);
  });
});

/**
 * #1656: direct mode is the lane this project ships on, so the work loop's two
 * pre-PR steps are stated here too. The targeted-test step says to paste the
 * command and its verbatim output into the PR body, and before the PR opens a
 * subagent that did not write the change reads the diff with only the issue
 * beside it. This is the instruction, not an observed run, so neither of the
 * two criteria the issue names is ticked by it.
 *
 * Each step is cut out of "What to do instead" before anything is read off
 * it, so a phrase elsewhere in the rule cannot satisfy a case. Step 6 keeps
 * its number: the #925 cut above and two documents outside this file name it.
 */
describe("#1656: the direct rule shows the test output and has the diff reviewed before the PR opens", () => {
  const direct = ruleFor(DIRECT);
  const steps = structuralCut(direct, "## What to do instead", { endAnchor: "\n## " });
  // Whitespace folded after the cut: a re-wrapped line is the same instruction.
  const fold = (text: string) => text.replace(/\s+/g, " ");
  const testStep = fold(structuralCut(steps, "4. **Run targeted tests**", { endAnchor: "\n5. " }));
  const reviewStep = fold(structuralCut(steps, "\n5. ", { endAnchor: "\n6. " }));

  test("the targeted-test step says to paste the command and its verbatim output into the PR body", () => {
    expect(testStep).toContain("verbatim output");
    expect(testStep).toContain("PR body");
  });

  test("a fresh-context subagent reviews the diff, given only the diff and the issue, before the PR is opened", () => {
    expect(reviewStep).toContain("fresh-context subagent");
    expect(reviewStep).toContain("`git diff origin/main...`");
    expect(reviewStep).toContain("only the diff and the issue");
    expect(reviewStep).toContain("findings in the PR body");
    expect(reviewStep).toContain("never ask it to run git in your checkout");
    const review = reviewStep.indexOf("fresh-context subagent");
    const open = reviewStep.indexOf("open the PR");
    expect(open, "step 5 no longer says to open the PR").toBeGreaterThan(-1);
    expect(open, "the review must come before the PR opens").toBeGreaterThan(review);
  });

  // Review round 1 of #3124: the diff reads committed work only, so the step
  // commits first; and a fix made after the review re-runs step 4, so the
  // pasted output is from the tree that ships.
  test("the review step commits before the diff is read, and a fix after it re-runs step 4", () => {
    const commit = reviewStep.indexOf("commit");
    expect(commit, "step 5 does not say to commit").toBeGreaterThan(-1);
    expect(commit, "the commit must come before the review").toBeLessThan(reviewStep.indexOf("fresh-context subagent"));
    expect(reviewStep).toContain("re-run step 4");
  });

  // #3968: a pasted 500-line diff sits in the worker's context and the
  // reviewer's both, so workers broke the rule to finish; and a `$(cat <file>)`
  // in a prompt reached the subagent as literal text. The route that works is
  // two files outside the checkout, read by absolute path.
  test("the diff and the issue reach the reviewer as two files under $TMPDIR, read by path, never pasted (#3968)", () => {
    expect(reviewStep).toContain('git diff origin/main... > "${TMPDIR:-/tmp}/');
    expect(reviewStep).toContain('gh issue view <N> --json title,body > "${TMPDIR:-/tmp}/');
    expect(reviewStep).toContain("outside your checkout");
    expect(reviewStep).toContain("absolute paths");
    expect(reviewStep).toContain("Paste neither into its prompt");
    expect(reviewStep, "a prompt is not a shell").toContain("a prompt is not a shell");
    // the old instruction, and the reading of it that cost a review round
    expect(reviewStep).not.toContain("Paste that");
    expect(reviewStep).not.toContain("into the reviewer's prompt");
  });

  test("this repository's committed rule carries the same step 5 as the one the generator renders (#3968)", () => {
    const committed = readFileSync(join(import.meta.dir, "..", ".claude/rules/ship-workflow.md"), "utf8");
    const committedSteps = structuralCut(committed, "## What to do instead", { endAnchor: "\n## " });
    expect(fold(structuralCut(committedSteps, "\n5. ", { endAnchor: "\n6. " }))).toBe(reviewStep);
  });

  test("a Linux consumer's shell has no TMPDIR, so the paths fall back to /tmp rather than the filesystem root (#3968)", () => {
    expect(reviewStep).toContain('> "${TMPDIR:-/tmp}/pre-pr-<N>.diff"');
    expect(reviewStep).not.toContain('"$TMPDIR/');
  });

  test("the close step keeps its number, and the harness rule carries none of this", () => {
    expect(steps).toContain("\n6. **Let the PR close the issue");
    const harness = ruleFor(null);
    expect(harness).not.toContain("fresh-context subagent");
    expect(harness).not.toContain("verbatim output");
  });
});

/**
 * #3259: the two instructions that send an agent to the pre-PR review name the
 * heading its findings go under, and it is a heading the reader behind
 * the warning about CRC-A2 accepts (`prePrEvidenceViolations`, ADR-033
 * decision 3).
 * Before this, the direct rule said "put its findings in the PR body" and the
 * work loop said "the review's findings": an agent following either exactly
 * could do the review and still draw the warning.
 *
 * Each case reads the heading OFF the rendered instruction and hands it to the
 * reader, so renaming the heading in an instruction, or narrowing the reader,
 * turns a case red; neither can move without the other. The control case
 * shows the reader refuses some other heading, so the acceptance below is not
 * a reader that accepts everything.
 */
describe("#3259: both pre-PR review instructions name the heading closing-references reads", () => {
  const fold = (text: string) => text.replace(/\s+/g, " ");
  const directSteps = structuralCut(ruleFor(DIRECT), "## What to do instead", { endAnchor: "\n## " });
  const loop = processFiles(false).find(f => f.path === WORK_LOOP_COMMAND_PATH)?.content ?? "";
  const instructions: [string, string][] = [
    ["the direct ship rule's step 5", fold(structuralCut(directSteps, "\n5. ", { endAnchor: "\n6. " }))],
    ["the work loop's step 5", fold(structuralCut(loop, "5. **Fresh-context review:**", { endAnchor: "\n6. " }))],
    ["the work loop's step 6", fold(structuralCut(loop, "6. **Pull request:**", { endAnchor: "\n7. " }))],
  ];

  /** Every markdown heading a step spells as a code span, such as `## Pre-PR review`. */
  const namedHeadings = (step: string) => [...step.matchAll(/`(#{1,6} [^`]+)`/g)].map(m => m[1]!);

  /** The review warning the reader prints for a body, and nothing else it prints. */
  const reviewWarnings = (body: string) =>
    prePrEvidenceViolations({ body, changedPaths: ["lib/x.ts"], author: null, testCommand: null, filesTotal: 1 })
      .filter(v => v.includes("CRC-A2"));

  test("control: the reader warns on findings under some other heading", () => {
    expect(reviewWarnings("Fixes #1\n\n## Review\n\nNo findings.\n")).toHaveLength(1);
  });

  for (const [where, step] of instructions) {
    test(`${where} names the Pre-PR review heading, and the reader accepts it`, () => {
      const headings = namedHeadings(step);
      expect(headings, `${where} names no heading for the findings`).toEqual(["## Pre-PR review"]);
      expect(reviewWarnings(`Fixes #1\n\n${headings[0]}\n\nNo findings.\n`)).toEqual([]);
    });
  }

  // A clean review must land under the heading too: "or that it found none"
  // read alone lets an agent write an unheaded line and still draw the warning.
  for (const [where, step] of instructions.filter(([, s]) => s.includes("found none"))) {
    test(`${where} puts a clean review's "found none" under that heading`, () => {
      expect(step).toMatch(/under that heading[^.]*found none/);
    });
  }
});
