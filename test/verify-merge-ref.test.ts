/**
 * #1850 — a merged pull request's ref silently accepts a later push.
 *
 * #1847 was armed for auto-merge against the head read at that moment. A
 * second commit was pushed while CI ran, auto-merge fired on the FIRST
 * commit, and the second push landed on a ref that had already merged.
 * `gh pr view` said `MERGED`, `commits` listed one SHA, and `git ls-remote`
 * showed the branch two commits ahead of what main received. Nothing
 * reported it; #1848 recovered the work by hand.
 *
 * Two halves, because they fail differently:
 *
 * - `mergeRefReading` is pure, so every reading is a CASE rather than a
 *   scenario, and the set can be asserted exhaustively.
 * - the script is spawned for real against a planted `gh` and a real local
 *   remote, because a correct decider wired to nothing is the failure this
 *   repository keeps finding in its own tooling.
 *
 * Every negative case runs twice — the real script and a mutant whose
 * `REFUSE_EXIT` is `0`. The second assertion is the point: the removal of
 * the non-zero exit, performed and observed, so a case that later passes
 * for an unrelated reason is no longer indistinguishable from one genuinely
 * caught (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  REFUSE_EXIT,
  WAIVED_REVIEW_LABEL,
  exitFor,
  landClearance,
  mergeRefReading,
  remoteRepoReading,
  prHostReading,
  timeoutReading,
  type Mode,
  type Reading,
} from "../scripts/verify-merge-ref";

const REPO = resolve(import.meta.dir, "..");
const SCRIPT = join(REPO, "scripts", "verify-merge-ref.ts");
const SOURCE = readFileSync(SCRIPT, "utf-8");

const OPEN_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LATER = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MERGE = "cccccccccccccccccccccccccccccccccccccccc";

/**
 * Round 2 of review on #1909, and correct: a `git ls-remote` that FAILED
 * and a `git ls-remote` that found no ref both produced `remoteHead:
 * undefined`, so on a MERGED pull request a network blip reported the
 * confident `MERGED_CLEAN` — "nothing to arm" — about a remote nobody read.
 * That is the #1847 shape reported as safe, in the one branch where this
 * script exists to say otherwise, and the file's own comment two functions
 * up says a reading that could not be taken is never a pass.
 *
 * Measured: against a real bare repository `git ls-remote <r> refs/heads/nope`
 * exits **0** with empty output; against an unreachable one it exits **128**.
 * The distinction was always there and the script discarded it.
 *
 * `remoteRead` is therefore required in spirit — absent means "nobody said
 * the remote was read", which fails closed. Every case below states it.
 */
describe("a remote that could not be read is never a pass (#1909 round 2)", () => {
  const READ_FAILED = { remoteRead: false, remoteHead: undefined };

  // The row that was wrong. It must not be MERGED_CLEAN.
  test("MERGED and the remote could not be read is UNMEASURED, not MERGED_CLEAN", () => {
    const v = mergeRefReading({ prState: "MERGED", prHead: OPEN_HEAD, mergeCommit: MERGE, ...READ_FAILED });
    expect(v.reading).toBe("UNMEASURED");
    expect(v.detail, "the refusal does not say the remote is what went unread").toMatch(/remote|ls-remote/i);
  });

  test("OPEN and the remote could not be read is UNMEASURED", () => {
    expect(mergeRefReading({ prState: "OPEN", prHead: OPEN_HEAD, ...READ_FAILED }).reading).toBe("UNMEASURED");
  });

  // The control that gives the row above something to be distinguished FROM.
  // A branch deleted after a merge is a fact, not a failure to read one, and
  // conflating them in the other direction would make every tidy-up noisy.
  test("MERGED with the ref genuinely absent is still MERGED_CLEAN", () => {
    expect(
      mergeRefReading({ prState: "MERGED", prHead: OPEN_HEAD, mergeCommit: MERGE, remoteRead: true, remoteHead: undefined }).reading,
    ).toBe("MERGED_CLEAN");
  });

  // Fail closed. An input that does not say whether the remote was read has
  // not said it was, and the safe default is the one that refuses.
  test("an input that never mentions remoteRead is UNMEASURED", () => {
    expect(
      mergeRefReading({ prState: "MERGED", prHead: OPEN_HEAD, mergeCommit: MERGE, remoteHead: LATER }).reading,
    ).toBe("UNMEASURED");
  });
});

describe("mergeRefReading: the one decider (#1850)", () => {
  test("OPEN and the remote holds exactly the reported head is CLEAR", () => {
    expect(
      mergeRefReading({ remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD, remoteHead: OPEN_HEAD, branch: "rg/x" }).reading,
    ).toBe("CLEAR");
  });

  test("OPEN and the remote has moved past it is STALE_HEAD, naming both", () => {
    const v = mergeRefReading({ remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD, remoteHead: LATER, branch: "rg/x" });
    expect(v.reading).toBe("STALE_HEAD");
    expect(v.detail, "the refusal does not name the head the API reported").toContain(OPEN_HEAD);
    expect(v.detail, "the refusal does not name what the remote actually holds").toContain(LATER);
  });

  // The #1847 case itself.
  test("MERGED with the branch carrying a later commit is PUSHED_AFTER_MERGE", () => {
    const v = mergeRefReading({
      remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: LATER, mergeCommit: MERGE, branch: "rg/x",
    });
    expect(v.reading).toBe("PUSHED_AFTER_MERGE");
    expect(v.detail).toContain(LATER);
    expect(v.detail, "the refusal does not say what DID merge").toContain(MERGE);
  });

  test("MERGED with the branch holding nothing beyond it is MERGED_CLEAN", () => {
    expect(
      mergeRefReading({ remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: OPEN_HEAD, mergeCommit: MERGE }).reading,
    ).toBe("MERGED_CLEAN");
  });

  test("MERGED with the branch deleted is MERGED_CLEAN", () => {
    expect(
      mergeRefReading({ remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: undefined, mergeCommit: MERGE }).reading,
    ).toBe("MERGED_CLEAN");
  });

  // A reading that could not be taken is never a pass. Three ways it fails.
  const UNREADABLE: [string, Parameters<typeof mergeRefReading>[0]][] = [
    ["the branch has no ref on the remote", { prState: "OPEN", prHead: OPEN_HEAD, remoteHead: undefined }],
    ["the API reported no state", { prHead: OPEN_HEAD, remoteHead: OPEN_HEAD }],
    ["the API reported no head", { prState: "OPEN", remoteHead: OPEN_HEAD }],
  ];
  for (const [why, input] of UNREADABLE) {
    test(`UNMEASURED when ${why}`, () => {
      expect(mergeRefReading(input).reading).toBe("UNMEASURED");
    });
  }

  test("a CLOSED pull request is not quietly treated as open", () => {
    expect(
      mergeRefReading({ remoteRead: true, prState: "CLOSED", prHead: OPEN_HEAD, remoteHead: LATER }).reading,
    ).not.toBe("CLEAR");
  });

  /**
   * The control for the whole describe. A decider that returns `CLEAR` for
   * everything satisfies the first case and nothing else would say so — that
   * is literally the state this file was written against. Exactly one of the
   * inputs above may be CLEAR, and only CLEAR may carry an empty detail.
   */
  test("exactly one input reads CLEAR, and only CLEAR has no detail", () => {
    const inputs: Parameters<typeof mergeRefReading>[0][] = [
      { remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD, remoteHead: OPEN_HEAD },
      { remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD, remoteHead: LATER },
      { remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: LATER, mergeCommit: MERGE },
      { remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: OPEN_HEAD, mergeCommit: MERGE },
      { remoteRead: true, prState: "CLOSED", prHead: OPEN_HEAD, remoteHead: LATER },
      { remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD },
      {},
    ];
    const verdicts = inputs.map(i => mergeRefReading(i));
    expect(
      verdicts.filter(v => v.reading === "CLEAR").length,
      `readings: ${verdicts.map(v => v.reading).join(", ")}`,
    ).toBe(1);
    for (const v of verdicts) {
      if (v.reading === "CLEAR") expect(v.detail).toBe("");
      else expect(v.detail.length, `${v.reading} refuses with no explanation`).toBeGreaterThan(0);
    }
  });
});

/**
 * Round 1 of review on #1909. `git ls-remote` reads whatever `origin`
 * resolves to in the process's working directory, and nothing tied that to
 * the repository the pull request came from. Run from a tree whose remote
 * points somewhere else and `remoteHead` is populated from the wrong source,
 * so the decider returns a confident `CLEAR` — or a confident
 * `PUSHED_AFTER_MERGE` — about a comparison it never made.
 *
 * Demonstrated before the fix: a fresh repository with
 * `origin = https://github.com/some/other-repo.git` answers
 * `git ls-remote --get-url origin` with that URL, and the script compared
 * against it without a word.
 *
 * Same shape `.claude/rules/parallel-sessions.md` already documents for
 * `report-provenance.ts --expect-branch`, added because a script
 * measuring the wrong tree produced a confident wrong verdict rather than
 * an UNMEASURED one.
 */
/**
 * Round 3 of review on #1909, and correct: `MERGED_CLEAN` and
 * `PUSHED_AFTER_MERGE` both exited 1, so the post-merge run — the one the
 * rule file calls the one that matters — could not tell "nothing was
 * dropped" from "#1847 just happened" without parsing stderr for a string.
 *
 * The table below is the whole of `exitFor`, and it is written as a table
 * because the thing worth proving is that the two modes DISAGREE. A flag
 * that answers every reading the same way is decorative, and the last case
 * here is the one that would catch that.
 */
