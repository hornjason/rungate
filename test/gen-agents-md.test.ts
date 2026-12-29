/**
 * Generator unit test: agents-md
 * AC-4: Tests generators with mock ProjectScan data
 */
import { afterAll, test, expect, describe } from "bun:test";
import { generateAgentsMd, generateScopedRules, UPSTREAM_FILING_COMMAND, upstreamRepository } from "../lib/generators/agents-md";
import { criterionAnswer, NAMES_NONE } from "../lib/board-mirror";
import { mockProjectScan, type ProjectScan } from "../lib/generators/types";
import { isRuleIncluded } from "../lib/scaffold/profiles";
import { commentClaimForm, titleCall } from "../lib/sc-claim-forms";
import { scanProject } from "../lib/scanner";
import {
  adjudicateFiling,
  COMMENT_EXEMPTIONS,
  declaredExemption,
  filingAttempts,
  measuredCorpus,
  namedClaim,
} from "../lib/issue-filing-gate";
import { join } from "path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { preserveSections } from "../lib/agents-md-sections";

describe("generateAgentsMd with mock ProjectScan", () => {
  test("returns string containing project name and identity", () => {
    const scan = mockProjectScan({
      name: "alpha-project",
      identity: "Alpha project for testing generators",
      techStack: ["Bun", "TypeScript"],
      repoUrl: "https://github.com/test/alpha",
    });
    const result = generateAgentsMd(scan);
    expect(typeof result).toBe("string");
    expect(result).toContain("alpha-project");
    expect(result).toContain("Alpha project for testing generators");
  });

  test("includes tech stack in output", () => {
    const scan = mockProjectScan({
      name: "beta",
      techStack: ["Node.js", "ESM", "React"],
    });
    const result = generateAgentsMd(scan);
    expect(result).toContain("**Tech:** Node.js, ESM, React");
  });

  test("includes key files table rows in scoped rules", () => {
    const scan = mockProjectScan({
      name: "gamma",
      keyFiles: [
        { file: "AGENTS.md", what: "Entry point", when: "Always" },
        { file: "Makefile", what: "Build commands", when: "Deploying" },
      ],
    });
    const rules = generateScopedRules(scan);
    const keyFilesRule = rules.find(r => r.filename === "key-files.md");
    expect(keyFilesRule).toBeDefined();
    expect(keyFilesRule!.content).toContain("| AGENTS.md | Entry point | Always |");
    expect(keyFilesRule!.content).toContain("| Makefile | Build commands | Deploying |");
  });

  test("includes specs table in scoped rules", () => {
    const scan = mockProjectScan({
      name: "delta",
      specs: [
        { file: "AUTH-SPEC.md", governs: "Authentication flow", testable: "yes" },
      ],
    });
    const rules = generateScopedRules(scan);
    const specsRule = rules.find(r => r.filename === "specs-routing.md");
    expect(specsRule).toBeDefined();
    expect(specsRule!.content).toContain("| AUTH-SPEC.md | Authentication flow | yes |");
  });

  test("includes repo URL", () => {
    const scan = mockProjectScan({
      name: "epsilon",
      repoUrl: "https://github.com/org/epsilon",
    });
    const result = generateAgentsMd(scan);
    expect(result).toContain("https://github.com/org/epsilon");
  });

  test("includes doc routing entries in scoped rules", () => {
    const scan = mockProjectScan({
      name: "zeta",
      docRouting: [
        { need: "API reference", file: "docs/api.md" },
      ],
    });
    const rules = generateScopedRules(scan);
    const docsRule = rules.find(r => r.filename === "docs-routing.md");
    expect(docsRule).toBeDefined();
    expect(docsRule!.content).toContain("API reference");
  });

  test("includes consumers section when present", () => {
    const scan = mockProjectScan({
      name: "eta",
      consumers: ["project-a", "project-b"],
    });
    const result = generateAgentsMd(scan);
    expect(result).toContain("Consumers (2)");
    expect(result).toContain("project-a");
  });

  test("omits consumers section when empty", () => {
    const scan = mockProjectScan({
      name: "theta",
      consumers: [],
    });
    const result = generateAgentsMd(scan);
    expect(result).not.toContain("Consumers");
  });

  test("includes test command in output", () => {
    const scan = mockProjectScan({
      name: "iota",
      testCmd: "npm test",
    });
    const result = generateAgentsMd(scan);
    expect(result).toContain("npm test");
  });
});