describe("the two runs exit on different answers (#1909 round 3)", () => {
  const READINGS: Reading[] = ["CLEAR", "STALE_HEAD", "PUSHED_AFTER_MERGE", "MERGED_CLEAN", "WAIVED_REVIEW", "UNMEASURED"];

  const EXPECTED: Record<Mode, Reading[]> = {
    arming: ["CLEAR"],
    "after-merge": ["MERGED_CLEAN"],
    // #1571 / CRC-F6: a person merging a waived review by hand still pins the head.
    "by-hand": ["CLEAR", "WAIVED_REVIEW"],
  };

  for (const mode of Object.keys(EXPECTED) as Mode[]) {
    for (const reading of READINGS) {
      const zero = EXPECTED[mode].includes(reading);
      test(`${mode}: ${reading} exits ${zero ? 0 : REFUSE_EXIT}`, () => {
        expect(exitFor(reading, mode)).toBe(zero ? 0 : REFUSE_EXIT);
      });
    }
  }

  test("the modes disagree — otherwise the flag decides nothing", () => {
    const disagree = READINGS.filter((r) => exitFor(r, "arming") !== exitFor(r, "after-merge"));
    expect(
      disagree.sort(),
      "`--after-merge` answered every reading exactly as arming does, so the flag is a no-op and " +
        "every case above passes without the mode mattering",
    ).toEqual(["CLEAR", "MERGED_CLEAN"]);
  });

  test("#1847 refuses in BOTH modes — it is never a good answer", () => {
    expect(exitFor("PUSHED_AFTER_MERGE", "arming")).toBe(REFUSE_EXIT);
    expect(exitFor("PUSHED_AFTER_MERGE", "after-merge")).toBe(REFUSE_EXIT);
  });

  test("#1571: arming and by-hand disagree on exactly one reading — the waived review", () => {
    const disagree = READINGS.filter((r) => exitFor(r, "arming") !== exitFor(r, "by-hand"));
    expect(disagree, "`--by-hand` answers like arming, so it either arms a waived review or pins nothing").toEqual(["WAIVED_REVIEW"]);
  });
});

/**
 * #1571 / CRC-F6 (Jason's wording, 2026-11-16): a waived review cannot reach
 * main unread. The Actions token cannot disable auto-merge (live test,
 * 2026-11-16), so the refusal moves to arming time: a pull request labelled
 * `ai-review-override` is never handed a SHA to arm. A person merging it by
 * hand asks with `--by-hand` and gets the head to pin.
 */
describe("#1571 / CRC-F6: a waived review is refused at arming time", () => {
  const base = { prState: "OPEN", prHead: OPEN_HEAD, remoteRead: true, remoteHead: OPEN_HEAD, branch: "rg/x" } as const;

  test("OPEN, matching head, labelled: WAIVED_REVIEW, naming the label and the by-hand route", () => {
    const v = mergeRefReading({ ...base, labels: ["bug", WAIVED_REVIEW_LABEL] });
    expect(v.reading).toBe("WAIVED_REVIEW");
    expect(v.detail).toContain(WAIVED_REVIEW_LABEL);
    expect(v.detail).toContain("--by-hand");
  });

  test("labelled AND stale reads STALE_HEAD — --by-hand is never handed a head the branch moved past (review, #2286)", () => {
    const v = mergeRefReading({ ...base, remoteHead: LATER, labels: [WAIVED_REVIEW_LABEL] });
    expect(v.reading).toBe("STALE_HEAD");
    expect(exitFor(v.reading, "by-hand")).toBe(REFUSE_EXIT);
  });

  test("CONTROL: the same pull request without the label is CLEAR", () => {
    expect(mergeRefReading({ ...base, labels: ["bug"] }).reading).toBe("CLEAR");
  });

  test("MERGED and labelled is judged on what landed — a waiver says nothing about that", () => {
    expect(mergeRefReading({ ...base, prState: "MERGED", mergeCommit: MERGE, labels: [WAIVED_REVIEW_LABEL] }).reading).toBe("MERGED_CLEAN");
  });

  /**
   * #2393: the release guide's step 8 opens the PR with this label, so step 9's
   * pin must use the mode that answers it. Arming refuses WAIVED_REVIEW and
   * prints no SHA. Measured on #2385, the step stopped at its first line.
   */
  test("RELEASING.md step 9 pins with --by-hand, because step 8 puts the waived label on", () => {
    const guide = readFileSync(join(REPO, "docs", "guides", "RELEASING.md"), "utf-8");
    const from = guide.indexOf("# 8. ");
    const nine = guide.indexOf("# 9. ");
    const ten = guide.indexOf("# 10. ");
    expect([from, nine, ten].every(i => i >= 0) && from < nine && nine < ten, "steps 8, 9 and 10 not found in order").toBe(true);
    expect(guide.slice(from, nine), "step 8 no longer labels the PR").toContain(`--label ${WAIVED_REVIEW_LABEL}`);
    const step9 = guide.slice(nine, ten);
    expect(step9, "step 9 no longer names the command").toContain("bun scripts/release-step.ts 9 --version X.Y.Z --pr <release PR>");
    // #5065: the pin and the merge moved into the command, so they are read from its source
    const src = readFileSync(join(REPO, "scripts", "release-step.ts"), "utf-8");
    const body = src.slice(src.indexOf("export function step9("));
    const pin = body.indexOf('"scripts/verify-merge-ref.ts", "--pr", pr, "--by-hand"');
    const merge = body.indexOf('"pr", "merge"');
    expect(pin, "step9 has no pinning call").toBeGreaterThan(-1);
    expect(merge, "step9 has no merge").toBeGreaterThan(-1);
    expect(pin).toBeLessThan(merge);
    expect(body, "step9 arms auto-merge").not.toContain("--auto");
    // And that mode really does answer a waived, current head.
    expect(exitFor("WAIVED_REVIEW", "by-hand")).toBe(0);
    expect(exitFor("WAIVED_REVIEW", "arming")).toBe(REFUSE_EXIT);
  });

  test("the label literal agrees with the one the review workflow waives on", async () => {
    // This script stays import-free for its mutant, so the value is bound here.
    const { AI_REVIEW_OVERRIDE_LABEL } = await import("../lib/scaffold/ai-review-step");
    expect(WAIVED_REVIEW_LABEL).toBe(AI_REVIEW_OVERRIDE_LABEL);
  });
});

/**
 * #1912, review of #1909 round 8.
 *
 * The bound was `Number(process.env.RUNGATE_REMOTE_TIMEOUT_MS) || 30_000`,
 * which coerces rather than reads. `"0"` is falsy so it handed back 30,000 —
 * the operator asked to minimise the bound and silently got the maximum —
 * `"soon"` does the same through `NaN`, and `"-1"` is truthy so it reached
 * `Bun.spawnSync` unexamined. *Silent Default Substitution*, named and
 * forbidden in `.claude/rules/config-access.md`, in the file whose whole
 * argument is that an unread value is never a quiet pass.
 *
 * A table, because the defect is about WHICH inputs are distinguished and a
 * case per value is the only shape that can say so. Absent is the sole row
 * that may take the default; the old expression gave that same answer to
 * three others, and this is where they separate.
 */
describe("the timeout bound is read, not coerced (#1912)", () => {
  const CASES: [string, string | undefined, number | "REFUSED"][] = [
    ["absent — the only silent default", undefined, DEFAULT_TIMEOUT_MS],
    ["empty — set, and unusable", "", "REFUSED"],
    ["zero", "0", "REFUSED"],
    ["negative", "-1", "REFUSED"],
    ["non-numeric", "soon", "REFUSED"],
    ["fractional", "1.5", "REFUSED"],
    ["hex, which Number accepts", "0x10", "REFUSED"],
    ["exponential, which Number accepts", "1e3", "REFUSED"],
    ["a positive integer", "1500", 1500],
    ["the default, stated rather than assumed", "30000", 30_000],
    ["padded — a trailing newline off a shell", " 1500 ", 1500],
    // Review of #1913. The top end was open, so a fat-fingered extra digit
    // reached `Bun.spawnSync` unexamined. The boundary is MEASURED, not
    // assumed — the table is in `timeoutReading`'s docstring, and the short
    // version is that `2**31` is killed in ~2ms while `3e9` is honoured, so
    // no operator can tell a safe value from an unsafe one.
    ["int32 max — the largest measured to behave", "2147483647", 2147483647],
    ["one past it — killed in ~2ms, measured", "2147483648", "REFUSED"],
    ["a fat-fingered extra digit", "3000000000", "REFUSED"],
  ];

  for (const [why, raw, want] of CASES) {
    test(`${why}: ${JSON.stringify(raw)} → ${want}`, () => {
      const r = timeoutReading(raw);
      if (want === "REFUSED") {
        expect(r.ok, `\`${raw}\` was accepted as a bound`).toBe(false);
        if (!r.ok) {
          expect(r.detail, "the refusal does not quote what it read").toContain(String(raw));
          expect(r.detail, "the refusal does not name the variable").toContain("RUNGATE_REMOTE_TIMEOUT_MS");
        }
      } else {
        expect(r.ok, `\`${raw}\` was refused`).toBe(true);
        if (r.ok) expect(r.ms).toBe(want);
      }
    });
  }

  /**
   * The control this table needs, and the reason it is a separate case:
   * every row above would also pass against a reader that refuses
   * EVERYTHING except `undefined`. This names the rows that must differ.
   */
  test("the refusals are not simply everything-but-absent", () => {
    const accepted = CASES.filter(([, raw]) => timeoutReading(raw).ok).map(([why]) => why);
    expect(accepted.length, `only ${accepted.join(", ")} were accepted`).toBeGreaterThan(1);
  });

  /**
   * And the row the OLD expression got right, kept so a fix cannot be
   * "refuse more". `Number("1500") || 30_000` is 1500, and it must stay
   * 1500 — the hang case at the bottom of this file passes exactly that.
   */
  /**
   * The control for the bound, and the reason it is separate: every refusal
   * row above is satisfied by a cap drawn ANYWHERE, including one so low it
   * refuses the 30s default. This pins the two sides of the actual edge.
   */
  test("the cap is at the measured edge, not merely somewhere", () => {
    expect(timeoutReading(String(MAX_TIMEOUT_MS)).ok, "the largest measured-good value is refused").toBe(true);
    expect(timeoutReading(String(MAX_TIMEOUT_MS + 1)).ok, "one past the measured edge is accepted").toBe(false);
    expect(timeoutReading(String(DEFAULT_TIMEOUT_MS)).ok, "the default itself is refused by the cap").toBe(true);
  });

  test("a positive override still reaches the subprocess unchanged", () => {
    const r = timeoutReading("1500");
    expect(r.ok && r.ms).toBe(1500);
  });
});