/**
 * #1657 / CRC-A3: non-goals are the one part of the four that nothing can
 * infer, so the project writes them under `## Non-goals` and the generator
 * keeps them. It never writes one of its own.
 */
describe("#1657: the Non-goals section is the project's, and survives a re-scaffold", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const NON_GOALS = "## Non-goals\n\n- Shipping fast for its own sake.\n- A spec as the to-do list.";
  const withExisting = (body: string | null) => {
    const root = mkdtempSync(join(tmpdir(), "agents-md-non-goals-"));
    roots.push(root);
    if (body !== null) writeFileSync(join(root, "AGENTS.md"), `---\nowner: x\n---\n\n${body}`);
    return mockProjectScan({ root, identity: "The identity line.", techStack: ["Bun"] });
  };

  test("#1657 NG-1: an existing section is carried forward verbatim, after the identity and before the rules", () => {
    const out = generateAgentsMd(withExisting(`# p\n\n## Rules\n\n- old\n\n${NON_GOALS}\n\n## Commands\n`), "2026-11-30");
    expect(out).toContain(`**Tech:** Bun\n<!-- TODO: Add repo URL`);
    const at = out.indexOf(NON_GOALS);
    expect(at, "the section was not carried forward verbatim").toBeGreaterThan(out.indexOf("The identity line."));
    expect(at).toBeLessThan(out.indexOf("## Rules"));
    expect(out.match(/^## Non-goals/gm)).toHaveLength(1);
  });

  test("#1657 NG-2: with no section on disk, none is written", () => {
    expect(generateAgentsMd(withExisting(null), "2026-11-30")).not.toMatch(/non-goals/i);
    expect(generateAgentsMd(withExisting("# p\n\n## Rules\n\n- r\n"), "2026-11-30")).not.toMatch(/non-goals/i);
  });

  test("#1657 NG-3: a bare heading is not carried, so an emptied section does not come back as an empty one", () => {
    expect(generateAgentsMd(withExisting("# p\n\n## Non-goals\n\n## Rules\n"), "2026-11-30")).not.toMatch(/non-goals/i);
  });

  test("#1657 NG-4: the output is a fixed point of its own generator", () => {
    const first = generateAgentsMd(withExisting(`# p\n\n${NON_GOALS}\n`), "2026-11-30");
    const scan = withExisting(null);
    writeFileSync(join(scan.root, "AGENTS.md"), first);
    expect(generateAgentsMd(scan, "2026-11-30")).toBe(first);
  });

  test("#1657 NG-6: a fenced `## ` line inside the section is carried with its fence, and the rules after it stay prose", () => {
    const body = "# p\n\n## Non-goals\n\n- Not X\n\n```sh\n## run this\n- Not Y\n```\n\n## Rules\n\n- r\n";
    const out = generateAgentsMd(withExisting(body), "2026-11-30");
    expect(out).toContain("- Not Y");
    const beforeRules = out.slice(0, out.indexOf("\n## Rules"));
    expect(beforeRules.match(/^```/gm), "an odd number of fence lines leaves the rules inside a code block").toHaveLength(2);
  });

  test("#1657 NG-5: beside Hard Constraints, each section appears once and Non-goals comes first", () => {
    const existing = `---\nowner: x\n---\n\n# p\n\n## Hard Constraints\n\n- keep port 7777\n\n${NON_GOALS}\n\n## Rules\n\n- r\n`;
    const scan = withExisting(null);
    writeFileSync(join(scan.root, "AGENTS.md"), existing);
    const merged = preserveSections(existing, generateAgentsMd(scan, "2026-11-30"));
    expect(merged.lost).toEqual([]);
    expect(merged.content.match(/^## Non-goals/gm)).toHaveLength(1);
    expect(merged.content.match(/^## Hard Constraints/gm)).toHaveLength(1);
    expect(merged.content.indexOf("## Non-goals")).toBeLessThan(merged.content.indexOf("## Hard Constraints"));
    expect(merged.content.indexOf("- keep port 7777")).toBeLessThan(merged.content.indexOf("## Rules"));
  });
});

/**
 * #1742 — the scaffolded rule that tells a consumer where an upstream problem
 * goes.
 *
 * Three properties, and each is here because nothing else in the tree can see
 * it go wrong. The budget is deliberately NOT one of them:
 * `test/instruction-surface-budget.test.ts` already decides whether the
 * surface fits, and a second assertion over that same reading would be two
 * deciders agreeing — a mutation of either would leave the other holding
 * every case up (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
describe("#1742: reporting-upstream, the rule a consumer files from", () => {
  const ruleFor = (profile: "full" | "minimal") =>
    generateScopedRules(mockProjectScan({ name: "consumer" }))
      .filter(r => isRuleIncluded(r.filename, profile))
      .find(r => r.filename === "reporting-upstream.md");

  /**
   * A minimal consumer is if anything the LIKELIEST to find something and
   * have nowhere to put it, so `RULES_NOT_MINIMAL` must not acquire this
   * filename. That map is hand-maintained and adding a line to it is the
   * cheapest way to shave the minimal profile — this is the case that makes
   * it cost something.
   */
  test("#1742 / AC-1: emitted into the minimal profile, not only full", () => {
    expect(ruleFor("full")).toBeDefined();
    expect(
      ruleFor("minimal"),
      "reporting-upstream.md is excluded from the minimal profile — remove it " +
        "from RULES_NOT_MINIMAL in lib/scaffold/profiles.ts. A minimal consumer " +
        "still has an upstream to report to (#1742).",
    ).toBeDefined();
  });

  /**
   * The label is the decision, and it is the half most likely to be lost to a
   * tidy-up. `external-audit` means *rungate audited something else* — the
   * opposite direction — and fifteen open issues already carry it because
   * consumers reached for the nearest available label. A rule that permits it
   * re-creates the exact state #1742 was filed about, with every suite green.
   */
  test("#1742 / AC-2: names `from-consumer`, and rules `external-audit` out by name", () => {
    const body = ruleFor("full")!.content;
    expect(body).toContain("--label from-consumer");
    expect(
      body.includes("external-audit"),
      "the rule no longer mentions `external-audit`. Naming the wrong label and " +
        "saying why is the point — a consumer who cannot see it ruled out picks " +
        "it, which is what #1742 measured.",
    ).toBe(true);
  });

  /**
   * `--repo hornjason/rungate`, spelled out. A consumer running
   * `gh issue create` with no `--repo` files against THEIR OWN repository,
   * which is where the report is invisible to the people who can act on it —
   * and the command would still look right in review.
   */
  test("#1742 / AC-3: the filing command targets the upstream repository explicitly", () => {
    const body = ruleFor("full")!.content;
    expect(body).toContain("gh issue create --repo hornjason/rungate");
  });

  /**
   * Raised by the AI review of #1813: the rule told the reporter to quote
   * "the `rungate` entry in your `package.json`", and this repository's own
   * `package.json` is `"name": "rungate"` with a top-level `version` — no
   * such entry. Nor has a workspace-linked consumer one: its entry is a
   * path.
   *
   * The review's suggested fix was an `isHarnessItself(scan.root)` branch,
   * and that is the half-fix. It catches rungate's own repo and NOT the
   * linked consumer named in the same paragraph, so it would close one of
   * the two cases while reading as if it closed both — the shape #1810 spent
   * three rounds on. The rule enumerates all three layouts in prose instead.
   *
   * So the property is that there IS no branch: scan the real harness root
   * and a consumer mock, and the rule's bytes must agree. A future
   * `isHarnessItself` branch in this rule makes them differ and this goes
   * red naming it — which is the only thing standing between the next agent
   * and the half-fix.
   */
  test("#1742 / AC-4: no harness-vs-consumer branch — one body, every layout named", () => {
    const harness = generateScopedRules(scanProject(join(import.meta.dir, "..")))
      .find(r => r.filename === "reporting-upstream.md")!;
    const consumer = ruleFor("full")!;

    expect(
      harness.content,
      "the reporting-upstream rule now differs between the harness and a consumer. " +
        "An isHarnessItself branch here closes rungate's own repo and NOT a " +
        "workspace-linked consumer, which is half the population the AI review of " +
        "#1813 named. Name every layout in the prose instead.",
    ).toBe(consumer.content);

    // All three layouts, and the honest answer when none of them resolves.
    for (const layout of ["dependencies", "link:", "this project IS rungate", "UNMEASURED"]) {
      expect(harness.content, `the rule stopped naming the \`${layout}\` case`).toContain(layout);
    }
  });
});

/**
 * #2375: a consumer gets the claim convention `sync-sc-status` enforces.
 *
 * Measured in one consumer on 2026-11-17: a dry run would have ticked six
 * criteria because build tests named the criterion they work toward in a
 * `describe` title, and the consumer had no rule saying a title is a claim.
 *
 * The examples in the rule are RUN through the two predicates that decide,
 * so the rule cannot promise a form the scanner does not honour, or call a
 * form safe that the scanner credits.
 */
describe("#2375: claiming-sc-coverage, the claim convention a consumer writes tests by", () => {
  const ruleFor = (profile: "full" | "minimal") =>
    generateScopedRules(mockProjectScan({ name: "consumer" }))
      .filter(r => isRuleIncluded(r.filename, profile))
      .find(r => r.filename === "claiming-sc-coverage.md");

  test("#2375: emitted into both profiles", () => {
    expect(ruleFor("full"), "scaffold does not emit claiming-sc-coverage.md").toBeDefined();
    expect(ruleFor("minimal"), "a minimal consumer runs sync-sc-status too").toBeDefined();
  });

  /** Backticked examples in the table under a heading line, up to the next blank-line-then-prose. */
  function examples(body: string, heading: string): string[] {
    const at = body.indexOf(heading);
    expect(at, `the rule lost its "${heading}" table`).toBeGreaterThan(-1);
    const rest = body.slice(at + heading.length);
    const table = rest.slice(0, rest.search(/\n\n(?!\|)/) === -1 ? undefined : rest.search(/\n\n(?!\|)/) + 1);
    return [...table.matchAll(/^\|[^|\n]*\|\s*`([^`]+)`\s*\|$/gm)].map(m => m[1]);
  }

  /** What the scanner makes of one example: a claim, a citation, or no id at all. */
  function reading(example: string): "claim" | "not-a-claim" | "no-id" {
    const id = /\bSC-\d+\b/.exec(example);
    if (id === null) return "no-id";
    const title = /^(.*?\b(?:describe|test|it)\b[^("']*\()\s*["'`]/.exec(example);
    if (title !== null) return titleCall(title[1]) === "runs" ? "claim" : "not-a-claim";
    return commentClaimForm(example, id.index, id[0]) !== null ? "claim" : "not-a-claim";
  }

  test("#2375: every example under 'Counts' is a claim to the scanner", () => {
    const counts = examples(ruleFor("full")!.content, "Counts as a claim");
    expect(counts.length, "the Counts table is empty, so this case is vacuous").toBeGreaterThanOrEqual(6);
    for (const ex of counts) expect(reading(ex), `the rule says \`${ex}\` counts; the scanner disagrees`).toBe("claim");
  });

  test("#2375: every example under 'Does not count' is NOT a claim to the scanner", () => {
    const not = examples(ruleFor("full")!.content, "Does not count");
    expect(not.length, "the Does-not-count table is empty, so this case is vacuous").toBeGreaterThanOrEqual(3);
    // Review of #2377: a row with no criterion id would pass `not.toBe("claim")`
    // without either predicate running. So every row reads exactly
    // "not-a-claim", except the ONE row whose point is that the id is absent —
    // and that row is held to what it says: a title that runs, naming an issue.
    const noId = not.filter(ex => reading(ex) === "no-id");
    expect(noId.length, `rows with no criterion id: ${noId.join(" · ")}`).toBe(1);
    const title = /^(.*?\b(?:describe|test|it)\b[^("']*\()\s*["'`]/.exec(noId[0]);
    expect(title && titleCall(title[1]), "the issue-number row is not a running title").toBe("runs");
    expect(noId[0], "the issue-number row names no issue").toMatch(/#\d+/);
    for (const ex of not.filter(e => e !== noId[0])) {
      expect(reading(ex), `the rule says \`${ex}\` is safe; the scanner credits it`).toBe("not-a-claim");
    }
  });

  test("#2375: it tells a test that only works toward a criterion what to write instead", () => {
    const body = ruleFor("full")!.content;
    expect(body).toContain("works toward");
    expect(body).toContain("issue number");
    expect(body).toContain("sync-sc-status");
  });

  test("#2375 CONTROL: the reader can tell the two apart", () => {
    // Or both tables could hold the same kind of example and the two cases
    // above would pass on an empty distinction.
    expect(reading("// covers SC-9012")).toBe("claim");
    expect(reading("// part of the work toward SC-9012")).toBe("not-a-claim");
    expect(reading('describe("SC-9012: x", () => {})')).toBe("claim");
    expect(reading('test.todo("SC-9012: x")')).toBe("not-a-claim");
  });
});

/**
 * #2318: a consumer's agent learns the filing gate from the rule, before the
 * gate refuses it.
 *
 * Measured in one consumer on 2026-11-17: the rule's command, run as written,
 * was answered `COMMENT_INSTEAD` until the body carried a `Cannot be a
 * comment:` line the rule never mentioned, and nothing installed named the
 * `Claim <N>` declaration either. So the rule's own command and example body
 * are RUN through the gate's adjudicator here, with no placeholder left that
 * the gate would read as an answer.
 */
describe("#2318: the rule's command passes the filing gate as written", () => {
  const rule = () =>
    generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === "reporting-upstream.md")!.content;

  /** The one fenced block of a language, refused when there is not exactly one. */
  function fenced(body: string, lang: string): string {
    const blocks = [...body.matchAll(new RegExp("^```" + lang + "\\n([\\s\\S]*?)^```$", "gm"))].map(m => m[1]);
    expect(blocks.length, `the rule carries ${blocks.length} \`\`\`${lang} blocks, and this reads exactly one`).toBe(1);
    return blocks[0];
  }

  /**
   * The example body with its placeholders filled the way a reporter would:
   * the symptom names a file, because the rule says to, and every other
   * placeholder gets prose that names nothing.
   */
  const filledBody = (symptom = "`lib/generators/agents-md.ts` writes a path that does not exist, 3 of 3 runs") =>
    fenced(rule(), "markdown")
      .replace(/<N>/g, "1")
      .replace(/<the symptom[^>\n]*>/, symptom)
      .replace(/<[^>\n]+>/g, "measured twice, same result");

  test("#2318 AC-2: the example body declares a claim and a reason the gate reads", () => {
    const body = filledBody();
    expect(namedClaim(body, { kind: "claims", numbers: [1] }), "the example names no claim the gate reads").toBe(1);
    expect(declaredExemption(body), "the example declares no reason the gate reads").not.toBeNull();
  });

  test("#2318 AC-2: the command and the example body together are ALLOWED by the gate", async () => {
    const cmd = fenced(rule(), "bash")
      .replace(/\\\n\s*/g, "")
      .replace(/"<[^"]*>"/g, '"the generated rule names a path that does not exist"')
      .replace(/<a file you wrote FIRST[^>]*>/, "/tmp/body.md");
    const attempts = filingAttempts(cmd);
    expect(attempts.length, `the rule's command is not one gh issue create: ${cmd}`).toBe(1);
    const v = await adjudicateFiling(attempts[0], async () => measuredCorpus([]), () => filledBody(), undefined, {
      kind: "claims",
      numbers: [1],
    });
    expect(v.refusal, `the gate refused the rule's own example: ${v.reason}`).toBeNull();
    expect(v.outcome).toBe("ALLOW");
  });

  test("#2318 AC-2 CONTROL: without the declarations the same filing is refused", async () => {
    const bare = filledBody()
      .split("\n")
      .filter(l => !/^(Claim|Cannot be a comment)/.test(l))
      .join("\n");
    const [attempt] = filingAttempts('gh issue create --repo hornjason/rungate --title "x" --body-file /tmp/body.md');
    const v = await adjudicateFiling(attempt, async () => measuredCorpus([]), () => bare, undefined, {
      kind: "claims",
      numbers: [1],
    });
    expect(v.refusal, "the control was allowed, so the case above witnesses nothing").not.toBeNull();
  });

  /**
   * Review of #2424: the first wording said a COMMAND satisfies the gate, and
   * the gate keys only on repository paths and shaped identifiers. So each
   * thing the rule says is not enough is run, and refused.
   */
  test("#2318 AC-2 CONTROL: a symptom naming only a command, or no path or function at all, is refused, as the rule warns", async () => {
    const [attempt] = filingAttempts('gh issue create --repo hornjason/rungate --title "x" --body-file /tmp/body.md');
    for (const symptom of ["the generated rule is wrong", "`bunx rungate scaffold .` skips the gates job, 2 of 2 runs"]) {
      const v = await adjudicateFiling(attempt, async () => measuredCorpus([]), () => filledBody(symptom), undefined, {
        kind: "claims",
        numbers: [1],
      });
      expect(v.refusal, `"${symptom}" was allowed, so the rule's warning describes no refusal`).not.toBeNull();
    }
    expect(rule(), "the rule no longer warns that a body must name a path or a function").toContain(
      "names no repository path and no function",
    );
    expect(rule(), "the rule no longer says a command alone is not enough").toContain("A command alone");
  });

  test("#2318 AC-2: a symptom naming a function in backticks is allowed, as the rule says", async () => {
    const [attempt] = filingAttempts('gh issue create --repo hornjason/rungate --title "x" --body-file /tmp/body.md');
    const v = await adjudicateFiling(
      attempt,
      async () => measuredCorpus([]),
      () => filledBody("`generateScopedRules` writes a path that does not exist, 3 of 3 runs"),
      undefined,
      { kind: "claims", numbers: [1] },
    );
    expect(v.refusal, `a function name was refused: ${v.reason}`).toBeNull();
  });

  test("#2318 AC-3: every reason the gate accepts is named, and the claim is this project's own", () => {
    const body = rule();
    for (const token of Object.keys(COMMENT_EXEMPTIONS)) {
      // Named AND glossed (review of #2424): a token with no meaning beside
      // it leaves a consumer guessing which one applies.
      // A string search, not a regex: a future token with a metacharacter in
      // it must not change what this matches (review of #2426).
      // The gloss is the rest of its line, and it must be words, not a character.
      const at = body.indexOf("`" + token + "`: ");
      const start = at + token.length + 4;
      const end = at === -1 ? -1 : body.indexOf("\n", start);
      const gloss = at === -1 ? "" : body.slice(start, end === -1 ? undefined : end);
      expect(
        gloss.split(/\s+/).filter(w => w !== "").length,
        `the rule does not name and explain \`${token}\`, which the gate accepts: "${gloss}"`,
      ).toBeGreaterThanOrEqual(3);
    }
    expect(body, "the rule does not say the claim comes from this project's SUCCESS.md (#2317)").toContain(
      "this project's `SUCCESS.md`",
    );
  });

  test("#2318 AC-1: a consumer's AGENTS.md, which always loads, names the rule; rungate's own does not", () => {
    const consumer = generateAgentsMd(mockProjectScan({ name: "consumer" }));
    expect(consumer, "a consumer agent that never opens package.json cannot learn the rule exists").toContain(
      ".claude/rules/reporting-upstream.md",
    );
    const harness = generateAgentsMd(scanProject(join(import.meta.dir, "..")));
    expect(harness, "rungate has no upstream, so its own AGENTS.md should not point at one").not.toContain(
      ".claude/rules/reporting-upstream.md",
    );
  });
});

/**
 * #3062: the label is what holds a consumer's report as awaiting rungate's
 * triage, so each producer of a report writes it from one source.
 *
 * `CONSUMER_LABEL` (lib/consumer-triage.ts) is that source. The board reads it
 * through the snapshot's `consumerIntake`, which is SC-2795's two-day grace
 * (test/board-snapshot.test.ts). The template and every prompt-audit draft
 * write it through `UPSTREAM_FILING_COMMAND`
 * (test/prompt-audit-command.test.ts). Each case pins the literal
 * `from-consumer`, the label hornjason/rungate carries. A producer that spells
 * its own copy survives a mutant of the constant, so this goes red under the
 * mutant only while the producer reads the constant.
 *
 * The example names no criterion and does not say it serves none. #1940 makes
 * a decline the router's outcome, never the filer's (#3064 was closed on it).
 */
describe("#3062: the template files with the label that holds a report as awaiting triage", () => {
  const rule = () =>
    generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === "reporting-upstream.md")!.content;

  test("#3062: the rule's one filing command is UPSTREAM_FILING_COMMAND, and it carries `--label from-consumer`", () => {
    const bash = [...rule().matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(m => m[1]);
    expect(bash, "the rule's filing command is not the exported one, so the drafts can drift from it").toEqual([
      `${UPSTREAM_FILING_COMMAND}\n`,
    ]);
    expect(UPSTREAM_FILING_COMMAND, "the filing command no longer sets the label the board's grace reads").toContain(
      "--label from-consumer \\\n",
    );
  });

  test("#3062: the prose says the label holds the report as awaiting triage, and the example declines nothing", () => {
    const prose = rule().replace(/\s+/g, " ");
    expect(prose, "the rule no longer says what the label does for the report").toContain(
      "The label is what holds the report as awaiting rungate's triage",
    );
    // Review of #3109: the grace needs the label, and the label alone does not
    // promise it. A board that cannot read its consumer intake graces nobody
    // (SC-2795), so the rule may say "only", never "gives".
    expect(prose, "the rule no longer says the label is needed for the two days").toContain(
      "only a labelled report gets two days before rungate's board counts it as naming no criterion",
    );
    expect(prose, "the rule promises the grace to every labelled report, and an unread intake graces none").not.toMatch(
      /gives a labelled report two days/,
    );
    // Review of #3109, round 2: `gh` resolves every `--label` before it creates
    // anything, and refuses the whole command on a name the repository lacks
    // ("could not add label"). So the missing-label branch must say to drop the
    // line; "say so in the body" alone describes a body nothing ever files.
    expect(prose, "the missing-label branch never says gh refuses the command").toContain(
      "`gh` refuses the command and files nothing. Drop the `--label` line and say so in the body",
    );
    const example = [...rule().matchAll(/^```markdown\n([\s\S]*?)^```$/gm)].map(m => m[1])[0]!;
    expect(example.includes(NAMES_NONE), "the example tells a consumer to decline a criterion (#1940)").toBe(false);
    const filed = example.replace(/<N>/g, "1").replace(/<[^>\n]+>/g, "`lib/generators/agents-md.ts` measured twice");
    expect(criterionAnswer({ title: "the symptom", body: filed }, ["SC-9012"])).toEqual({
      names: [],
      servesNone: false,
      answered: false,
    });
  });
});

describe("#3408: the Commands table says how to tick a criterion", () => {
  test("a generated AGENTS.md carries a sync-sc-status row with both its modes", () => {
    const md = generateAgentsMd(mockProjectScan({ name: "consumer" }));
    const row = md.split("\n").find(l => l.startsWith("| Tick a criterion |")) ?? "";
    expect(row).toContain("sync-sc-status --dry-run");
    expect(row).toContain("sync-sc-status --only SC-<N>");
  });
});

/**
 * #5152: the upstream filing repository is read from rungate's own
 * package.json (`bugs.url`, then `repository.url`), never written as a
 * literal in the generator. The generated text is unchanged for a consumer.
 */
describe("#5152: the upstream filing repository comes from rungate's package.json", () => {
  const own = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf-8"));
  const rule = () =>
    generateScopedRules(mockProjectScan({ name: "consumer" })).find(r => r.filename === "reporting-upstream.md")!.content;

  test("#5152: bugs.url names the repository, and repository.url is the fallback", () => {
    expect(upstreamRepository({ bugs: { url: "https://github.com/acme/widgets/issues" } })).toBe("acme/widgets");
    expect(upstreamRepository({ bugs: "https://github.com/acme/widgets/issues" })).toBe("acme/widgets");
    expect(upstreamRepository({ repository: { url: "git+https://github.com/acme/gadgets.git" } })).toBe("acme/gadgets");
    expect(upstreamRepository({ repository: "github:acme/gizmos" })).toBe("acme/gizmos");
    expect(
      upstreamRepository({
        bugs: { url: "https://github.com/acme/widgets/issues" },
        repository: { url: "git+https://github.com/acme/other.git" },
      }),
      "bugs.url wins over repository.url",
    ).toBe("acme/widgets");
  });

  test("#5152: a package.json with neither field fails loudly, not with a literal", () => {
    expect(() => upstreamRepository({ name: "rungate" })).toThrow(/bugs\.url|repository/);
    expect(() => upstreamRepository({ bugs: { url: "https://example.com/not-github" } })).toThrow(/bugs\.url|repository/);
    expect(
      () => upstreamRepository({ bugs: { url: "https://notgithub.com/acme/widgets/issues" } }),
      "a host that merely ends in github.com is not GitHub",
    ).toThrow(/bugs\.url|repository/);
    expect(upstreamRepository({ repository: "github:acme/gizmos.git" })).toBe("acme/gizmos");
    expect(upstreamRepository({ repository: { url: "git@github.com:acme/gadgets.git" } })).toBe("acme/gadgets");
  });

  test("#5152: the filing command and the rule's two mentions read the package's value", () => {
    const repo = upstreamRepository(own);
    expect(UPSTREAM_FILING_COMMAND).toContain(`--repo ${repo} \\\n`);
    const prose = rule();
    expect(prose).toContain(`File it on **${repo}**, not here`);
    expect(prose).toContain(`**${repo} is somebody else's repository`);
    expect(repo, "the shipped package.json no longer names its own issue tracker").toBe("hornjason/rungate");
  });

  test("#5152: no hornjason/rungate literal remains in agents-md.ts", () => {
    const source = readFileSync(join(import.meta.dir, "..", "lib", "generators", "agents-md.ts"), "utf-8");
    expect(source.match(/hornjason\/rungate/g) ?? []).toEqual([]);
  });
});

describe("SC-2861: the spec routing rule's harness scope", () => {
  const ruleFor = (name: string) => {
    const root = mkdtempSync(join(tmpdir(), "sc2861-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
    try {
      const scan = mockProjectScan({
        root,
        specs: [{ file: "AUTH-SPEC.md", governs: "Authentication flow", testable: "true" }],
      });
      return generateScopedRules(scan).find(r => r.filename === "specs-routing.md")!.content;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const pathsOf = (content: string) =>
    (content.match(/^paths:\n((?:  - ".*"\n)+)/m)?.[1] ?? "").split("\n").filter(Boolean).map(l => l.replace(/^  - "|"$/g, ""));

  test("SC-2861: in this repository the spec routing rule loads only on specs/** and keeps its table, while a consumer's copy keeps its five globs", () => {
    const harness = ruleFor("rungate");
    expect(pathsOf(harness)).toEqual(["specs/**"]);
    expect(harness).toContain("| Spec | Governs | Testable |");
    expect(harness).toContain("| AUTH-SPEC.md | Authentication flow | true |");
    expect(harness.match(/^paths:/gm)?.length).toBe(1);

    const consumer = ruleFor("some-consumer");
    expect(pathsOf(consumer)).toEqual(["specs/**", "lib/**", "gates/**", "hooks/**", "scripts/**"]);
    expect(consumer).toContain("| AUTH-SPEC.md | Authentication flow | true |");

    // The committed rule is what the harness scaffolds for itself.
    const committed = readFileSync(join(import.meta.dir, "..", ".claude", "rules", "specs-routing.md"), "utf-8");
    expect(pathsOf(committed)).toEqual(["specs/**"]);
    expect(committed).toContain("| Spec | Governs | Testable |");
  });
});