/**
 * Covers SC-2766 (PARALLEL-AGENT-COORDINATION-SPEC.md): a remote whose host or
 * owner/name differs from the pull request's repository is UNMEASURED.
 */
describe("the remote is tied to the pull request's repository (#1909 review, #1911)", () => {
  const MINE = "hornjason/rungate";
  const GH = "github.com";

  // [remote url, the host the pull request's URL names]. The host varies
  // here as well as the path: #1911 was a table that held the host fixed
  // while the defect sat on it.
  const SAME: [string, string][] = [
    ["https://github.com/hornjason/rungate.git", GH],
    ["https://github.com/hornjason/rungate", GH],
    ["git@github.com:hornjason/rungate.git", GH],
    ["ssh://git@github.com/hornjason/rungate.git", GH],
    ["https://x-access-token:TOKEN@github.com/hornjason/rungate.git", GH],
    // A port is not identity: the host is compared, not host:port.
    ["ssh://git@github.com:22/hornjason/rungate.git", GH],
    // A host is case-insensitive.
    ["https://GitHub.com/hornjason/rungate.git", GH],
    // A GitHub Enterprise pull request and a remote on the same instance.
    ["git@ghe.example.com:hornjason/rungate.git", "ghe.example.com"],
    // The repository was renamed from pai-harness on 2026-10-28 and a
    // long-lived checkout may still carry the old URL. GitHub redirects it,
    // so refusing it would refuse a working remote; case is GitHub's own.
    ["https://github.com/HornJason/RunGate.git", GH],
    // A local mirror laid out as owner/name, against a pull request whose URL
    // has no host either. GitHub never returns such a URL, so in production a
    // path always meets a real host and is refused (DIFFERENT, below). This is
    // the premise the end-to-end fixture runs on: a real bare repository read
    // by a real `git ls-remote`, not a stub agreeing with the script.
    ["/tmp/x/hornjason/rungate.git", ""],
    ["file:///tmp/x/hornjason/rungate.git", ""],
    // Review of #1909 round 5, and correct. The docstring said the comparison
    // is case-insensitive; the suffix strip was `/\.git\/*$/` with no `i`, and
    // `.toLowerCase()` ran afterwards on the already-sliced segments. So an
    // uppercase suffix survived the strip, became part of the final segment,
    // and `hornjason/rungate.git` never equals `hornjason/rungate` — the right
    // remote refused as somebody else's. Reproduced before fixing.
    ["https://github.com/hornjason/RunGate.GIT", GH],
    ["git@github.com:HornJason/RunGate.Git", GH],
  ];
  for (const [url, host] of SAME) {
    test(`the same repository: ${url} (pull request on ${JSON.stringify(host)})`, () => {
      const r = remoteRepoReading(url, MINE, host);
      expect(r.ok, `refused a remote that IS the PR's repository: ${r.detail}`).toBe(true);
    });
  }

  // The path axis: right host, wrong owner/name.
  const DIFFERENT_PATH = [
    ["another repository", "https://github.com/some/other-repo.git"],
    ["another owner, same name", "https://github.com/someoneelse/rungate.git"],
    ["an empty url", ""],
  ];
  for (const [why, url] of DIFFERENT_PATH) {
    test(`UNMEASURED on ${why}`, () => {
      const r = remoteRepoReading(url, MINE, GH);
      expect(r.ok, `accepted ${url} as ${MINE}`).toBe(false);
      expect(r.detail, "the refusal does not name what the remote actually is").toContain(url || "(empty)");
      expect(r.detail, "the refusal does not name the repository it expected").toContain(MINE);
    });
  }

  // The host axis: right owner/name, wrong host. Each of these passed before
  // #1911 — the comparison read the last two path segments and nothing else.
  const DIFFERENT_HOST: [string, string, string, string][] = [
    ["a mirror laying out owner/name the same way", "https://mirror.example.com/hornjason/rungate.git", GH, "mirror.example.com"],
    ["a GHE instance, scp-style", "git@ghe.example.com:hornjason/rungate.git", GH, "ghe.example.com"],
    ["a local mirror, when the pull request is on a real host", "/tmp/x/hornjason/rungate.git", GH, "(no host — a local path)"],
    // A drive letter is a path, not an scp host — git special-cases it the
    // same way (review of #2200). Without that, this read as "on c".
    ["a Windows drive path", "C:/Users/x/hornjason/rungate.git", GH, "(no host — a local path)"],
    ["a real host, when the pull request has none", "https://github.com/hornjason/rungate.git", "", GH],
  ];
  for (const [why, url, want, got] of DIFFERENT_HOST) {
    test(`UNMEASURED on ${why}`, () => {
      const r = remoteRepoReading(url, MINE, want);
      expect(r.ok, `accepted ${url} as ${MINE} on ${JSON.stringify(want)}`).toBe(false);
      expect(r.detail, "the refusal does not name the host it got").toContain(got);
      expect(r.detail, "the refusal does not name the host it wanted").toContain(want || "(no host — a local path)");
    });
  }

  // An ordinary working path is wrong on both axes and must stay refused
  // whichever host the pull request names.
  for (const host of [GH, ""]) {
    test(`UNMEASURED on an ordinary working path (pull request on ${JSON.stringify(host)})`, () => {
      expect(remoteRepoReading("/Users/x/Projects/rg-wt-1850", MINE, host).ok).toBe(false);
    });
  }

  // The controls. If either expected side cannot be read, a comparison
  // against it is not a pass — this is the shape that turns "I could not
  // look" into "nothing is wrong".
  test("an unknown expected repository is UNMEASURED, not a free pass", () => {
    expect(remoteRepoReading("https://github.com/hornjason/rungate.git", "", GH).ok).toBe(false);
  });
  // Asserted on the wording only the unread-host branch prints. A null host
  // also fails the mismatch comparison below it, so `ok: false` alone would
  // stay green with that branch deleted — and the operator would read "the
  // pull request is on null", which names a host nobody read as if it were one.
  test("an unknown expected HOST is UNMEASURED, not a free pass", () => {
    for (const unread of [null, undefined]) {
      const r = remoteRepoReading("https://github.com/hornjason/rungate.git", MINE, unread);
      expect(r.ok, "a pull request whose URL was not read cleared the host comparison").toBe(false);
      expect(r.detail).toContain("gave no URL for this pull request");
      expect(r.detail).not.toContain("null");
    }
  });
  // Same overlap as the unread host: an unparseable host also fails the
  // mismatch comparison, so the wording is what tells the branches apart.
  test("a remote whose host cannot be parsed is UNMEASURED", () => {
    const r = remoteRepoReading("https://[not-a-host/hornjason/rungate.git", MINE, GH);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("has a host that does not parse");
  });
});

describe("prHostReading reads the host off the pull request's own URL (#1911)", () => {
  test("a github.com pull request", () => {
    expect(prHostReading("https://github.com/hornjason/rungate/pull/1911")).toBe("github.com");
  });
  test("a GHE pull request, with a port", () => {
    expect(prHostReading("https://GHE.example.com:8443/o/n/pull/1")).toBe("ghe.example.com");
  });
  test("a hostless (file:) URL is the empty host, not an unread one", () => {
    expect(prHostReading("file:///hornjason/rungate/pull/1")).toBe("");
  });
  test("an absent or unparseable URL is null — unread, which is not the same as hostless", () => {
    expect(prHostReading(undefined)).toBeNull();
    expect(prHostReading("")).toBeNull();
    expect(prHostReading("not a url")).toBeNull();
  });
});

// ── the script, spawned for real ────────────────────────────

let dir = "";
let mutant = "";
let CLOSED_READING = "";
let remote = "";
let elsewhere = "";

/**
 * A `gh` on PATH answering `pr view` from a literal JSON payload.
 *
 * The repository fields default to the fixture remotes' owner/name, because
 * every case here is about the HEAD comparison and would otherwise be
 * stopped one step earlier by the repository guard — which is a different
 * reading and would make each of them green for the wrong reason. The case
 * that IS about the guard overrides the remote, not the payload.
 *
 * `url` defaults to a HOSTLESS pull request URL (#1911). The fixture's forge
 * is this machine's filesystem: the remote is a local bare repository, whose
 * host is empty, and the host comparison holds on both axes only when the
 * pull request's URL has no host either. GitHub never returns one, so in
 * production a local path always meets a real host and is refused — the case
 * below that hands it `https://github.com/…` is that refusal, end to end.
 */
function plantGh(at: string, payload: Record<string, unknown>): string {
  const bin = join(at, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "gh");
  const full = {
    headRepositoryOwner: { login: "hornjason" },
    headRepository: { name: "rungate" },
    url: "file:///hornjason/rungate/pull/1",
    labels: [], // what `gh pr view --json labels` answers for none (#1571)
    author: { login: "rungate-bot" },
    reviews: [], // what `gh pr view --json reviews` answers for none (ADR-049)
    ...payload,
  };
  writeFileSync(file, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(full)}\nJSON\n`);
  chmodSync(file, 0o755);
  return bin;
}

/**
 * A guardrail reading that says what `rungate guardrail-rates --json` would
 * if the revert rate (and, with `incident`, the incident rate) ROSE. Only the
 * fields `readBreaker` reads are meaningful; the rest is the shape.
 */
function plantGuardrail(file: string, trends: { revert: string; incident: string }): string {
  const window = { since: "2026-11-01T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" };
  const verdict = trends.revert === "ROSE" || trends.incident === "ROSE" ? "TRIPPED"
    : trends.revert === "HELD" && trends.incident === "HELD" ? "HELD" : "UNMEASURED";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    verdict, unmeasuredReasons: [], commands: [], ref: "main", sha: OPEN_HEAD,
    previous: window, current: window,
    revert: { trend: trends.revert }, incident: { trend: trends.incident },
  }));
  return file;
}

function runScript(path: string, ghBin: string, args: string[], cwd = REPO) {
  // Hermetic by default: the live breaker moves with this repository's history,
  // and a case about the head must not turn red when a rate rises. A case about
  // the breaker passes its own `--guardrail-file`.
  const withReading = args.includes("--guardrail-file") ? args : [...args, "--guardrail-file", CLOSED_READING];
  const r = Bun.spawnSync(["bun", path, ...withReading], {
    cwd,
    env: { ...process.env, PATH: `${ghBin}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout).trim(),
    err: new TextDecoder().decode(r.stderr).trim(),
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rg-mergeref-"));

  // A real bare repository to be the remote, so `git ls-remote` is the real
  // command reading a real ref rather than a stub agreeing with the script.
  // Laid out as owner/name, because the script now refuses a remote that is
  // not the pull request's repository and the comparison is the last two
  // path segments. `elsewhere` is the same repository under a path that
  // says it is somebody else's.
  remote = join(dir, "hornjason", "rungate.git");
  elsewhere = join(dir, "someoneelse", "other-repo.git");
  const work = join(dir, "work");
  mkdirSync(join(dir, "hornjason"), { recursive: true });
  mkdirSync(join(dir, "someoneelse"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const git = (cwd: string, ...a: string[]) =>
    Bun.spawnSync(["git", "-C", cwd, ...a], { stdout: "pipe", stderr: "pipe" });
  Bun.spawnSync(["git", "init", "--bare", "-q", remote], { stdout: "pipe", stderr: "pipe" });
  Bun.spawnSync(["git", "init", "--bare", "-q", elsewhere], { stdout: "pipe", stderr: "pipe" });
  Bun.spawnSync(["git", "init", "-q", "-b", "main", work], { stdout: "pipe", stderr: "pipe" });
  // Spelled out rather than routed through `git()` above. #84's scanner reads
  // the argv literally and cannot see that the helper inserts `-C`, so a
  // helper call here is indistinguishable from a write to the real checkout's
  // identity — which is the thing that check exists to refuse.
  Bun.spawnSync(["git", "-C", work, "config", "user.email", "t@example.com"], { stdout: "pipe", stderr: "pipe" });
  Bun.spawnSync(["git", "-C", work, "config", "user.name", "t"], { stdout: "pipe", stderr: "pipe" });
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "one");
  git(work, "checkout", "-qb", "rg/planted");
  writeFileSync(join(work, "a.txt"), "two\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "two");
  git(work, "push", "-q", remote, "rg/planted");
  git(work, "push", "-q", elsewhere, "rg/planted");

  // The mutant. Guarded, because a mutant that fails to build or fails to
  // load reports zero failures and reads exactly like a case that passed.
  const decl = "export const REFUSE_EXIT = 1;";
  const hits = SOURCE.split(decl).length - 1;
  if (hits !== 1) throw new Error(`could not build the mutant: the exit constant appears ${hits} times, not once`);
  const literal = [...SOURCE.matchAll(/process\.exit\(\s*[1-9]/g)];
  if (literal.length > 0) {
    throw new Error(`could not build the mutant: ${literal.length} refusal(s) exit with a literal code`);
  }
  const relative = [...SOURCE.matchAll(/from\s+["']\.{1,2}\//g)];
  if (relative.length > 0) {
    throw new Error(
      `could not build the mutant: ${relative.length} relative import(s) — it would die on module ` +
        `resolution from a temp directory, which reads as a refusal on the merits`,
    );
  }
  mutant = join(dir, "mutant", "verify-merge-ref.ts");
  mkdirSync(dirname(mutant), { recursive: true });
  // The script spawns lib/approval-floor.ts beside it (it stays import-free).
  // The mutant lives one level down, so give it the same neighbour: without
  // it the mutant would fail to find the breaker and read as a refusal.
  symlinkSync(join(REPO, "lib"), join(dir, "lib"));
  symlinkSync(join(REPO, "scripts"), join(dir, "scripts"));
  CLOSED_READING = plantGuardrail(join(dir, "readings", "closed.json"), { revert: "HELD", incident: "HELD" });
  writeFileSync(mutant, SOURCE.replace(decl, "export const REFUSE_EXIT = 0;"));
});

afterAll(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

describe("the script refuses, and the refusal is what each case observed", () => {
  /** Both halves of a negative case: the real script and the mutant. */
  function bothHalves(ghBin: string, args: string[]) {
    const real = runScript(SCRIPT, ghBin, args);
    const mut = runScript(mutant, ghBin, args);
    expect(real.code, `the real script did not refuse:\n${real.err}`).toBe(REFUSE_EXIT);
    expect(
      mut.code,
      "the mutant refused too, so the case did not observe the exit constant — it passed for some other reason",
    ).toBe(0);
    return real;
  }

  function plantedHead(): string {
    const r = Bun.spawnSync(["git", "ls-remote", remote, "refs/heads/rg/planted"], { stdout: "pipe", stderr: "pipe" });
    return new TextDecoder().decode(r.stdout).trim().split(/\s+/)[0];
  }

  // The control, first. Every case below reads as a refusal when the script
  // cannot run at all, and this is the row that says the wiring works: real
  // remote, matching head, SHA on stdout, exit zero.
  test("CLEAR: the head matches the remote, and the SHA is printed", () => {
    const head = plantedHead();
    expect(head, "the fixture remote has no rg/planted ref").toMatch(/^[0-9a-f]{40}$/);
    const gh = plantGh(join(dir, "clear"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: head, mergeCommit: null,
    });
    const r = runScript(SCRIPT, gh, ["--pr", "1", "--remote", remote]);
    expect(r.code, `a matching head did not clear:\n${r.err}`).toBe(0);
    expect(r.out, "the cleared SHA is not on stdout, so the && idiom has nothing to pin").toBe(head);
  });

  test("STALE_HEAD: the API's head lags the remote", () => {
    const gh = plantGh(join(dir, "stale"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: OPEN_HEAD, mergeCommit: null,
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("STALE_HEAD");
    expect(r.err, "the refusal does not name the head the API reported").toContain(OPEN_HEAD);
    expect(r.err, "the refusal does not name what the remote holds").toContain(plantedHead());
  });

  // #1571 / CRC-F6, end to end: `gh pr view --json labels` answers objects.
  test("WAIVED_REVIEW: a labelled pull request is never handed a SHA to arm", () => {
    const gh = plantGh(join(dir, "waived"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: plantedHead(), mergeCommit: null,
      labels: [{ name: "enhancement" }, { name: WAIVED_REVIEW_LABEL }],
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("WAIVED_REVIEW");
    expect(r.out, "a refused arm printed a SHA anyway").toBe("");
  });

  // ADR-049, the criterion this serves: the breaker is read where a merge is pinned.
  describe("ADR-049: an OPEN breaker needs a person's approval of the pinned head", () => {
    const open = () => plantGuardrail(join(dir, "readings", "open.json"), { revert: "ROSE", incident: "HELD" });
    const both = () => plantGuardrail(join(dir, "readings", "both.json"), { revert: "ROSE", incident: "ROSE" });
    const unmeasured = () => plantGuardrail(join(dir, "readings", "unmeasured.json"), { revert: "HELD", incident: "UNMEASURED" });
    const approval = (login: string, oid: string, state = "APPROVED", authorAssociation = "OWNER") => ({
      author: { login }, authorAssociation, state, commit: { oid },
    });
    const planted = (name: string, reviews: unknown[], author = "rungate-bot") =>
      plantGh(join(dir, name), {
        state: "OPEN", headRefName: "rg/planted", headRefOid: plantedHead(), mergeCommit: null, author: { login: author }, reviews,
      });
    const args = (reading: string, ...more: string[]) => ["--pr", "1", "--remote", remote, "--guardrail-file", reading, ...more];

    test("refuses with no review at all, names the rate that rose, and prints no SHA", () => {
      const r = bothHalves(planted("f5-none", []), args(open()));
      expect(r.err).toContain("circuit breaker is OPEN");
      expect(r.err, "the refusal does not name the rate that rose").toContain("revert rate rose");
      expect(r.err, "the refusal does not name the way out").toContain("--accept-unreviewed");
      expect(r.out, "a refused pin printed a SHA anyway").toBe("");
    });

    test("an approval by a person, on the pinned head, clears it", () => {
      const r = runScript(SCRIPT, planted("f5-ok", [approval("jason", plantedHead())]), args(open()));
      expect(r.code, r.err).toBe(0);
      expect(r.out).toBe(plantedHead());
    });

    test("the floor is capped at one person when both rates rose, and says so", () => {
      const refused = bothHalves(planted("f5-both-none", []), args(both()));
      expect(refused.err, "the cap is not mentioned").toContain("one person is the most this project can ask");
      const ok = runScript(SCRIPT, planted("f5-both-one", [approval("jason", plantedHead())]), args(both()));
      expect(ok.code, `a floor of two was enforced with one human approver:\n${ok.err}`).toBe(0);
    });

    test("a --guardrail-file given relative to the gate's cwd is read from there, though the breaker child runs elsewhere", () => {
      const file = open();
      const r = runScript(SCRIPT, planted("f5-relative", []), args("open.json"), dirname(file));
      expect(r.err).toContain("circuit breaker is OPEN");
      expect(r.out).toBe("");
    });

    test("an approval of an older head does not count", () => {
      expect(bothHalves(planted("f5-stale", [approval("jason", OPEN_HEAD)]), args(open())).err).toContain("BREAKER_OPEN");
    });

    test("a later request for changes replaces the approval", () => {
      const r = bothHalves(
        planted("f5-changes", [approval("jason", plantedHead()), approval("jason", plantedHead(), "CHANGES_REQUESTED")]),
        args(open()),
      );
      expect(r.err).toContain("BREAKER_OPEN");
    });

    test("the author, rungate-bot and a [bot] login are not the person", () => {
      const h = plantedHead();
      const refused = (r: { err: string }) => expect(r.err).toContain("BREAKER_OPEN");
      refused(bothHalves(planted("f5-self", [approval("jason", h)], "jason"), args(open())));
      refused(bothHalves(planted("f5-bot", [approval("rungate-bot", h)], "jason"), args(open())));
      refused(bothHalves(planted("f5-gha", [approval("github-actions[bot]", h)]), args(open())));
      // gh writes a bot's login with no [bot]; only its association (NONE) says it is not a person.
      refused(bothHalves(planted("f5-gha-bare", [approval("github-actions", h, "APPROVED", "NONE")]), args(open())));
    });

    test("a CLOSED or UNMEASURED breaker adds nothing", () => {
      const gh = planted("f5-closed", []);
      expect(runScript(SCRIPT, gh, args(CLOSED_READING)).code).toBe(0);
      expect(runScript(SCRIPT, gh, args(unmeasured())).code).toBe(0);
    });

    test("--accept-unreviewed with a reason waives it, and the reason is printed; without one it refuses", () => {
      const gh = planted("f5-waive", []);
      const ok = runScript(SCRIPT, gh, args(open(), "--accept-unreviewed", "--reason", "solo hotfix, Jason is away"));
      expect(ok.code, ok.err).toBe(0);
      expect(ok.out, "the waiver changed what stdout carries").toBe(plantedHead());
      expect(ok.err, "the waiver's reason is not recorded in the output").toContain("solo hotfix, Jason is away");
      const bare = runScript(SCRIPT, gh, args(open(), "--accept-unreviewed"));
      expect(bare.code, "a waiver with no reason was accepted").toBe(REFUSE_EXIT);
      expect(bare.err).toContain("--reason");
    });

    test("a reading that cannot be taken refuses, never passes", () => {
      const r = bothHalves(planted("f5-unread", []), args(join(dir, "readings", "does-not-exist.json")));
      expect(r.err).toContain("UNMEASURED");
      expect(r.err).toContain("the breaker was not read");
    });

    test("a reply with no reviews list is a reply nobody read", () => {
      const gh = plantGh(join(dir, "f5-noreviews"), {
        state: "OPEN", headRefName: "rg/planted", headRefOid: plantedHead(), mergeCommit: null, reviews: null,
      });
      const r = bothHalves(gh, args(CLOSED_READING));
      expect(r.err).toContain("no reviews list");
    });

    test("--after-merge does not ask: the merge is done", () => {
      // An OPEN breaker must not turn the post-merge check into a second refusal.
      const gh = plantGh(join(dir, "f5-after"), {
        state: "MERGED", headRefName: "rg/planted", headRefOid: plantedHead(), mergeCommit: { oid: MERGE }, reviews: [],
      });
      const r = runScript(SCRIPT, gh, ["--pr", "1", "--remote", remote, "--after-merge", "--guardrail-file", open()]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toBe(MERGE);
    });
  });

  test("--by-hand: the same pull request pins its head for a person to merge", () => {
    const head = plantedHead();
    const gh = plantGh(join(dir, "waived-by-hand"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: head, mergeCommit: null,
      labels: [{ name: WAIVED_REVIEW_LABEL }],
    });
    const r = runScript(SCRIPT, gh, ["--pr", "1", "--remote", remote, "--by-hand"]);
    expect(r.code, `a hand merge of a waived review could not pin its head:\n${r.err}`).toBe(0);
    expect(r.out).toBe(head);
  });

  test("--by-hand on a waived pull request whose branch moved refuses STALE_HEAD (review, #2286)", () => {
    const gh = plantGh(join(dir, "waived-stale"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: OPEN_HEAD, mergeCommit: null,
      labels: [{ name: WAIVED_REVIEW_LABEL }],
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote, "--by-hand"]);
    expect(r.err).toContain("STALE_HEAD");
    expect(r.out, "a stale head was printed to pin").toBe("");
  });

  test("labels that were not read are UNMEASURED, not 'no waiver'", () => {
    const gh = plantGh(join(dir, "no-labels"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: plantedHead(), mergeCommit: null, labels: undefined,
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err).toContain("labels");
  });

  // #1847, end to end.
  test("PUSHED_AFTER_MERGE: merged, and the branch has moved since", () => {
    const gh = plantGh(join(dir, "after"), {
      state: "MERGED", headRefName: "rg/planted", headRefOid: OPEN_HEAD, mergeCommit: { oid: MERGE },
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("PUSHED_AFTER_MERGE");
    expect(r.err).toContain(plantedHead());
    expect(r.err, "the refusal does not say what DID merge").toContain(MERGE);
  });

  test("MERGED_CLEAN refuses too — there is nothing to arm", () => {
    const head = plantedHead();
    const gh = plantGh(join(dir, "clean"), {
      state: "MERGED", headRefName: "rg/planted", headRefOid: head, mergeCommit: { oid: MERGE },
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("MERGED_CLEAN");
    expect(r.out, "a merged pull request handed a SHA to the arming command").toBe("");
  });

  // The post-merge run, end to end. `--after-merge` is only worth adding if
  // the two modes behave differently against the SAME planted state, so the
  // first two cases plant one fixture each and run it in both modes.
  test("--after-merge: MERGED_CLEAN exits 0 and prints the merge commit", () => {
    const head = plantedHead();
    const gh = plantGh(join(dir, "aftermerge-clean"), {
      state: "MERGED", headRefName: "rg/planted", headRefOid: head, mergeCommit: { oid: MERGE },
    });
    const r = runScript(SCRIPT, gh, ["--pr", "1", "--remote", remote, "--after-merge"]);
    expect(r.code, `the post-merge run refused a clean merge:\n${r.err}`).toBe(0);
    expect(r.out, "exit zero with nothing on stdout — the shape this file refuses").toBe(MERGE);
    // Same fixture, no flag: still a refusal. Without this the case above
    // would pass just as well against a script that always exits 0.
    const armed = runScript(SCRIPT, gh, ["--pr", "1", "--remote", remote]);
    expect(armed.code, "arming cleared a merged pull request").toBe(REFUSE_EXIT);
  });

  test("--after-merge: PUSHED_AFTER_MERGE still refuses — that is #1847", () => {
    const gh = plantGh(join(dir, "aftermerge-pushed"), {
      state: "MERGED", headRefName: "rg/planted", headRefOid: OPEN_HEAD, mergeCommit: { oid: MERGE },
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote, "--after-merge"]);
    expect(r.err).toContain("PUSHED_AFTER_MERGE");
    expect(r.out, "a dropped-work reading printed a SHA, which reads as success").toBe("");
  });

  test("--after-merge: an OPEN pull request refuses — nothing merged", () => {
    const head = plantedHead();
    const gh = plantGh(join(dir, "aftermerge-open"), {
      state: "OPEN", headRefName: "rg/planted", headRefOid: head, mergeCommit: null,
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote, "--after-merge"]);
    // Not `toContain("CLEAR")`: measured against a decider mutated to ignore
    // the mode, that assertion stayed green on a DIFFERENT refusal whose
    // message happens to quote the reading back. Assert the sentence only
    // this situation can produce.
    expect(r.err, "the refusal does not say the pull request has not merged").toContain("has not merged");
  });

  test("--after-merge: MERGED_CLEAN with no recorded merge commit refuses", () => {
    const head = plantedHead();
    const gh = plantGh(join(dir, "aftermerge-nocommit"), {
      state: "MERGED", headRefName: "rg/planted", headRefOid: head, mergeCommit: null,
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote, "--after-merge"]);
    expect(r.err).toContain("UNMEASURED");
    expect(r.out, "exit zero with an empty stdout is how a caller reads a reading nobody took").toBe("");
  });

  /**
   * Review of #1909 round 7, and correct: `run()` passed no `timeout`, so a
   * stalled host-key prompt or a `gh` waiting on an auth flow produced no
   * reading at all — not even `UNMEASURED` — and wedged the merge pipeline
   * this script gates with no diagnostic.
   *
   * The fixture is a `gh` that sleeps far longer than the suite would
   * tolerate, with the timeout lowered by env var. Without the `timeout`
   * option this case does not fail, it HANGS, so the elapsed-time assertion
   * is the one that distinguishes "killed and reported" from "answered
   * quickly for some other reason".
   */
  test("UNMEASURED: a subprocess that never answers is killed and reported", () => {
    const bin = join(dir, "hangs", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nsleep 120\n");
    chmodSync(join(bin, "gh"), 0o755);

    const began = Date.now();
    const real = Bun.spawnSync(["bun", SCRIPT, "--pr", "1", "--remote", remote], {
      cwd: REPO,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNGATE_REMOTE_TIMEOUT_MS: "1500" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const elapsed = Date.now() - began;
    const err = new TextDecoder().decode(real.stderr);

    expect(real.exitCode, `a hung subprocess did not refuse:\n${err}`).toBe(REFUSE_EXIT);
    // 20s sits between a real run (~2s here, slower in CI) and the 120s
    // sleep. Measured against the source with the `timeout` option removed,
    // this read 120,211ms — the hang, not a slow machine.
    expect(elapsed, "the script waited out the hang rather than killing it").toBeLessThan(20_000);
    expect(err, "the refusal does not say the subprocess was killed").toContain("was killed after");
    expect(err, "the refusal does not name the env var that raises the bound").toContain(
      "RUNGATE_REMOTE_TIMEOUT_MS",
    );

    // The mutant half, run only now that the real script is known to return:
    // with REFUSE_EXIT at 0 this must exit 0, or the case observed something
    // other than the refusal.
    const mut = Bun.spawnSync(["bun", mutant, "--pr", "1", "--remote", remote], {
      cwd: REPO,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNGATE_REMOTE_TIMEOUT_MS: "1500" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(mut.exitCode, "the mutant refused too — the case did not observe the exit constant").toBe(0);
    // Explicit, and well above both spawns: bun's default per-test bound is
    // 5s and the real run lands near it on a loaded CI box, so the default
    // would make this case report a hang that is only a slow machine.
  }, 90_000);

  // #1912 end to end: the refusal has to reach an exit code, not merely a
  // return value. `gh` here sleeps, so under the OLD expression this case
  // does not fail — the run silently takes the 30s default and the elapsed
  // assertion is what catches it.
  test("UNMEASURED: an unusable RUNGATE_REMOTE_TIMEOUT_MS refuses before any subprocess", () => {
    const bin = join(dir, "badbound", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nsleep 120\n");
    chmodSync(join(bin, "gh"), 0o755);

    const began = Date.now();
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNGATE_REMOTE_TIMEOUT_MS: "0" };
    const real = Bun.spawnSync(["bun", SCRIPT, "--pr", "1", "--remote", remote], {
      cwd: REPO, env, stdout: "pipe", stderr: "pipe",
    });
    const elapsed = Date.now() - began;
    const err = new TextDecoder().decode(real.stderr);

    expect(real.exitCode, `an unusable bound did not refuse:\n${err}`).toBe(REFUSE_EXIT);
    expect(err, "the refusal does not quote the value it read").toContain("`0`");
    expect(err, "the refusal does not name the variable").toContain("RUNGATE_REMOTE_TIMEOUT_MS");
    // Under `Number("0") || 30_000` the script runs with a 30s bound and
    // spends it on the sleeping `gh`. This is the assertion that separates
    // "refused the bound" from "defaulted and then timed out".
    expect(elapsed, "the script ran anyway and spent the default bound").toBeLessThan(10_000);

    const mut = Bun.spawnSync(["bun", mutant, "--pr", "1", "--remote", remote], {
      cwd: REPO, env, stdout: "pipe", stderr: "pipe",
    });
    expect(mut.exitCode, "the mutant refused too — the case did not observe the exit constant").toBe(0);
  }, 90_000);

  test("UNMEASURED: the branch has no ref on the remote", () => {
    const gh = plantGh(join(dir, "noref"), {
      state: "OPEN", headRefName: "rg/never-pushed", headRefOid: OPEN_HEAD, mergeCommit: null,
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("UNMEASURED");
  });

  test("UNMEASURED: gh returned something that is not JSON", () => {
    const bin = join(dir, "junk", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'not json'\n");
    chmodSync(join(bin, "gh"), 0o755);
    const r = bothHalves(bin, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("UNMEASURED");
  });

  // The wiring half of the review finding. A correct predicate the script
  // never consults is the defect this repository keeps finding in its own
  // tooling, and nothing above would notice: every other case here uses a
  // `--remote` that happens to be the right one.
  test("UNMEASURED: the remote is not the pull request's repository", () => {
    const head = plantedHead();
    const gh = plantGh(join(dir, "wrongremote"), {
      state: "OPEN",
      headRefName: "rg/planted",
      headRefOid: head,
      mergeCommit: null,
      headRepositoryOwner: { login: "hornjason" },
      headRepository: { name: "rungate" },
    });
    // `elsewhere` holds the SAME branch at the SAME commit, so every other
    // reading in this file would clear against it. Only the repository the
    // path names is different, which is the one variable under test.
    const r = bothHalves(gh, ["--pr", "1", "--remote", elsewhere]);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err, "the refusal does not name the repository the API reported").toContain("hornjason/rungate");
  });

  // The host axis, wired (#1911). `remote` is the right repository by path —
  // every other case here clears against it — and the pull request says it
  // lives on github.com. A local path is not github.com, whatever it holds.
  test("UNMEASURED: the remote's host is not the pull request's host", () => {
    const gh = plantGh(join(dir, "wronghost"), {
      state: "OPEN",
      headRefName: "rg/planted",
      headRefOid: plantedHead(),
      mergeCommit: null,
      url: "https://github.com/hornjason/rungate/pull/1",
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err, "the refusal does not name the host the pull request is on").toContain("github.com");
  });

  // And the unread side of the same comparison: a payload with no `url` is a
  // pull request whose host nobody read, which must not clear as matching.
  test("UNMEASURED: the API gave no URL for the pull request, so no host was read", () => {
    const gh = plantGh(join(dir, "nourl"), {
      state: "OPEN",
      headRefName: "rg/planted",
      headRefOid: plantedHead(),
      mergeCommit: null,
      url: null,
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", remote]);
    expect(r.err).toContain("UNMEASURED");
    expect(r.err, "refused, but not by the unread-host branch").toContain("gave no URL for this pull request");
  });

  // The wiring half of round 2's finding. `remoteRead: ls.ok` is one word
  // in `main()` and nothing above would notice it going away: every other
  // case here hands the script a remote it can reach. This one names a path
  // whose last two segments ARE the repository — so the guard above clears
  // it — and which does not exist, so the branch read exits 128.
  test("UNMEASURED: the remote resolves but cannot be read", () => {
    const gone = join(dir, "gone", "hornjason", "rungate.git");
    const gh = plantGh(join(dir, "unreachable"), {
      state: "MERGED", headRefName: "rg/planted", headRefOid: OPEN_HEAD, mergeCommit: { oid: MERGE },
    });
    const r = bothHalves(gh, ["--pr", "1", "--remote", gone]);
    expect(r.err, "an unreadable remote on a MERGED pull request still read as MERGED_CLEAN").toContain("UNMEASURED");
    expect(r.err).not.toContain("MERGED_CLEAN");
  });

  test("no --pr is a refusal, not a default", () => {
    const gh = plantGh(join(dir, "noargs"), { state: "OPEN" });
    bothHalves(gh, ["--remote", remote]);
  });
});

describe("the properties the mutant depends on are asserted, not assumed", () => {
  test("REFUSE_EXIT is declared exactly once", () => {
    expect(SOURCE.split("export const REFUSE_EXIT = 1;").length - 1).toBe(1);
  });

  test("no refusal bypasses the constant with a literal exit code", () => {
    expect([...SOURCE.matchAll(/process\.exit\(\s*[1-9]/g)].map(m => m[0])).toEqual([]);
  });

  test("the script has no relative imports", () => {
    expect([...SOURCE.matchAll(/from\s+["']\.{1,2}\/[^"']*/g)].map(m => m[0])).toEqual([]);
  });

  // Every reading the type declares is reachable from some input. A member
  // nothing can produce is a branch nothing tests, and the union is the only
  // place it would be visible.
  test("every declared reading is produced by some input", () => {
    const declared = [...SOURCE.matchAll(/^\s*\|?\s*"(CLEAR|STALE_HEAD|PUSHED_AFTER_MERGE|MERGED_CLEAN|UNMEASURED)"/gm)]
      .map(m => m[1]);
    const produced = new Set<Reading>([
      mergeRefReading({ remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD, remoteHead: OPEN_HEAD }).reading,
      mergeRefReading({ remoteRead: true, prState: "OPEN", prHead: OPEN_HEAD, remoteHead: LATER }).reading,
      mergeRefReading({ remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: LATER, mergeCommit: MERGE }).reading,
      mergeRefReading({ remoteRead: true, prState: "MERGED", prHead: OPEN_HEAD, remoteHead: OPEN_HEAD, mergeCommit: MERGE }).reading,
      mergeRefReading({}).reading,
    ]);
    expect(declared.length, "the reading union was not found in the source").toBeGreaterThan(0);
    expect([...new Set(declared)].filter(d => !produced.has(d as Reading))).toEqual([]);
  });
});

/**
 * Covers SC-2792 (SPEC-TO-BOARD-PIPELINE-SPEC.md, ADR-023): `work-status`
 * (#2482) and `verify-merge-ref` run as rungate CLI commands that ship in
 * `files[]`, and read the repository from `--repo`, then
 * `GITHUB_REPOSITORY`, then the origin remote, never from a constant.
 *
 * The origin remote is `gh`'s own inference from the working directory, so
 * the third reading is `gh pr view` asked with no `--repo` at all.
 */
describe("SC-2792: verify-merge-ref reads the repository it is in, and runs as rungate verify-merge-ref", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  /** A `gh` that records the arguments it was given and answers nothing. */
  const recordingGh = () => {
    const at = mkdtempSync(join(tmpdir(), "vmr-repo-"));
    made.push(at);
    const bin = join(at, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(at, "args");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    return { bin, args: () => readFileSync(log, "utf-8").trim().split("\n") };
  };
  const run = (entry: string[], args: string[], env: Record<string, string | undefined>) => {
    const gh = recordingGh();
    const e: Record<string, string | undefined> = { ...process.env, PATH: `${gh.bin}:${process.env.PATH}` };
    delete e.GITHUB_REPOSITORY;
    Object.assign(e, env);
    const r = Bun.spawnSync(["bun", ...entry, ...args], { cwd: REPO, env: e as Record<string, string>, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, args: gh.args() };
  };
  const repoAsked = (args: string[]) => {
    const i = args.indexOf("--repo");
    return i === -1 ? null : args[i + 1];
  };

  test("SC-2792: --repo wins, then GITHUB_REPOSITORY, then gh's own reading of the origin remote", () => {
    expect(repoAsked(run([SCRIPT], ["--pr", "7", "--repo", "flag/repo"], { GITHUB_REPOSITORY: "env/repo" }).args)).toBe("flag/repo");
    expect(repoAsked(run([SCRIPT], ["--pr", "7"], { GITHUB_REPOSITORY: "env/repo" }).args)).toBe("env/repo");
    // An empty GITHUB_REPOSITORY names nothing and falls through, as in rungate board.
    expect(repoAsked(run([SCRIPT], ["--pr", "7"], { GITHUB_REPOSITORY: "" }).args)).toBeNull();
    expect(repoAsked(run([SCRIPT], ["--pr", "7"], {}).args)).toBeNull();
  });

  test("SC-2792: rungate verify-merge-ref dispatches the script, and a read that answered nothing still refuses", () => {
    const r = run([join(REPO, "bin", "rungate.ts"), "verify-merge-ref"], ["--pr", "7"], { GITHUB_REPOSITORY: "env/repo" });
    expect(r.args.slice(0, 3)).toEqual(["pr", "view", "7"]);
    expect(repoAsked(r.args)).toBe("env/repo");
    expect(r.code).toBe(REFUSE_EXIT);
  });

  test("SC-2792: both commands ship, and the script names no repository", () => {
    const files = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf-8")) as { files: string[] }).files;
    expect(files).toContain("scripts/verify-merge-ref.ts");
    expect(files).toContain("scripts/work-status.ts");
    expect(SOURCE).not.toMatch(/["'`]hornjason\//);
  });
});

// #4278, on the circuit breaker (its criterion stays unticked): at a pin the checkout's HEAD is the pull request's own branch,
// so the breaker's revert window is read on the pull request's BASE, fetched from
// the remote. The fixtures are real repositories, and nothing passes
// `--guardrail-file`, so the live `guardrail-rates` runs.
describe("#4278: the breaker is read on the pull request's base, not the checkout's HEAD", () => {
  let root = "";
  let checkout = "";
  let head = "";
  const GENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const g = (cwd: string, args: string[], daysAgo?: number) => {
    const date = daysAgo === undefined ? undefined : new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const r = Bun.spawnSync(
      ["git", "-c", "user.email=f@example.invalid", "-c", "user.name=F", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
      { env: date ? { ...GENV, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : GENV, stdout: "pipe", stderr: "pipe" },
    );
    if (r.exitCode !== 0) throw new Error(`fixture git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
    return new TextDecoder().decode(r.stdout).trim();
  };
  let n = 0;
  const commit = (message: string, daysAgo: number) => {
    writeFileSync(join(checkout, `f${n++}.txt`), `${n}\n`);
    g(checkout, ["add", "-A"]);
    g(checkout, ["commit", "-q", "-m", message], daysAgo);
  };

  // #5450: this fixture is ~40 git subprocesses. Under the 5 s hook budget (bunfig.toml `timeout`) it took 10_916 ms on a
  // loaded release runner and spent a release candidate. MEASURED: about 1.8 s idle (five local runs, 1.71-1.81 s), so the
  // old margin was under 3x idle and the failing run was a 6x slowdown; 60 s is 5.5x the failing run.
  const BEFORE_ALL_BUDGET_MS = 60_000;
  beforeAll(() => {
    const started = performance.now();
    root = mkdtempSync(join(tmpdir(), "rg-mergeref-base-"));
    const bare = join(root, "hornjason", "rungate.git");
    checkout = join(root, "checkout");
    mkdirSync(join(root, "hornjason"), { recursive: true });
    mkdirSync(checkout, { recursive: true });
    g(root, ["init", "--bare", "-q", bare]);
    g(checkout, ["init", "-q", "-b", "main"]);
    commit("The first change (#1)", 45);
    commit("The second change (#2)", 44);
    commit("The third change (#3)", 10);
    g(checkout, ["remote", "add", "origin", bare]);
    g(checkout, ["push", "-q", "origin", "main"]);
    // The PR branch carries a commit and its own revert; a squash merge drops both.
    g(checkout, ["checkout", "-q", "-b", "rg/planted"]);
    commit("The pull request's change (#5)", 8);
    commit('Revert "The pull request\'s change (#5)"', 7);
    // A second in-branch revert: one is inside the breaker's margin (ADR-049 decision 6), so the
    // mutant that reads the branch HEAD instead of the base must still see an OPEN breaker.
    commit("The pull request's second change (#7)", 7);
    commit('Revert "The pull request\'s second change (#7)"', 6);
    g(checkout, ["push", "-q", "origin", "rg/planted"]);
    head = g(checkout, ["rev-parse", "HEAD"]);
    // A base that really holds a revert, for the case where the base IS what is read.
    g(checkout, ["checkout", "-q", "-b", "reverted-base", "main"]);
    // Two reverts: one event is inside the breaker's margin (ADR-049 decision 6, #5101).
    commit('Revert "The third change (#3)" (#4)', 9);
    commit('Revert "The second change (#2)" (#6)', 9);
    g(checkout, ["push", "-q", "origin", "reverted-base"]);
    // #5111: bases that carry their OWN breaker, a stub that answers one fixed reading and
    // ignores its input, so a reading can only have come from the copy that was run.
    // `strict-base` has a clean history (the installed breaker would read CLOSED there);
    // `lenient-base` holds two reverts (the installed breaker would read OPEN there).
    const stub = (refuse: boolean, detail: string) => {
      mkdirSync(join(checkout, "lib"), { recursive: true });
      mkdirSync(join(checkout, "scripts"), { recursive: true });
      writeFileSync(
        join(checkout, "lib", "approval-floor.ts"),
        `console.log(JSON.stringify({ refuse: ${refuse}, detail: ${JSON.stringify(detail)} }));\n`,
      );
      writeFileSync(join(checkout, "scripts", "guardrail-rates.ts"), "// the stub breaker never reads it\n");
    };
    for (const [name, from, refuse, detail] of [
      ["strict-base", "main", true, "THE BASE'S RULE: a person must approve"],
      ["lenient-base", "reverted-base", false, "THE BASE'S RULE: within the margin"],
    ] as const) {
      g(checkout, ["checkout", "-q", "-b", name, from]);
      stub(refuse, detail);
      commit(`The base's own breaker (${name})`, 5);
      g(checkout, ["push", "-q", "origin", name]);
    }
    // The breaker child must not run in the branch checkout (Bun would load its bunfig.toml preload): this stub refuses when its cwd holds a `.git`.
    g(checkout, ["checkout", "-q", "-b", "cwd-base", "main"]);
    mkdirSync(join(checkout, "lib"), { recursive: true });
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(
      join(checkout, "lib", "approval-floor.ts"),
      `import { existsSync } from "node:fs";\nconsole.log(JSON.stringify({ refuse: existsSync(".git"), detail: "THE CHILD RAN IN THE CHECKOUT" }));\n`,
    );
    writeFileSync(join(checkout, "scripts", "guardrail-rates.ts"), "// stub\n");
    commit("The base's cwd-probing breaker", 5);
    g(checkout, ["push", "-q", "origin", "cwd-base"]);
    // The REAL breaker as a base's own copy (lib/ and the guardrail script, every import it needs),
    // marked so a reading shows which copy ran. Over `reverted-base`'s two reverts it must open;
    // over `main`'s clean history it must stay shut: the extracted tree reads real history.
    for (const [name, from] of [["real-clean", "main"], ["real-reverted", "reverted-base"]] as const) {
      g(checkout, ["checkout", "-q", "-b", name, from]);
      rmSync(join(checkout, "lib"), { recursive: true, force: true });
      Bun.spawnSync(["cp", "-r", join(REPO, "lib"), join(checkout, "lib")]);
      mkdirSync(join(checkout, "scripts"), { recursive: true });
      Bun.spawnSync(["cp", join(REPO, "scripts", "guardrail-rates.ts"), join(checkout, "scripts", "guardrail-rates.ts")]);
      const floor = join(checkout, "lib", "approval-floor.ts");
      writeFileSync(floor, readFileSync(floor, "utf-8").replace("the circuit breaker is OPEN", "EXTRACTED BASE COPY: the circuit breaker is OPEN"));
      commit(`The base's own real breaker (${name})`, 4);
      g(checkout, ["push", "-q", "origin", name]);
    }
    g(checkout, ["checkout", "-q", "rg/planted"]);
    console.log(`#5450: the #4278 beforeAll took ${Math.round(performance.now() - started)} ms (budget ${BEFORE_ALL_BUDGET_MS} ms)`);
  }, BEFORE_ALL_BUDGET_MS);
  afterAll(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const asked = (payload: Record<string, unknown>, name: string, cwd = checkout) => {
    const gh = plantGh(join(root, name), { state: "OPEN", headRefName: "rg/planted", headRefOid: head, mergeCommit: null, ...payload });
    const bare = join(root, "hornjason", "rungate.git");
    const r = Bun.spawnSync(["bun", SCRIPT, "--pr", "1", "--remote", bare], {
      cwd, env: { ...process.env, PATH: `${gh}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe",
    });
    return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr).trim() };
  };

  test("an in-branch revert the squash drops does not open the breaker: the base is what is read", () => {
    const r = asked({ baseRefName: "main" }, "base-main");
    expect(r.err, "the PR branch's own revert was read as a revert on main").not.toContain("BREAKER_OPEN");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(head);
  }, 120_000);

  test("a revert that IS on the base opens the breaker, so the base is read and not merely not-HEAD", () => {
    const r = asked({ baseRefName: "reverted-base" }, "base-reverted");
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain("BREAKER_OPEN");
    expect(r.out).toBe("");
  }, 120_000);

  // #5111, CRC-F5: the rule that judges the merge is the base's, whatever tree the gate runs in.
  test("a base whose breaker is stricter than this tree's refuses: the tree the gate runs in cannot loosen it", () => {
    const r = asked({ baseRefName: "strict-base" }, "base-strict");
    expect(r.err).toContain("BREAKER_OPEN: THE BASE'S RULE: a person must approve");
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.out).toBe("");
  }, 120_000);

  test("the breaker child runs outside the branch checkout, so a branch bunfig.toml preload cannot load in it", () => {
    const r = asked({ baseRefName: "cwd-base" }, "base-cwd");
    expect(r.err).not.toContain("THE CHILD RAN IN THE CHECKOUT");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(head);
  }, 120_000);

  test("run from a subdirectory of the checkout, the base's breaker still decides (the probe is not cwd-relative)", () => {
    const sub = join(checkout, "lib");
    mkdirSync(sub, { recursive: true });
    const r = asked({ baseRefName: "strict-base" }, "base-strict-subdir", sub);
    expect(r.err).toContain("BREAKER_OPEN: THE BASE'S RULE: a person must approve");
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.out).toBe("");
  }, 120_000);

  test("a base whose breaker is more lenient than this tree's pins: a branch that predates a fix reads main's verdict", () => {
    // The installed breaker reads OPEN over this base's two reverts (the case above).
    const r = asked({ baseRefName: "lenient-base" }, "base-lenient");
    expect(r.err).not.toContain("BREAKER_OPEN");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(head);
  }, 120_000);

  test("the base's REAL breaker runs from the extracted tree, over the base's history", () => {
    const open = asked({ baseRefName: "real-reverted" }, "base-real-reverted");
    expect(open.err, "the extracted copy was not the one that ran").toContain("EXTRACTED BASE COPY: the circuit breaker is OPEN");
    expect(open.code, open.err).toBe(REFUSE_EXIT);
    const shut = asked({ baseRefName: "real-clean" }, "base-real-clean");
    expect(shut.err).not.toContain("BREAKER_OPEN");
    expect(shut.code, shut.err).toBe(0);
    expect(shut.out).toBe(head);
  }, 120_000);

  test("a base without its own breaker (a consumer's repo) is judged by the installed one", () => {
    // `reverted-base` carries no lib/approval-floor.ts: the installed copy opens on its two reverts.
    const held = Bun.spawnSync(["git", "-C", checkout, "cat-file", "-e", "reverted-base:lib/approval-floor.ts"], { stdout: "pipe", stderr: "pipe" });
    expect(held.exitCode, "the fixture base must hold no breaker of its own").not.toBe(0);
    const r = asked({ baseRefName: "reverted-base" }, "base-consumer");
    expect(r.err).toContain("BREAKER_OPEN");
    expect(r.err).not.toContain("THE BASE'S RULE");
  }, 120_000);

  test("a base whose breaker cannot be extracted is UNMEASURED and refuses, never the installed rule", () => {
    // A base with lib/approval-floor.ts but no scripts/guardrail-rates.ts: `git archive` cannot name it.
    const at = join(root, "hornjason", "rungate.git");
    const tmp = join(root, "broken-checkout");
    mkdirSync(tmp, { recursive: true });
    g(tmp, ["init", "-q", "-b", "broken-base"]);
    mkdirSync(join(tmp, "lib"), { recursive: true });
    writeFileSync(join(tmp, "lib", "approval-floor.ts"), "console.log('{\"refuse\":false,\"detail\":\"\"}');\n");
    g(tmp, ["add", "-A"]);
    g(tmp, ["commit", "-q", "-m", "broken base"], 3);
    g(tmp, ["push", "-q", at, "broken-base"]);
    const r = asked({ baseRefName: "broken-base" }, "base-broken");
    expect(r.code, r.err).toBe(REFUSE_EXIT);
    expect(r.err).toContain("UNMEASURED: the breaker was not read");
    expect(r.out).toBe("");
  }, 120_000);

  test("a base the remote cannot give, or one the PR does not name, is UNMEASURED and refuses", () => {
    for (const [name, payload, cause] of [
      ["base-gone", { baseRefName: "no-such-branch" }, "the pull request's base `no-such-branch` could not be fetched"],
      ["base-unnamed", {}, "the pull request names no base branch, so no base was fetched"],
    ] as const) {
      const r = asked(payload, name);
      expect(r.code, `${name}: ${r.err}`).toBe(REFUSE_EXIT);
      expect(r.err, name).toContain(`UNMEASURED: the breaker was not read (${cause}`);
      expect(r.out, name).toBe("");
    }
  }, 120_000);
});

// CRC-N9 (ADR-052 Amendment A4): verify-merge-ref pins a labelled pull request
// only when every blocking finding is main's code with a ruling AND the latest
// Ops pre-merge comment is a fresh pass; every other labelled pull request still
// reads WAIVED_REVIEW and prints no sha. The finding reading (A2) has no producer
// yet, so the script's own run stays shut and these cases show why, per fact.
describe("CRC-N9: the land route over a labelled pull request", () => {
  const OK = { ok: true } as const;
  const labelled = {
    prState: "OPEN", prHead: OPEN_HEAD, remoteRead: true, remoteHead: OPEN_HEAD,
    labels: [WAIVED_REVIEW_LABEL],
  };

  test("CRC-N9: both facts hold, so a labelled pull request reads CLEAR and arms", () => {
    const land = landClearance({ findings: OK, premerge: OK });
    expect(land).toEqual({ ok: true });
    const v = mergeRefReading({ ...labelled, land });
    expect(v.reading).toBe("CLEAR");
    expect(exitFor(v.reading, "arming")).toBe(0);
  });

  test("CRC-N9: one fact refused keeps WAIVED_REVIEW, and names that fact only", () => {
    for (const [name, facts, named, unnamed] of [
      ["findings", { findings: { ok: false, reason: "src/a.ts:9 is in changed code" }, premerge: OK }, "(A2): src/a.ts:9", "(A3)"],
      ["premerge", { findings: OK, premerge: { ok: false, reason: "`head` stale" } }, "(A3): `head` stale", "(A2)"],
    ] as const) {
      const land = landClearance(facts);
      const v = mergeRefReading({ ...labelled, land });
      expect(v.reading, name).toBe("WAIVED_REVIEW");
      expect(exitFor(v.reading, "arming"), name).toBe(REFUSE_EXIT);
      expect(v.detail, name).toContain(named);
      expect(v.detail, name).not.toContain(unnamed);
    }
  });

  test("CRC-N9: a fact nobody passed is a fact nobody read, and refuses", () => {
    expect(landClearance({ findings: OK })).toEqual({
      ok: false, reasons: ["the latest Ops pre-merge comment is a fresh pass (A3): not read"],
    });
    expect(landClearance({}).ok).toBe(false);
  });

  test("CRC-N9: no land reading, or one for an unlabelled pull request, changes nothing else", () => {
    expect(mergeRefReading(labelled).reading).toBe("WAIVED_REVIEW");
    expect(mergeRefReading({ ...labelled, labels: [], land: { ok: false, reasons: ["x"] } }).reading).toBe("CLEAR");
    // a clearance never lifts a stale head: that comparison comes first
    expect(mergeRefReading({ ...labelled, remoteHead: LATER, land: OK }).reading).toBe("STALE_HEAD");
  });

  test("CRC-N9: --by-hand still pins a labelled pull request whose route is shut", () => {
    const v = mergeRefReading({ ...labelled, land: { ok: false, reasons: ["x"] } });
    expect(exitFor(v.reading, "by-hand")).toBe(0);
  });

  // The script itself: `gh api` answers the comments, `gh pr view` the rest.
  describe("the script reads the Ops comment live and says which fact shut the route", () => {
    function plantGhWithComments(at: string, payload: Record<string, unknown>, comments: string | null): string {
      const bin = plantGh(at, payload);
      const prView = readFileSync(join(bin, "gh"), "utf-8");
      const apiBody = comments === null ? "exit 1" : `cat <<'JSON'\n${comments}\nJSON\nexit 0`;
      writeFileSync(join(bin, "gh"), `#!/bin/sh\nif [ "$1" = "api" ]; then\n${apiBody}\nfi\n${prView.replace("#!/bin/sh\n", "")}`);
      chmodSync(join(bin, "gh"), 0o755);
      return bin;
    }
    const tip = () => {
      const r = Bun.spawnSync(["git", "ls-remote", remote, "refs/heads/rg/planted"], { stdout: "pipe", stderr: "pipe" });
      return new TextDecoder().decode(r.stdout).trim().split(/\s+/)[0];
    };
    const comment = (head: string, main: string) => ({
      id: 7, user: { login: "rungate-bot" }, created_at: "2026-12-16T10:00:00Z", updated_at: "2026-12-16T10:00:00Z",
      body: `ops pre-merge: PASS\nhead: ${head}\nmain: ${main}\ncommand: bun test\npass: 100 fail: 0`,
    });
    // The planted branch is its own base here, so main's tip is the head the remote holds.
    function ask(name: string, comments: string | null) {
      const head = tip();
      const gh = plantGhWithComments(join(dir, name), {
        state: "OPEN", headRefName: "rg/planted", baseRefName: "rg/planted", headRefOid: head,
        mergeCommit: null, labels: [{ name: WAIVED_REVIEW_LABEL }],
      }, comments);
      const real = runScript(SCRIPT, gh, ["--pr", "1", "--remote", remote]);
      const mut = runScript(mutant, gh, ["--pr", "1", "--remote", remote]);
      expect(real.code, `the real script did not refuse:\n${real.err}`).toBe(REFUSE_EXIT);
      expect(mut.code, "the mutant refused too: the case did not observe the exit constant").toBe(0);
      expect(real.out).toBe("");
      expect(real.err).toContain("WAIVED_REVIEW");
      return { err: real.err, head };
    }

    test("a fresh pass leaves only the finding reading shut", () => {
      const head = tip();
      const { err } = ask("land-fresh", JSON.stringify([[comment(head, head)]]));
      expect(err).toContain("(A2): UNMEASURED");
      expect(err, "a fresh pass was read as a refusal").not.toContain("(A3)");
    });

    test("a comment list over the argument limit is still read, not an uncaught throw", () => {
      const head = tip();
      const big = { ...comment(head, head), id: 2, body: "unrelated review text\n".repeat(20_000) };
      expect(big.body.length).toBeGreaterThan(300_000);
      const { err } = ask("land-big", JSON.stringify([[big, comment(head, head)]]));
      expect(err).toContain("(A2): UNMEASURED");
      expect(err, "a large list was read as an unreadable reader").not.toContain("(A3)");
    });

    test("a pass over another head is stale and names the field", () => {
      const { err } = ask("land-stale", JSON.stringify([[comment(LATER, tip())]]));
      expect(err).toContain("(A3): `head` stale");
    });

    test("a pass over a moved main is stale and names the field", () => {
      const { err } = ask("land-moved", JSON.stringify([[comment(tip(), LATER)]]));
      expect(err).toContain("(A3): `main` stale");
    });

    test("no Ops comment reads missing", () => {
      expect(ask("land-none", JSON.stringify([[]])).err).toContain("(A3): `comment` missing");
    });

    test("comments that cannot be listed read unmeasured, never as a pass", () => {
      expect(ask("land-unlisted", null).err).toContain("(A3): UNMEASURED: the pull request's comments could not be listed");
    });
  });
});
