/**
 * Covers SC-828, SC-830, SC-831 (HARNESS-STANDARD.md).
 * Covers SC-1419, SC-1420, SC-1421, SC-1422 (HARNESS-STANDARD.md) — #407.
 * Covers SC-1647..SC-1652 (HARNESS-STANDARD.md) — #445.
 *
 * #445 — the postflight refused `v0.4.0`, which had published, and said *the
 * publish step did not take effect* while adding that it had waited long
 * enough for this not to be propagation. It had not established either
 * claim. Both releases this project has ever cut are recorded as failures.
 * The fix is not a longer wait: it is reading `versions` rather than a
 * dist-tag, and reporting UNMEASURED where a cause was being asserted.
 *
 * #364 — rungate had no publish step. npm served `0.2.1` while `main` was 741
 * commits past it, so every mutation count and gate measurement in
 * `SUCCESS.md` described software no consumer could install.
 *
 * The issue named the way this fix most likely ships broken, and it is the
 * shape `.claude/rules/checks-must-be-able-to-fail.md` opens with:
 *
 *   > A publish job that exits 0 because npm rejected a duplicate version is
 *   > exactly the "could not measure reads as nothing wrong" shape.
 *
 * So the suite is in three parts, and the second two matter more than the
 * first: the decision (unit), the SCRIPT (spawned, and spawned again as a
 * mutant with its refusal exit zeroed), and the WORKFLOW FILE itself — a
 * guard the pipeline never calls, or calls behind a `continue-on-error`, is
 * the decorative check this repo keeps finding.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { BUN_VERSION_FILE, declaredBunVersion, isPinnedBunVersion } from "../lib/bun-version";
import { loadRungateConfig } from "../lib/config-loader";
import {
  awaitRegistryServes,
  confirmCommand,
  distTagFor,
  NPM_REGISTRY,
  POSTFLIGHT_BUDGET_MS,
  POSTFLIGHT_CANDIDATE_BUDGET_MS,
  POSTFLIGHT_CANDIDATE_DELAY_MS,
  POSTFLIGHT_DELAY_MS,
  parsePublishReceipt,
  postflightAnnotation,
  postflightAttempts,
  postflightDecision,
  postflightVerdict,
  type PostflightDecision,
  type PostflightLabel,
  preflightRefusal,
  registryServes,
  registryState,
  staleBaseRefusal,
} from "../lib/release-preflight";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts", "release-guard.ts");
const WORKFLOW = join(ROOT, ".github", "workflows", "release.yml");
const scratch: string[] = [];

afterEach(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

const state = (versions: string[], latest: string | null = versions.at(-1) ?? null) => ({
  versions,
  latest,
});

describe("#364 SC-828: a release that was already cut is refused, not repeated", () => {
  test("a version already on the registry is refused", () => {
    const no = preflightRefusal("0.2.1", "v0.2.1", state(["0.2.0", "0.2.1"]));
    expect(no, "a duplicate publish was allowed to proceed").not.toBeNull();
    expect(no).toContain("already on the registry");
  });

  test("a version that is not on the registry is allowed", () => {
    expect(preflightRefusal("0.2.2", "v0.2.2", state(["0.2.0", "0.2.1"]))).toBeNull();
  });

  test("an older version buried behind `latest` still counts as published", () => {
    // The reason this reads the packument and not /latest. `latest` moves on
    // and leaves every earlier version installable behind it, so a dist-tag
    // cannot answer "has 0.2.1 ever shipped".
    expect(preflightRefusal("0.2.1", "v0.2.1", state(["0.2.1", "0.9.0"], "0.9.0"))).not.toBeNull();
  });

  test("a package that has never been published allows anything", () => {
    expect(preflightRefusal("0.0.1", "v0.0.1", state([], null))).toBeNull();
  });

  test("a tag that disagrees with package.json is refused", () => {
    // Publishing 0.2.3 under a tag reading v0.2.2 is two releases with one
    // set of notes. npm would take it; every human reading the tag is wrong.
    const no = preflightRefusal("0.2.3", "v0.2.2", state(["0.2.1"]));
    expect(no).toContain("does not name the version being published");
  });

  test("a run with no tag skips the tag comparison rather than inventing one", () => {
    expect(preflightRefusal("0.2.3", null, state(["0.2.1"]))).toBeNull();
  });

  test("a version npm would not accept is refused before anything else", () => {
    for (const bad of ["", "0.2", "v0.2.3", "latest", "0.2.3 "]) {
      expect(preflightRefusal(bad, null, state([])), `${JSON.stringify(bad)} was accepted`)
        .not.toBeNull();
    }
    for (const ok of ["0.2.3", "1.0.0-rc.1", "1.0.0+build.5"]) {
      expect(preflightRefusal(ok, null, state([])), `${ok} was refused`).toBeNull();
    }
  });
});

describe("#445 SC-1647: a release that did NOT happen stops the job too", () => {
  const read = { attempts: 10, waitedMs: 27_000 };

  // Preflight alone passes a pipeline whose publish step never ran. This is
  // the half that cannot be satisfied by doing nothing — and after #445 it
  // is also the half that declines to say WHY it could not see the version.
  test("SC-1647: a reading that does not carry the version is UNMEASURED and not a finding", () => {
    // The exact v0.4.0 reading: the publish had landed, the packument had not.
    const v = postflightVerdict("rungate", "0.4.0", state(["0.3.0"], "0.3.0"), read);
    expect(v.published, "an absent version was reported as published").toBe(false);
    expect(v.unmeasured, "a stale read produced no reading at all").not.toBeNull();
    expect(v.unmeasured).toContain("UNMEASURED");
    // Both explanations named, neither chosen. The old text said "the publish
    // step did not take effect" and was wrong on both of this project's
    // releases.
    expect(v.unmeasured, "the failed-publish explanation was dropped")
      .toContain("the publish did not take effect");
    expect(v.unmeasured, "the propagation explanation was dropped")
      .toContain("the packument has not propagated");
    expect(v.unmeasured, "the guard still picks one of the two")
      .toContain("nothing available here tells them apart");
  });

  test("SC-1647: a registry with nothing published at all is UNMEASURED too", () => {
    // Evidence a publish did not happen, which is still not proof of it: an
    // unpropagated packument for a brand new package reads identically.
    const v = postflightVerdict("rungate", "0.4.0", state([], null), read);
    expect(v.published).toBe(false);
    expect(v.unmeasured).toContain("absent from the registry's packument");
    expect(v.unmeasured).toContain("dist-tags.latest is unset");
  });

  test("SC-1648: a version present with latest unmoved is published - not a failure", () => {
    // SC-2's second arm, and the distinction #364 did not draw. `latest` is a
    // pointer; `versions` is the fact. `npm install rungate@0.4.0` resolves
    // here, so the publish took effect by any definition a consumer has.
    const v = postflightVerdict("rungate", "0.4.0", state(["0.3.0", "0.4.0"], "0.3.0"), read);
    expect(v.published, "a landed publish was reported as not having happened").toBe(true);
    expect(v.unmeasured).toBeNull();
    expect(v.note, "the lagging dist-tag was not reported at all").not.toBeNull();
    expect(v.note).toContain("the publish landed and the tag has not");
    expect(v.note).toContain("not a failed publish");
  });

  test("SC-1648: a version absent from the packument is the other arm entirely", () => {
    // The two arms side by side, which is what makes the distinction
    // observable rather than asserted. Same `latest`, same everything else;
    // only the versions list differs, and the verdicts invert.
    const present = postflightVerdict("rungate", "0.4.0", state(["0.3.0", "0.4.0"], "0.3.0"), read);
    const absent = postflightVerdict("rungate", "0.4.0", state(["0.3.0"], "0.3.0"), read);
    expect(present.published).toBe(true);
    expect(absent.published).toBe(false);
    expect(present.unmeasured).toBeNull();
    expect(absent.unmeasured).not.toBeNull();
  });

  test("SC-1648: latest matching the tree version is published and says nothing extra", () => {
    const v = postflightVerdict("rungate", "0.4.0", state(["0.3.0", "0.4.0"], "0.4.0"), read);
    expect(v).toEqual({ published: true, note: null, unmeasured: null });
  });

  test("SC-1648: one predicate answers it, and both phases consult that one", () => {
    // The fourth shape in .claude/rules/checks-must-be-able-to-fail.md: two
    // deciders answering the same question are behaviourally one guard. The
    // postflight's question is `registryServes`, and preflight asks the same
    // predicate in the opposite direction rather than keeping its own copy.
    const before = state(["0.2.0", "0.2.1"], "0.2.1");
    expect(registryServes(before, "0.2.2")).toBe(false);
    expect(preflightRefusal("0.2.2", null, before)).toBeNull();
    expect(postflightVerdict("rungate", "0.2.2", before, read).published).toBe(false);

    const after = state(["0.2.0", "0.2.1", "0.2.2"], "0.2.2");
    expect(registryServes(after, "0.2.2")).toBe(true);
    expect(preflightRefusal("0.2.2", null, after)).not.toBeNull();
    expect(postflightVerdict("rungate", "0.2.2", after, read).published).toBe(true);
  });

  test("SC-1649: nothing the guard can say claims the wait was long enough", () => {
    /**
     * The specific sentence that was wrong twice:
     *
     *   > read 10 times over 27s, which is long enough that this is not the
     *   > registry catching up
     *
     * It was not long enough, on both of the two releases this project has
     * ever cut. Pinned against the SOURCE as well as the message, because a
     * message assertion only covers the branches a test happens to drive.
     */
    const CLAIMS = [
      "long enough",
      "not the registry catching up",
      "whatever the job's exit code says",
    ];
    const src = readFileSync(join(ROOT, "lib", "release-preflight.ts"), "utf-8");
    for (const claim of CLAIMS) {
      expect(src.includes(claim), `the guard can still say "${claim}"`).toBe(false);
    }

    // "the publish did not take effect" survives as ONE OF TWO named
    // alternatives, which is the opposite of the claim that was wrong. So
    // the property is not that the words are gone — it is that they never
    // appear without the alternative beside them.
    for (const st of [state([], null), state(["0.3.0"], "0.3.0"), state(["0.4.0"], "0.3.0")]) {
      const v = postflightVerdict("rungate", "0.4.0", st, read);
      const said = `${v.unmeasured ?? ""}${v.note ?? ""}`;
      for (const claim of CLAIMS) {
        expect(said, `the guard said "${claim}"`).not.toContain(claim);
      }
      if (said.includes("the publish did not take effect")) {
        expect(said, "a cause was stated without its alternative")
          .toContain("the packument has not propagated");
      }
    }
  });

  test("SC-1651: the unconfirmed message names the one command that settles it", () => {
    // Otherwise the next person reads a wall of log and goes to the Actions
    // page, which is the artefact that is wrong.
    const v = postflightVerdict("rungate", "0.4.0", state(["0.3.0"], "0.3.0"), read);
    expect(confirmCommand("rungate", "0.4.0")).toBe("npm view rungate@0.4.0 version");
    expect(v.unmeasured).toContain(confirmCommand("rungate", "0.4.0"));
    expect(v.unmeasured, "it does not say the publish may have worked")
      .toContain("The publish may well have succeeded");
    // Both outcomes of running it, or the command is a dead end.
    expect(v.unmeasured).toContain("the release landed");
    expect(v.unmeasured).toContain("must be cut again");
  });

  test("SC-1651: the message says how hard it looked without interpreting it", () => {
    const v = postflightVerdict("rungate", "0.4.0", state(["0.3.0"], "0.3.0"),
      { attempts: 25, waitedMs: 120_000 });
    expect(v.unmeasured).toContain("25 reads over 120s");
    const once = postflightVerdict("rungate", "0.4.0", state(["0.3.0"], "0.3.0"),
      { attempts: 1, waitedMs: 0 });
    expect(once.unmeasured, "the singular is not special-cased").toContain("1 read over 0s");
  });
});

describe("#364 SC-830: the registry reading fails loudly or not at all", () => {
  const reply = (status: number, body: unknown) =>
    (async () =>
      ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      }) as unknown as Response) as unknown as typeof fetch;

  test("a 404 is a real answer: nothing has ever been published", async () => {
    expect(await registryState("nope", reply(404, {}))).toEqual({ versions: [], latest: null });
  });

  test("a 500 throws rather than reporting an empty registry", async () => {
    // The fail-open this would otherwise be: an unreachable registry
    // returning {versions: []} waves every duplicate straight through.
    await expect(registryState("rungate", reply(500, {}))).rejects.toThrow("registry returned 500");
  });

  test("the packument is read for versions and dist-tags", async () => {
    const got = await registryState(
      "rungate",
      reply(200, { versions: { "0.2.0": {}, "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    );
    expect(got).toEqual({ versions: ["0.2.0", "0.2.1"], latest: "0.2.1", distTags: { latest: "0.2.1" } });
  });

  test("a packument with no dist-tags yields null, not a guess", async () => {
    expect(await registryState("rungate", reply(200, { versions: { "0.1.0": {} } }))).toEqual({
      versions: ["0.1.0"],
      latest: null,
    });
  });

  test("the default base is npm", () => {
    expect(NPM_REGISTRY).toBe("https://registry.npmjs.org");
  });
});

/**
 * Covers SC-1419, SC-1420, SC-1421, SC-1422 (HARNESS-STANDARD.md).
 *
 * #407 — `v0.3.0` published cleanly and the release job went red anyway. The
 * postflight read the packument about a second after `npm publish` returned,
 * and `registry.npmjs.org` is CDN-fronted and eventually consistent, so it
 * was still serving `0.2.1`. Measured from a shell minutes later:
 * `dist-tags.latest` was `0.3.0` and `npm install rungate@0.3.0` worked.
 *
 * `.claude/rules/checks-must-be-able-to-fail.md` is about checks that cannot
 * fail. This is the inverse — a check that cannot reliably PASS — and it
 * costs the same thing, because the message is wrong either way. Third time
 * this shape has turned up (#397's pre-push hook, #364's un-releasable minor
 * bump, now this).
 *
 * So every case below is paired. The lag must be tolerated AND the bound must
 * hold: a poll that retried until green would be the original defect wearing
 * the fix's clothes.
 */
describe("#407: the postflight tolerates the registry's lag without losing its bound", () => {
  /** A registry that serves `before` for `lagReads` reads, then `after`. */
  function laggingRegistry(before: string | null, after: string | null, lagReads: number) {
    let reads = 0;
    const impl = (async () => {
      const latest = reads++ < lagReads ? before : after;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          versions: { "0.2.1": {}, ...(latest === null ? {} : { [latest]: {} }) },
          "dist-tags": latest === null ? {} : { latest },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { impl, reads: () => reads };
  }

  /** Records what it was asked to wait, and waits for none of it. */
  function recordingSleep() {
    const slept: number[] = [];
    return { slept, sleep: async (ms: number) => void slept.push(ms) };
  }

  test("SC-1420: a registry that catches up on a later read is accepted", async () => {
    // The exact #407 scenario: the publish landed, the read replica had not.
    const reg = laggingRegistry("0.2.1", "0.3.0", 3);
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: reg.impl,
      budgetMs: 27_000,
      delayMs: 3000,
      sleep: clock.sleep,
    });
    expect(got.verdict.unmeasured, got.verdict.unmeasured ?? undefined).toBeNull();
    expect(got.verdict.published).toBe(true);
    expect(got.latest).toBe("0.3.0");
    expect(got.attempts, "it did not actually re-read").toBe(4);
    expect(got.waitedMs).toBe(9000);
    expect(clock.slept).toEqual([3000, 3000, 3000]);
  });

  test("SC-1420: a registry that has it immediately does not sleep at all", async () => {
    // The positive control for the case above. A poll that always slept once
    // would satisfy it and add a delay to every green release.
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: laggingRegistry("0.3.0", "0.3.0", 0).impl,
      sleep: clock.sleep,
    });
    expect(got).toMatchObject({ attempts: 1, waitedMs: 0 });
    expect(got.verdict).toEqual({ published: true, note: null, unmeasured: null });
    expect(clock.slept, "a release that needed no waiting still waited").toEqual([]);
  });

  test("SC-1421: a publish that never lands is still refused once attempts run out", async () => {
    // The half that keeps this from becoming a check that cannot fail, and
    // SC-4's positive control: widening POSTFLIGHT_BUDGET_MS cannot turn this
    // off, because exhausting the budget is exactly what it drives.
    const reg = laggingRegistry("0.2.1", "0.2.1", 99);
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: reg.impl,
      budgetMs: 8000,
      delayMs: 2000,
      sleep: clock.sleep,
    });
    expect(got.verdict.published, "an unpublished version was waved through").toBe(false);
    expect(got.verdict.unmeasured, "exhaustion produced no reading at all").not.toBeNull();
    expect(got.attempts, "it gave up early or looped past its bound").toBe(5);
    expect(reg.reads()).toBe(5);
    expect(clock.slept).toHaveLength(4); // no sleep after the last read
  });

  // #3748: rc.1's release.yml run 47478075070 published, then read the version
  // absent 25 times over 120 s; npm's time field says it landed ~7 min after
  // the receipt. A candidate is never waived by its receipt (it names no
  // dist-tag), so the window is the only thing that can read it green.
  /** A registry where the candidate shows up, with `next` naming it, after `lagReads` reads. */
  function laggingCandidateRegistry(candidate: string, lagReads: number) {
    let reads = 0;
    const impl = (async () => {
      const landed = reads++ >= lagReads;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          versions: { "0.2.1": {}, ...(landed ? { [candidate]: {} } : {}) },
          "dist-tags": landed ? { latest: "0.2.1", next: candidate } : { latest: "0.2.1" },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { impl, reads: () => reads };
  }

  test("#3748: a candidate that becomes visible after 7 minutes reads green", async () => {
    // 28 reads at the candidate cadence = 420 s of waiting before it appears.
    const reg = laggingCandidateRegistry("0.3.0-rc.1", 28);
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.3.0-rc.1", {
      fetchImpl: reg.impl,
      sleep: clock.sleep,
    });
    expect(got.verdict.unmeasured, got.verdict.unmeasured ?? undefined).toBeNull();
    expect(got.verdict.published).toBe(true);
    expect(got.waitedMs, "it read green inside the old 120 s window").toBeGreaterThan(120_000);
    expect(got.waitedMs).toBe(28 * POSTFLIGHT_CANDIDATE_DELAY_MS);
  });

  test("#3748: a candidate that never appears is still refused, after the candidate window", async () => {
    const reg = laggingCandidateRegistry("0.3.0-rc.1", 9999);
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.3.0-rc.1", {
      fetchImpl: reg.impl,
      sleep: clock.sleep,
    });
    expect(got.verdict.published, "an absent candidate was waved through").toBe(false);
    expect(got.verdict.unmeasured).not.toBeNull();
    expect(got.waitedMs).toBe(POSTFLIGHT_CANDIDATE_BUDGET_MS);
    expect(got.attempts).toBe(
      postflightAttempts(POSTFLIGHT_CANDIDATE_BUDGET_MS, POSTFLIGHT_CANDIDATE_DELAY_MS),
    );
  });

  test("#3748: a final keeps the 120 s window - its receipt waiver, not a long poll, covers lag", async () => {
    const reg = laggingRegistry("0.2.1", "0.3.0", 9999);
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: reg.impl,
      sleep: clock.sleep,
    });
    expect(got.waitedMs).toBe(POSTFLIGHT_BUDGET_MS);
    expect(POSTFLIGHT_CANDIDATE_BUDGET_MS).toBeGreaterThan(POSTFLIGHT_BUDGET_MS);
    expect(POSTFLIGHT_CANDIDATE_BUDGET_MS, "longer than npm's observed ~7 min lag").toBeGreaterThanOrEqual(600_000);
    expect(POSTFLIGHT_CANDIDATE_BUDGET_MS, "a bound, not an open-ended poll").toBeLessThanOrEqual(3_600_000);
    expect(POSTFLIGHT_CANDIDATE_DELAY_MS).toBeGreaterThanOrEqual(1000);
    expect(POSTFLIGHT_CANDIDATE_DELAY_MS).toBeLessThan(POSTFLIGHT_CANDIDATE_BUDGET_MS);
    // As for finals: the cadence changes how often it looks, not how long.
    for (const delay of [5000, 15_000, 30_000]) {
      const spent = (postflightAttempts(POSTFLIGHT_CANDIDATE_BUDGET_MS, delay) - 1) * delay;
      expect(spent, `a ${delay}ms cadence moved the candidate window`).toBe(POSTFLIGHT_CANDIDATE_BUDGET_MS);
    }
  });

  test("SC-1421: the unconfirmed reading names the elapsed wait and names neither cause", async () => {
    // Otherwise "we could not see it" and "it is not there" read the same in
    // the log, and the first thing anyone does is raise the number blind —
    // which is what #407 did, and #445 is the second instance.
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: laggingRegistry("0.2.1", "0.2.1", 99).impl,
      budgetMs: 8000,
      delayMs: 2000,
      sleep: async () => {},
    });
    expect(got.verdict.unmeasured).toContain("5 reads over 8s");
    expect(got.verdict.unmeasured, "the reading it actually got was dropped").toContain("0.2.1");
    expect(got.verdict.unmeasured).toContain("nothing available here tells them apart");
  });

  test("SC-1421: a package that never published at all is unconfirmed too", async () => {
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: laggingRegistry(null, null, 99).impl,
      budgetMs: 1,
      delayMs: 1,
      sleep: async () => {},
    });
    expect(got.verdict.unmeasured).toContain("absent from the registry's packument");
    expect(got.attempts).toBe(2);
  });

  test("SC-1650: a lagging dist-tag ends the poll rather than spending the budget", async () => {
    // The #445 arm, driven through the poll: the version is in `versions` on
    // the first read while `latest` still points at the previous release. A
    // guard reading `latest` would burn its whole budget here and then report
    // a failed publish, which is both of this project's releases.
    const impl = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          versions: { "0.3.0": {}, "0.4.0": {} },
          "dist-tags": { latest: "0.3.0" },
        }),
      }) as unknown as Response) as unknown as typeof fetch;
    const clock = recordingSleep();
    const got = await awaitRegistryServes("rungate", "0.4.0", {
      fetchImpl: impl,
      budgetMs: 8000,
      delayMs: 2000,
      sleep: clock.sleep,
    });
    expect(got.verdict.published).toBe(true);
    expect(got.attempts, "it kept polling for a dist-tag it does not decide on").toBe(1);
    expect(clock.slept).toEqual([]);
    expect(got.verdict.note).toContain("not a failed publish");
  });

  // No comma in this title, or SC-1419's and SC-1422's below: the conformity
  // parser splits an SC's token list on commas, so a comma in a quoted title
  // becomes two tokens neither of which appears in the file. Caught twice in
  // one day; the dash is the house workaround.
  test("SC-1422: a transient read error is retried - and the last one is not swallowed", async () => {
    // registryState throws rather than returning an empty state so that
    // "could not measure" cannot read as "nothing wrong". Swallowing the
    // final throw here would put that fail-open straight back.
    let reads = 0;
    const flaky = (async () => {
      if (++reads < 3) throw new Error("ECONNRESET");
      return {
        ok: true,
        status: 200,
        json: async () => ({ versions: { "0.3.0": {} }, "dist-tags": { latest: "0.3.0" } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const got = await awaitRegistryServes("rungate", "0.3.0", {
      fetchImpl: flaky,
      budgetMs: 4,
      delayMs: 1,
      sleep: async () => {},
    });
    expect(got.verdict.published).toBe(true);
    expect(got.attempts).toBe(3);

    const alwaysDown = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(
      awaitRegistryServes("rungate", "0.3.0", {
        fetchImpl: alwaysDown,
        budgetMs: 2,
        delayMs: 1,
        sleep: async () => {},
      }),
      "a registry that was never reachable reported a verdict",
    ).rejects.toThrow("ECONNRESET");
  });

  test("SC-1422: an unbounded or undividable budget throws rather than reporting a pass", async () => {
    // A poll that never terminates cannot fail, and a loop that runs no
    // iterations would fall out having measured nothing. Both are the check
    // that never ran, reported as the check that was satisfied.
    for (const opts of [
      { budgetMs: Infinity },
      { budgetMs: -1 },
      { budgetMs: Number.NaN },
      { delayMs: 0 },
      { delayMs: -5 },
    ]) {
      await expect(
        awaitRegistryServes("rungate", "0.3.0", opts),
        `${JSON.stringify(opts)} was accepted`,
      ).rejects.toThrow("finite non-negative budget and a positive delay");
    }
  });

  test("SC-1650: the window is one exported constant and the cadence cannot widen it", () => {
    // SC-4. #407 shipped the window as attempts × delay, so widening it meant
    // reasoning about a product and raising whichever number you noticed.
    expect(POSTFLIGHT_BUDGET_MS).toBeGreaterThanOrEqual(20_000);
    expect(POSTFLIGHT_BUDGET_MS).toBeLessThanOrEqual(300_000);
    expect(POSTFLIGHT_DELAY_MS).toBeGreaterThanOrEqual(1000);
    expect(POSTFLIGHT_DELAY_MS).toBeLessThan(POSTFLIGHT_BUDGET_MS);

    // The property that makes it ONE constant: changing the cadence changes
    // how often it looks and not how long it looks for.
    for (const delay of [1000, 2500, 5000, 10_000]) {
      const spent = (postflightAttempts(POSTFLIGHT_BUDGET_MS, delay) - 1) * delay;
      expect(spent, `a ${delay}ms cadence moved the window`).toBe(POSTFLIGHT_BUDGET_MS);
    }
    // The first read costs no wait, so a budget of zero still buys one look.
    expect(postflightAttempts(0, 5000)).toBe(1);
  });

  test("SC-1419: the workflow passes neither test knob - so the release waits for real", () => {
    // `--budget-ms` and `--delay-ms` exist for the exhaustion case above. A
    // workflow that set them could shorten the window to nothing and the
    // bound would be back where #407 found it.
    const src = readFileSync(WORKFLOW, "utf-8");
    expect(src, "the workflow overrides the postflight budget").not.toContain("--budget-ms");
    expect(src, "the workflow overrides the postflight delay").not.toContain("--delay-ms");
  });
});

/**
 * Spawn the real script, and spawn a mutant copy with every stopping exit
 * code zeroed.
 *
 * Every negative case runs twice. The second assertion is the whole point:
 * it is the removal of the non-zero exit, performed and observed, so a case
 * that later starts passing for an unrelated reason stops being
 * indistinguishable from one that is genuinely caught.
 *
 * Both constants are mutated, not just REFUSE_EXIT (#445). An UNMEASURED
 * exit that survived the mutation would make the unconfirmed-publish case
 * below pass on a mutant that still stops the job, which is exactly the
 * "passing for an unrelated reason" this harness exists to rule out.
 */
const EXIT_DECLS = ["export const REFUSE_EXIT = 1;", "export const UNMEASURED_EXIT = 2;"];

function mutantScript(): string {
  const src = readFileSync(SCRIPT, "utf-8");

  let out = src;
  for (const decl of EXIT_DECLS) {
    const n = src.split(decl).length - 1;
    if (n !== 1) {
      throw new Error(`could not build the mutant: ${decl} appears ${n} times`);
    }
    out = out.replace(decl, decl.replace(/= \d+;$/, "= 0;"));
  }

  // The copy runs from a temp directory, so every relative specifier is
  // rewritten to an absolute path. One the rewriter cannot see would make the
  // mutant die on module resolution — a non-zero exit, which would read as
  // the mutation having been rejected on the merits.
  out = out.replace(/from "(\.\.?\/[^"]+)"/g, (_m, spec) => `from ${JSON.stringify(join(ROOT, "scripts", spec))}`);
  const leftover = out.match(/from "\.\.?\//);
  if (leftover) throw new Error("could not build the mutant: a relative import survived rewriting");

  const dir = mkdtempSync(join(tmpdir(), "rungate-relmut-"));
  scratch.push(dir);
  const path = join(dir, "release-guard.mutant.ts");
  writeFileSync(path, out);
  return path;
}

/** A project root holding just the package.json the guard reads. */
function fakeRoot(version: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-relroot-"));
  scratch.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rungate", version }));
  return dir;
}

/**
 * A git repository the soak check can read (ADR-036 row 4, #3593): a candidate
 * `v<version>-rc.1` on main, `merges` commits after it that leave the
 * workflows alone, and HEAD on a final branch holding the candidate's tree with
 * only the version rewritten. `--main-ref main` points the guard at it.
 */
const WORKFLOW_REL = ".github/workflows/ci.yml";

function soakedRoot(version: string, merges: number, ageHours = 0): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-relsoak-"));
  scratch.push(dir);
  // ADR-036 amendment 2027-01-02 (#5468): every commit and tag of the fixture is dated `ageHours` ago, so the guard's own clock can read a window.
  const when = new Date(Date.now() - ageHours * 3600_000).toISOString();
  const env = { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when };
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf-8", env });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  const tree = (v: string, extra = "") => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rungate", version: v }));
    const put = (rel: string, body: string) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    };
    put(WORKFLOW_REL, `uses: rungate@${v}\n`);
    if (extra) put(extra, "x\n");
    git("add", "-A");
  };
  git("init", "-q", "-b", "main");
  tree(`${version}-rc.1`);
  git("commit", "-q", "-m", "candidate");
  git("tag", `v${version}-rc.1`);
  for (let i = 0; i < merges; i++) {
    tree(`${version}-rc.1`, `m${i}.txt`);
    git("commit", "-q", "-m", `merge ${i}`);
  }
  git("checkout", "-q", "-b", "final", `v${version}-rc.1`);
  tree(version);
  git("commit", "-q", "-m", "final");
  return dir;
}

/**
 * A git repository for a CANDIDATE's preflight (#3988): main holds a base commit
 * A; HEAD is on branch `cand`, A plus a version bump to `version`. Then `main`
 * gains `workflowCommits` commits that change `.github/workflows/` and
 * `otherCommits` that do not. Returns the abbreviated shas of the workflow ones.
 */
function candidateRoot(version: string, workflowCommits: number, otherCommits = 0): { root: string; workflowCommits: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "rungate-relcand-"));
  scratch.push(dir);
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (rel: string, body: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  git("init", "-q", "-b", "main");
  put("package.json", JSON.stringify({ name: "rungate", version: "0.2.1" }));
  put(WORKFLOW_REL, "run: one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "cand");
  put("package.json", JSON.stringify({ name: "rungate", version }));
  git("add", "-A");
  git("commit", "-q", "-m", "bump");
  git("checkout", "-q", "main");
  const shas: string[] = [];
  for (let i = 0; i < workflowCommits; i++) {
    put(WORKFLOW_REL, `run: changed ${i}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", `workflow change ${i}`);
    shas.push(git("rev-parse", "HEAD").slice(0, 9));
  }
  for (let i = 0; i < otherCommits; i++) {
    put(`other${i}.txt`, "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", `other ${i}`);
  }
  git("checkout", "-q", "cand");
  return { root: dir, workflowCommits: shas };
}

/** A file:// registry stub, so no case below touches the network. */
function fakeRegistry(packument: unknown | null): string {
  const dir = mkdtempSync(join(tmpdir(), "rungate-relreg-"));
  scratch.push(dir);
  if (packument !== null) writeFileSync(join(dir, "rungate"), JSON.stringify(packument));
  return `file://${dir}`;
}

/** The test process's environment without the credentials the guard would read the fast-path evidence with: a case reaches GitHub only through a stub it names. */
function cleanEnv(): Record<string, string> {
  const env = { ...process.env } as Record<string, string>;
  delete env.GITHUB_TOKEN;
  delete env.GITHUB_REPOSITORY;
  delete env.GH_TOKEN;
  return env;
}

function run(script: string, args: string[]) {
  const r = spawnSync("bun", [script, ...args], { encoding: "utf-8", timeout: 120_000, env: cleanEnv() });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("#364 SC-831: every refusal travels through one exit code", () => {
  const CASES: Array<[string, string[], string]> = [
    ["no phase", ["--phase", "sideways"], "--phase must be"],
    ["an unreadable package.json", ["--phase", "preflight", "--root", "/nope/nope"],
      "could not read package.json"],
  ];

  for (const [name, args, expected] of CASES) {
    test(`refuses ${name}, and the mutant does not`, () => {
      const real = run(SCRIPT, args);
      expect(real.code, `the real script allowed ${name}`).not.toBe(0);
      expect(real.out).toContain(expected);

      const mutant = run(mutantScript(), args);
      expect(mutant.code, "zeroing REFUSE_EXIT changed nothing — the refusal has another path")
        .toBe(0);
      expect(mutant.out, "the mutant took a different branch entirely").toContain(expected);
    }, 180_000);
  }

  test("refuses a duplicate version against a stubbed registry, and the mutant does not", () => {
    const args = [
      "--phase", "preflight",
      "--root", fakeRoot("0.2.1"),
      "--registry", fakeRegistry({ versions: { "0.2.0": {}, "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ];
    const real = run(SCRIPT, args);
    expect(real.code, "the duplicate publish was allowed").not.toBe(0);
    expect(real.out).toContain("already on the registry");
    expect(run(mutantScript(), args).code).toBe(0);
  }, 180_000);

  test("SC-1652: an unconfirmed publish stops the job on its own exit code", () => {
    // `--budget-ms 0` buys one read and no wait. Without it this case would
    // spend the real POSTFLIGHT_BUDGET_MS of wall clock on every suite run.
    const args = [
      "--phase", "postflight",
      "--root", fakeRoot("0.2.2"),
      "--budget-ms", "0",
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ];
    const real = run(SCRIPT, args);
    // SC-6's decision, as a test rather than as prose: it still stops the
    // job, and it stops it through a DIFFERENT code than an established
    // refusal, so the two states are distinguishable to anything downstream.
    expect(real.code, "an unconfirmed publish reported success").toBe(2);
    expect(real.out).toContain("RELEASE UNCONFIRMED");
    expect(real.out, "it still narrates a cause it has not established")
      .not.toContain("RELEASE REFUSED");
    expect(real.out).toContain("npm view rungate@0.2.2 version");
    expect(run(mutantScript(), args).code).toBe(0);
  }, 180_000);

  test("SC-1652: a refusal and an unconfirmed reading do not share an exit code", () => {
    // Two states that exit identically are one state. The preflight refusal
    // is the established half; the postflight's exhausted budget is not.
    const refused = run(SCRIPT, [
      "--phase", "preflight",
      "--root", fakeRoot("0.2.1"),
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ]);
    const unconfirmed = run(SCRIPT, [
      "--phase", "postflight",
      "--root", fakeRoot("0.2.2"),
      "--budget-ms", "0",
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ]);
    expect(refused.code).toBe(1);
    expect(unconfirmed.code).toBe(2);
    // Both stop the job, which is the other half of the decision: a release
    // is irreversible and GitHub Actions gives a `run:` step no neutral
    // outcome, so "could not tell" cannot be allowed to read as "fine".
    expect(refused.code).not.toBe(0);
    expect(unconfirmed.code).not.toBe(0);
  }, 180_000);

  test("SC-1648: a landed publish whose dist-tag has not moved is allowed and said out loud", () => {
    const args = [
      "--phase", "postflight",
      "--root", fakeRoot("0.4.0"),
      "--registry", fakeRegistry({
        versions: { "0.3.0": {}, "0.4.0": {} },
        "dist-tags": { latest: "0.3.0" },
      }),
    ];
    const real = run(SCRIPT, args);
    expect(real.code, real.out).toBe(0);
    expect(real.out).toContain("postflight OK");
    expect(real.out).toContain("postflight note:");
    expect(real.out).toContain("not a failed publish");
  }, 180_000);

  test("allows a real release in both phases", () => {
    const root = soakedRoot("0.3.0", 3);
    const before = fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } });
    const after = fakeRegistry({ versions: { "0.2.1": {}, "0.3.0": {} }, "dist-tags": { latest: "0.3.0" } });

    const pre = run(SCRIPT, ["--phase", "preflight", "--root", root, "--main-ref", "main", "--registry", before]);
    expect(pre.code, pre.out).toBe(0);
    expect(pre.out).toContain("preflight OK");

    const post = run(SCRIPT, ["--phase", "postflight", "--root", root, "--registry", after]);
    expect(post.code, post.out).toBe(0);
    expect(post.out).toContain("postflight OK");
  }, 180_000);

  test("ADR-036 row 4: a final with too few soaking merges refuses on the refusal exit, and the mutant does not", () => {
    const args = [
      "--phase", "preflight",
      "--root", soakedRoot("0.3.0", 2),
      "--main-ref", "main",
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ];
    const real = run(SCRIPT, args);
    expect(real.code, real.out).toBe(1);
    expect(real.out).toContain("soaked 2 of 3");
    // the same root with the third merge is the positive control above; the
    // mutant reaching "preflight OK" proves the refusal travelled through REFUSE_EXIT
    const mutant = run(mutantScript(), args);
    expect(mutant.code, mutant.out).toBe(0);
    expect(mutant.out).toContain("soaked 2 of 3");
  }, 180_000);

  // ADR-036 amendment 2027-01-02 (#5468): the guard reads its own clock against the tag's git date.
  test("#5468: a candidate with 0 merges soaks on the window, and the guard says which rule passed", () => {
    const args = (root: string) => [
      "--phase", "preflight", "--root", root, "--main-ref", "main",
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ];
    const old = run(SCRIPT, args(soakedRoot("0.3.0", 0, 13)));
    expect(old.code, old.out).toBe(0);
    expect(old.out).toContain("soak: passed by the window");
    expect(old.out).not.toContain("soak: normal"); // no "3 of 3" line for merges that did not happen
    const fresh = run(SCRIPT, args(soakedRoot("0.3.0", 0, 5)));
    expect(fresh.code, fresh.out).toBe(1);
    expect(fresh.out).toContain("soaked 0 of 3");
    expect(fresh.out).toContain("of 12 h have passed");
  }, 180_000);

  test("ADR-036 row 4: a final whose tree is not the candidate's refuses", () => {
    const root = soakedRoot("0.3.0", 3);
    writeFileSync(join(root, "slipped-in.txt"), "x\n");
    spawnSync("git", ["-C", root, "add", "-A"]);
    spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "extra"]);
    const real = run(SCRIPT, [
      "--phase", "preflight", "--root", root, "--main-ref", "main",
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ]);
    expect(real.code, real.out).toBe(1);
    expect(real.out).toContain("slipped-in.txt");
  }, 180_000);

  test("ADR-036 row 4: a final read from a root git cannot read refuses, not passes", () => {
    const real = run(SCRIPT, [
      "--phase", "preflight", "--root", fakeRoot("0.3.0"),
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ]);
    expect(real.code, real.out).toBe(1);
    expect(real.out).toContain("could not read the git history");
  }, 180_000);

  test("ADR-036 row 4: a candidate is not asked for a soak", () => {
    // Up to date with main, so nothing is refused; the soak count is a final's question.
    const real = run(SCRIPT, [
      "--phase", "preflight", "--root", candidateRoot("0.3.0-rc.1", 0).root, "--main-ref", "main",
      "--registry", fakeRegistry({ versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } }),
    ]);
    expect(real.code, real.out).toBe(0);
    expect(real.out).toContain("preflight OK");
  }, 180_000);

  // ADR-036 amendment (#5256): the guard says which soak it judged, and grants the
  // review-tooling fast path only on evidence read from a local stub of GitHub's API.
  describe("#5256: the soak kind the guard judged", () => {
    const REG = { versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } };

    /** A previous final v0.2.1, a candidate v0.3.0-rc.1 changing `changed`, `merges` merges after it, and HEAD on the final. */
    function fastRoot(changed: Record<string, string>, merges = 1): string {
      const dir = mkdtempSync(join(tmpdir(), "rungate-relfast-"));
      scratch.push(dir);
      const git = (...args: string[]) => {
        const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf-8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      };
      const put = (v: string, files: Record<string, string>) => {
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "rungate", version: v }));
        mkdirSync(join(dir, ".github/workflows"), { recursive: true });
        writeFileSync(join(dir, WORKFLOW_REL), `uses: rungate@${v}\n`);
        for (const [rel, body] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, rel)), { recursive: true });
          writeFileSync(join(dir, rel), body);
        }
        git("add", "-A");
      };
      git("init", "-q", "-b", "main");
      put("0.2.1", { "lib/ai-review-a.ts": "export const a = 1;\n" });
      git("commit", "-q", "-m", "previous final");
      git("tag", "v0.2.1");
      put("0.3.0-rc.1", changed);
      git("commit", "-q", "-m", "candidate");
      git("tag", "v0.3.0-rc.1");
      for (let i = 0; i < merges; i++) {
        put("0.3.0-rc.1", { [`m${i}.txt`]: "x\n" });
        git("commit", "-q", "-m", `merge ${i}`);
      }
      git("checkout", "-q", "-b", "final", "v0.3.0-rc.1");
      put("0.3.0", {});
      git("commit", "-q", "-m", "final");
      return dir;
    }

    /** The guard run asynchronously, so a stub server in this process can answer it. */
    async function guard(root: string, env: Record<string, string>, api?: string) {
      const p = Bun.spawn(
        ["bun", SCRIPT, "--phase", "preflight", "--root", root, "--main-ref", "main",
          "--registry", fakeRegistry(REG), ...(api ? ["--github-api", api] : [])],
        { env: { ...cleanEnv(), ...env }, stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, out: out + err };
    }

    /** A local stand-in for the three GitHub reads; `calls` records what the guard asked. */
    function stubApi(over: { review?: string; control?: string; labels?: string[] } = {}) {
      const calls: string[] = [];
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          calls.push(`${url.pathname}${url.search}`);
          const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
          if (url.pathname.endsWith("/pulls")) {
            const sha = url.pathname.split("/")[5];
            return json([{ merge_commit_sha: sha, head: { sha: "f".repeat(40) }, labels: (over.labels ?? []).map((name) => ({ name })) }]);
          }
          if (url.pathname.endsWith("/annotations")) return json([]);
          if (url.pathname.includes("/compare/")) {
            // The pull request was cut from the candidate itself: the merge base is the candidate, nothing differs.
            const candidate = decodeURIComponent(url.pathname.split("/compare/")[1]).split("...")[0];
            return json({ merge_base_commit: { sha: candidate }, files: [] });
          }
          const name = url.searchParams.get("check_name");
          const conclusion = name === "ai-review-control" ? over.control ?? "success" : over.review ?? "success";
          return json({
            total_count: 1,
            check_runs: [{ name, id: 4242, head_sha: "f".repeat(40), app: { slug: "github-actions" }, status: "completed", conclusion, started_at: "2026-12-26T10:00:00Z" }],
          });
        },
      });
      return { api: `http://127.0.0.1:${server.port}`, calls, stop: () => server.stop(true) };
    }

    const SCOPE = { "lib/ai-review-a.ts": "export const a = 2;\n" };
    const ENV = { GITHUB_TOKEN: "stub-token", GITHUB_REPOSITORY: "owner/repo" };

    test("a normal release prints the normal line and needs three", async () => {
      const real = await guard(soakedRoot("0.3.0", 3), {});
      expect(real.code, real.out).toBe(0);
      expect(real.out).toContain("soak: normal (3 of 3; no previous final tag");
    }, 180_000);

    test("a review-tooling release with the evidence passes at one merge and says so", async () => {
      const stub = stubApi();
      try {
        const real = await guard(fastRoot(SCOPE, 1), ENV, stub.api);
        expect(real.code, real.out).toBe(0);
        expect(real.out).toContain("soak: review-tooling fast path (1 of 1)");
        expect(stub.calls.some((c) => c.includes("check_name=ai-review-control"))).toBe(true);
      } finally {
        stub.stop();
      }
    }, 180_000);

    test.each([
      ["a skipped review", { review: "skipped" }],
      ["an override label", { labels: ["ai-review-override"] }],
      ["a red control run", { control: "failure" }],
    ])("%s: the same release needs three, and refuses on the refusal exit", async (_n, over) => {
      const stub = stubApi(over);
      try {
        const real = await guard(fastRoot(SCOPE, 1), ENV, stub.api);
        expect(real.code, real.out).toBe(1);
        expect(real.out).toContain("soaked 1 of 3");
      } finally {
        stub.stop();
      }
    }, 180_000);

    test("with no token the guard has no reader, and the in-scope release needs three; it reaches nothing", async () => {
      const real = await guard(fastRoot(SCOPE, 1), {});
      expect(real.code, real.out).toBe(1);
      expect(real.out).toContain("soaked 1 of 3");
    }, 180_000);

    test("an out-of-scope path needs three though the evidence is perfect, and asks the stub nothing", async () => {
      const stub = stubApi();
      try {
        const real = await guard(fastRoot({ ...SCOPE, "lib/other.ts": "export {};\n" }, 1), ENV, stub.api);
        expect(real.code, real.out).toBe(1);
        expect(real.out).toContain("soaked 1 of 3");
        expect(stub.calls).toEqual([]);
      } finally {
        stub.stop();
      }
    }, 180_000);

    test("the workflow reads the evidence with the job's own token and redirects nothing", () => {
      const src = readFileSync(WORKFLOW, "utf-8");
      const step = src.slice(src.indexOf("- name: Preflight"), src.indexOf("# The published artifact"));
      expect(step).toContain("GITHUB_TOKEN: ${{ github.token }}");
      expect(step).toContain("GITHUB_REPOSITORY: ${{ github.repository }}");
      expect(src).not.toContain("--github-api");
      const lines = src.split("\n").map((l) => l.trim());
      expect(lines).toContain("checks: read");
      expect(lines).toContain("pull-requests: read");
    });
  });

  // #3988: a candidate cut from a base older than main's latest workflow change
  // publishes fine and then its soak freezes at 0 (0.8.60-rc.0, #3976).
  describe("#3988 SC-831: a candidate whose base is behind main's workflows refuses", () => {
    const REG = { versions: { "0.2.1": {} }, "dist-tags": { latest: "0.2.1" } };
    const argsFor = (root: string) => [
      "--phase", "preflight", "--root", root, "--main-ref", "main", "--registry", fakeRegistry(REG),
    ];

    test("main gained a workflow commit after the candidate's base: refuses naming it, and the mutant does not", () => {
      const { root, workflowCommits } = candidateRoot("0.3.0-rc.1", 1);
      expect(workflowCommits).toHaveLength(1);
      const real = run(SCRIPT, argsFor(root));
      expect(real.code, real.out).toBe(1);
      expect(real.out).toContain(workflowCommits[0]);
      expect(real.out).toContain("soak would freeze at 0");
      // the mutant reaching "preflight OK" proves the refusal travelled through REFUSE_EXIT
      const mutant = run(mutantScript(), argsFor(root));
      expect(mutant.code, mutant.out).toBe(0);
      expect(mutant.out).toContain(workflowCommits[0]);
    }, 180_000);

    test("every workflow commit in base..main is named", () => {
      const { root, workflowCommits } = candidateRoot("0.3.0-rc.1", 2);
      const real = run(SCRIPT, argsFor(root));
      expect(real.code, real.out).toBe(1);
      for (const c of workflowCommits) expect(real.out).toContain(c);
    }, 180_000);

    test("main commits that leave the workflows alone do not refuse", () => {
      const { root } = candidateRoot("0.3.0-rc.1", 0, 3);
      const real = run(SCRIPT, argsFor(root));
      expect(real.code, real.out).toBe(0);
    }, 180_000);

    test("the same candidate, brought up to date with main, passes", () => {
      const { root } = candidateRoot("0.3.0-rc.1", 1);
      const rb = spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "rebase", "main"], { encoding: "utf-8" });
      expect(rb.status, rb.stderr).toBe(0);
      const real = run(SCRIPT, argsFor(root));
      expect(real.code, real.out).toBe(0);
      expect(real.out).toContain("preflight OK");
    }, 180_000);

    test("a prerelease read from a root git cannot read refuses, not passes", () => {
      const real = run(SCRIPT, [
        "--phase", "preflight", "--root", fakeRoot("0.3.0-rc.1"), "--main-ref", "main",
        "--registry", fakeRegistry(REG),
      ]);
      expect(real.code, real.out).toBe(1);
      expect(real.out).toContain("could not read the git history to check the candidate's base");
    }, 180_000);

    test("a final is unchanged: a stale-base question is not asked of it", () => {
      // The final forks from the candidate tag, and main then changes its workflows
      // AFTER the three soaking merges: the soak still passes on its own terms, and
      // a stale-base check wrongly run on a final would refuse here.
      const root = soakedRoot("0.3.0", 3);
      const g = (...a: string[]) => {
        const r = spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf-8" });
        expect(r.status, `git ${a.join(" ")}: ${r.stderr}`).toBe(0);
      };
      g("checkout", "-q", "main");
      writeFileSync(join(root, WORKFLOW_REL), "uses: changed-after-soak\n");
      g("add", "-A");
      g("commit", "-q", "-m", "workflow change after the soak");
      g("checkout", "-q", "final");
      const real = run(SCRIPT, [
        "--phase", "preflight", "--root", root, "--main-ref", "main",
        "--registry", fakeRegistry(REG),
      ]);
      expect(real.code, real.out).toBe(0);
      expect(real.out).toContain("preflight OK");
      expect(real.out).not.toContain("soak would freeze at 0");
    }, 180_000);

    test("only commits that touched the workflows are named", () => {
      const { root, workflowCommits } = candidateRoot("0.3.0-rc.1", 1, 2);
      const real = run(SCRIPT, argsFor(root));
      expect(real.code, real.out).toBe(1);
      expect(real.out).toContain(workflowCommits[0]);
      expect(real.out).toContain("workflow change 0");
      expect(real.out).not.toContain("other 0");
      expect(real.out).not.toContain("other 1");
    }, 180_000);

    test("the decider: equal trees allow, unequal trees refuse naming each commit, unreadable input refuses", () => {
      expect(staleBaseRefusal("aaa", "aaa", "origin/main", [])).toBeNull();
      const no = staleBaseRefusal("aaa", "bbb", "origin/main", ["9ea8c031b PR #3978", "1234567 other"]);
      expect(no).toContain("9ea8c031b");
      expect(no).toContain("1234567");
      expect(no).toContain("soak would freeze at 0");
      // trees differ but no commit is named: the history is inconsistent, which is a refusal, not a pass
      expect(staleBaseRefusal("aaa", "bbb", "origin/main", [])).not.toBeNull();
    });
  });

  test("an unreachable registry refuses rather than reporting a clean reading", () => {
    const args = [
      "--phase", "preflight",
      "--root", fakeRoot("0.2.1"),
      "--registry", fakeRegistry(null), // the packument file is absent
    ];
    const real = run(SCRIPT, args);
    expect(real.code, "a release gate that could not look reported no problems").not.toBe(0);
    expect(real.out).toContain("could not read the registry");
  }, 180_000);

  test("the mutant builder aborts rather than passing quietly when its target moves", () => {
    // The property that makes every assertion above mean something. A harness
    // that silently no-ops when the constant is renamed is the decorative
    // check this whole rule is about.
    const original = readFileSync(SCRIPT, "utf-8");
    for (const decl of EXIT_DECLS) {
      expect(original.split(decl).length - 1,
        `${decl} must appear exactly once, or a stop could bypass the mutation`,
      ).toBe(1);
    }
    expect(/process\.exit\((?!REFUSE_EXIT|UNMEASURED_EXIT)/.test(original),
      "a literal process.exit() would slip past the mutation",
    ).toBe(false);
    // Every exit the script can take is one of the two, and they differ.
    // A second constant that happened to equal the first would make the
    // SC-1652 pair above indistinguishable while both tests stayed green.
    const codes = EXIT_DECLS.map(d => Number(d.match(/= (\d+);$/)![1]));
    expect(new Set(codes).size, "two stopping states share one exit code").toBe(codes.length);
    expect(codes.every(c => c !== 0), "a stopping state exits zero").toBe(true);
  });
});

/**
 * The workflow's executable content, with YAML comments removed.
 *
 * Every check below is about what the job DOES, and a comment is not a step.
 * Four of them shipped red on the first run for exactly that reason: the
 * header comment says "do not add `continue-on-error`" and "do not guard
 * `npm publish` behind a condition", so the detectors found their own
 * documentation and reported the thing it warns against.
 *
 * `.claude/rules/checks-must-be-able-to-fail.md` is wary of this — "a
 * detector that first strips comments is a detector whose view of the input
 * can silently shrink" — and the mitigation it asks for is to assert the
 * boundary rather than to trust it. `the comment stripper keeps steps and
 * drops prose` below is that assertion, in both directions.
 */
export function workflowSteps(src: string): string {
  return src
    .split("\n")
    .filter(line => !/^\s*#/.test(line))
    .map(line => line.replace(/\s+#.*$/, ""))
    .join("\n");
}

describe("#364 SC-832: the pipeline cannot report a release it did not make", () => {
  const wf = () => workflowSteps(readFileSync(WORKFLOW, "utf-8"));
  const stepIndex = (src: string, needle: string) => src.indexOf(needle);

  test("the comment stripper keeps steps and drops prose", () => {
    // The direction that matters: a real step must still be seen.
    expect(workflowSteps("jobs:\n  a:\n    steps:\n      - run: npm publish\n"))
      .toContain("npm publish");
    expect(workflowSteps("      - run: x\n        continue-on-error: true\n"))
      .toContain("continue-on-error");
    // ...and the direction that caused the false positives.
    expect(workflowSteps("# do not add continue-on-error\n- run: x\n"))
      .not.toContain("continue-on-error");
    expect(workflowSteps("  id-token: write # npm provenance\n")).not.toContain("provenance");
    expect(workflowSteps("  id-token: write # npm provenance\n")).toContain("id-token: write");
  });

  test("the workflow exists and fires on version tags", () => {
    expect(wf()).toMatch(/on:\s*\n\s*push:\s*\n\s*tags:\s*\n\s*-\s*"v\*"/);
  });

  test("both guard phases are invoked, in the only order that works", () => {
    const src = wf();
    const pre = stepIndex(src, "--phase preflight");
    const publish = stepIndex(src, "npm publish");
    const post = stepIndex(src, "--phase postflight");
    expect(pre, "nothing calls the preflight guard").toBeGreaterThan(-1);
    expect(publish, "the workflow never publishes").toBeGreaterThan(-1);
    expect(post, "nothing calls the postflight guard").toBeGreaterThan(-1);
    expect(pre, "preflight runs after the publish it is supposed to gate").toBeLessThan(publish);
    expect(post, "postflight runs before the publish it is supposed to confirm")
      .toBeGreaterThan(publish);
  });

  test("the suite runs before the artifact ships", () => {
    const src = wf();
    expect(stepIndex(src, "\n      - run: bun test"),
      "the published artifact is never tested",
    ).toBeGreaterThan(-1);
    expect(stepIndex(src, "\n      - run: bun test")).toBeLessThan(stepIndex(src, "npm publish"));
  });

  test("the comparison base the ratchets need is fetched before the suite runs", () => {
    /**
     * The v0.3.0 release job failed here, and the guards were right.
     *
     * This workflow checks out a TAG. A tag checkout is shallow and carries
     * no branches, so `origin/main` does not exist in it — and two checks in
     * the suite measure against that ref: the conformity allowlist ratchet
     * (#302) and the project-state currency check. Both refuse an unreadable
     * base rather than reading it as clean, which is exactly right and is
     * why the release stopped instead of shipping on an unmeasured ratchet.
     *
     * Asserted rather than left to the comment that explains it, because the
     * failure mode is silent in the direction that matters: delete the fetch
     * and the next release fails at `bun test` with two refusals that read
     * as a code defect rather than a missing ref, which is how half an hour
     * goes into the wrong file.
     */
    const src = wf();
    const fetch = stepIndex(src, "refs/heads/main:refs/remotes/origin/main");
    // No comma in this message on purpose: it is SC-1415's assertion token,
    // and the conformity parser splits a token list on commas.
    expect(fetch, "nothing fetches origin/main so the ratchets cannot read their base")
      .toBeGreaterThan(-1);
    expect(fetch, "the base is fetched after the suite that needs it")
      .toBeLessThan(stepIndex(src, "\n      - run: bun test"));
  });

  test("the checkout carries full history, in the release and in its rehearsal", () => {
    /**
     * 2026-12-03, step 4b of the 0.8.54 release: CRC-M3's IO-16 reads
     * UNMEASURED ("the clone is shallow") on a depth-1 checkout, and the
     * `git fetch` that follows does not deepen it. release.yml checks out
     * the tag the same way, so it would have spent the version at `bun test`.
     * Removing `fetch-depth: 0` from either file makes this fail.
     */
    for (const file of [WORKFLOW, REHEARSAL]) {
      const src = workflowSteps(readFileSync(file, "utf-8"));
      expect(src, `${file} checks out a shallow clone`)
        .toMatch(/uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+fetch-depth: 0\n/);
      expect(src, `${file} deepens or shortens the clone after checkout`)
        .not.toMatch(/git fetch(?:[^\n]|\\\n)*--(?:depth|shallow-since|shallow-exclude)\b/);
    }
  });

  test("every workflow that runs the suite checks out full history", () => {
    // The property, not two files: any workflow that runs the suite on a
    // depth-1 clone reads CRC-M3 IO-16 UNMEASURED (suite-flake.yml did, #3568).
    const wfDir = join(ROOT, ".github", "workflows");
    const runners = readdirSync(wfDir).filter((f) => f.endsWith(".yml"))
      .filter((f) => /bun test|suite-flake-run|agent-test/.test(readFileSync(join(wfDir, f), "utf-8")));
    expect(runners, "the scan found the release workflows").toEqual(expect.arrayContaining(["release.yml", "release-rehearsal.yml", "suite-flake.yml"]));
    for (const f of runners) {
      const src = readFileSync(join(wfDir, f), "utf-8");
      expect(src, `${f} has a checkout step`).toMatch(/uses: actions\/checkout@/);
      expect(src, `${f} checks out a depth-1 clone`)
        .not.toMatch(/uses: actions\/checkout@[^\n]*\n(?!\s+with:\n(?:\s+#[^\n]*\n)*\s+fetch-depth: 0\b)/);
    }
  });

  test("the release does not tolerate a failed fetch the way CI does", () => {
    // ci.yml appends `|| echo WARN` to the same fetch, and that is right
    // there: a PR that cannot reach main should report UNMEASURED and move
    // on. A release is irreversible, so "could not measure" has to stop the
    // pipeline where it happened rather than three steps later. Without
    // this, copying CI's line over would reintroduce a fail-open into the
    // one pipeline that cannot afford one.
    const line = wf()
      .split("\n")
      .find(l => l.includes("refs/remotes/origin/main"));
    expect(line, "the fetch step vanished").toBeDefined();
    expect(line, "the release tolerates an unfetchable base").not.toContain("||");
  });

  test("no step may swallow its own failure", () => {
    // The named failure mode, as a check. `continue-on-error` on the publish
    // step or on either guard turns this file back into a job that reports a
    // release it never made.
    expect(wf()).not.toContain("continue-on-error");
  });

  test("the publish step is not behind a condition", () => {
    // A `if:` that stopped matching is the quietest way for this pipeline to
    // do nothing: the job is green and the tag exists. Postflight would catch
    // it, but it should not be reachable in the first place.
    const src = wf();
    const publishStep = src.slice(src.indexOf("- name: Publish"), src.indexOf("- name: Postflight"));
    expect(publishStep, "the publish step is conditional").not.toMatch(/^\s+if:/m);
  });

  test("the guard is not pointed somewhere other than npm", () => {
    // `--registry` exists for the tests above. If the workflow ever passes
    // it, the release gate is measuring a registry nobody installs from.
    expect(wf(), "the release guard was redirected away from npm").not.toContain("--registry");
  });

  test("every action is pinned to a commit SHA, not a movable tag", () => {
    // This job holds NPM_TOKEN and `id-token: write`. A tag is the action
    // publisher's to repoint at any time, so `@v2` in a credential-bearing
    // job is a supply-chain path to both. Scoping the token to the publish
    // step does not help — an earlier step shares the workspace and can
    // poison what the later one runs.
    const uses = wf().split("\n").filter(l => /^\s*-?\s*uses:/.test(l));
    expect(uses.length, "the workflow uses no actions at all").toBeGreaterThan(0);
    for (const line of uses) {
      const ref = line.split("uses:")[1].trim();
      expect(ref, `not pinned to a SHA: ${ref}`).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  test("the publish authenticates by OIDC and carries no token", () => {
    /**
     * This replaces an assertion that `--provenance` is passed, and the
     * swap is the whole of the change (#364).
     *
     * A granular token with "Bypass 2FA" could have published 0.3.0 today.
     * npm removes direct publishing by token in January 2027, so that route
     * had a three-month life and a rotation deadline attached. OIDC has no
     * secret to leak, rotate or expire — and under it provenance is produced
     * automatically, so the flag the old assertion demanded is no longer the
     * thing that makes provenance happen. Keeping that assertion would have
     * pinned the file to a mechanism it had stopped using.
     *
     * `id-token: write` is still asserted, and now matters MORE: it was the
     * provenance permission and it is now the credential itself.
     */
    const src = wf();
    expect(src, "OIDC publishing needs id-token: write or there is no credential at all")
      .toMatch(/id-token:\s*write/);
    expect(
      workflowSteps(src),
      "NODE_AUTH_TOKEN is back — npm prefers a token over OIDC when both are " +
        "present, which silently reinstates the January 2027 deadline",
    ).not.toContain("NODE_AUTH_TOKEN");
    expect(workflowSteps(src), "the workflow reads an npm token secret again")
      .not.toContain("NPM_TOKEN");
  });

  test("npm is raised above the floor OIDC needs, before the publish", () => {
    /**
     * `setup-node` with node 22 ships npm 10.x and OIDC needs 11.5.1. This
     * is asserted rather than left to the upgrade step existing, because an
     * npm too old to speak OIDC does not say so: it looks for a token, finds
     * none, and reports an auth failure that reads like a missing secret.
     * That is a check whose absence costs an hour in the wrong file.
     */
    const src = wf();
    const upgrade = stepIndex(src, "npm install -g npm@");
    expect(upgrade, "nothing raises npm above the version OIDC requires").toBeGreaterThan(-1);
    expect(upgrade, "npm is upgraded after the publish that needed it")
      .toBeLessThan(stepIndex(src, "npm publish"));
    expect(src, "the floor is not checked, so a failed upgrade is invisible").toContain(`floor="11.21.0"`);
  });

  test("nothing mutable is installed into the job that can publish", () => {
    /**
     * Raised by the commit security review, and the first draft of the OIDC
     * change was guilty of it: `npm install -g npm@latest`.
     *
     * This file's header argues that every `uses:` must be a SHA because the
     * job holds a credential and a movable tag is the publisher's to repoint.
     * That argument does not stop at actions. A package manager fetched at
     * job time is the same exposure by a different route — pinning the
     * action to a SHA and then asking it for whatever shipped this morning
     * closes the front door and leaves the window open.
     *
     * Under OIDC it is sharper than it was under a token: there is no secret
     * to steal, but anything running in this job can ask for a credential
     * that publishes the package.
     */
    const steps = workflowSteps(wf());
    expect(steps, "npm is installed at a mutable tag").not.toMatch(/npm@(latest|next|\*)/);
    expect(steps, "bun is resolved to whatever shipped today")
      .not.toMatch(/bun-version:\s*["']?(latest|canary)/);

    // Positive control: the pins must actually be versions, or a step that
    // stopped installing anything would satisfy both refusals above.
    expect(steps, "no pinned npm version to check").toMatch(/npm@\d+\.\d+\.\d+/);

    // The bun pin moved out of this file in #622: four workflows spelled the
    // runtime three ways, so the version is declared once and every
    // setup-bun step points at the declaration. That is no weaker a pin — the
    // file is in the repository, so a tag resolves it to exactly one version
    // — but the positive control has to follow it, or "this job pins bun"
    // would be satisfied by a pointer at a file that says `latest` or at no
    // file at all.
    expect(steps, "no bun declaration to check").toContain(`bun-version-file: "${BUN_VERSION_FILE}"`);
    const declared = declaredBunVersion(ROOT);
    expect(declared.source, declared.reason).toBe("bun-version-file");
    expect(isPinnedBunVersion(declared.version), `the declaration says ${declared.version}`).toBe(true);
  });

  test("id-token: write is granted to the job, not to the whole workflow", () => {
    /**
     * Also from the security review. A workflow-level grant applies to every
     * job the file ever grows, and under OIDC `id-token: write` is not
     * "allow provenance signing" any more — it IS the credential that
     * publishes the package. A changelog or notification job added later
     * would silently inherit the ability to publish.
     */
    const src = wf();
    const lines = src.split("\n");
    const idToken = lines.findIndex(l => /^\s+id-token:\s*write/.test(l));
    expect(idToken, "nothing grants the OIDC credential at all").toBeGreaterThan(-1);

    // A job-level block is indented under `jobs:`; a workflow-level one sits
    // at column 0. Measuring the indentation is what tells them apart.
    const indent = lines[idToken].match(/^(\s*)/)![1].length;
    expect(indent, "id-token: write is granted workflow-wide rather than to the publishing job")
      .toBeGreaterThan(2);
    expect(src, "the workflow default is no longer read-only").toMatch(
      /^permissions:\n  contents: read\n\n/m,
    );
  });

  test("package.json names the repository OIDC matches against", () => {
    // The registry matches the OIDC claim against `repository.url`, and the
    // field was absent entirely — a publish-time failure with no local
    // symptom. Asserted here rather than in a packaging test because it is
    // the release that depends on it.
    //
    // The expected repository is the one the project DECLARES, not a literal.
    // npm matches the OIDC `repository` claim — which GitHub derives from the
    // repository's CURRENT name — against this field, so a rename invalidates
    // a literal here with no local symptom until a publish fails. It did
    // exactly that on 2026-10-28 (`hornjason/pai-harness` ->
    // `hornjason/rungate`). The two sides stay independent: the manifest on
    // one, `.claude/rungate/config.json` on the other.
    const declared = loadRungateConfig(ROOT).repo ?? "";
    expect(declared, "the project declares no `repo` to match the claim against")
      .toMatch(/\S\/\S/);
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
    expect(pkg.repository?.url, "no repository.url — OIDC cannot match the claim").toBeTruthy();
    expect(pkg.repository.url).toContain(`github.com/${declared}`);
  });

  test("the tag never reaches a shell as interpolated text", () => {
    // A tag name is attacker-shaped: git permits quotes and semicolons in
    // one. `${{ github.ref_name }}` inside a run: script is the workflow
    // injection GitHub's own guidance opens with.
    // Every `${{ github.* }}` in the file must be an `env:` assignment. A
    // run: line, or a line inside a `run: |` block, does not match the
    // assignment shape and is therefore caught.
    const ENV_ASSIGNMENT = /^\s*[A-Za-z_][A-Za-z0-9_]*:\s*\$\{\{\s*github\.[A-Za-z_.]+\s*\}\}\s*$/;
    const uses = wf().split("\n").filter(l => l.includes("${{ github."));
    expect(uses.length, "the tag is never read at all").toBeGreaterThan(0);
    for (const line of uses) {
      expect(ENV_ASSIGNMENT.test(line), `a github context reaches a shell: ${line.trim()}`)
        .toBe(true);
    }
    expect(wf(), "the tag should arrive through env:")
      .toMatch(/RELEASE_TAG:\s*\$\{\{\s*github\.ref_name\s*\}\}/);
  });

  test("the scaffold does not own this file, so it survives a re-scaffold", () => {
    // createCiWorkflows regenerates ci.yml, gates.yml, ai-review.yml and
    // ai-review-unmeasured.yml BY NAME. If that ever becomes a directory-wide
    // write, this file disappears and the release pipeline goes with it.
    //
    // #630 added the third entry, #1488 the fourth, #2046 the fifth
    // (adr-accepted.yml, ADR-014 row 3), #2045 the sixth (closing-references.yml,
    // ADR-014 row 2), #2047 the seventh (board-ready.yml, ADR-014 row 4), #2166 the eighth
    // (board-intake.yml, the same row), #2233 the ninth (intake.yml), #2305 the tenth
    // (specs-placed.yml), #2342 the eleventh (consumer-intake.yml, ADR-020
    // Decision 2), #1046 the next (ci-reading.yml). The tuple is asserted as
    // a literal rather than by counting entries, because a count is satisfied
    // by any four names — and the thing this guards against is the set
    // growing into a directory, which a count cannot see. The fourth name is
    // spelled rather than read from `AI_REVIEW_UNMEASURED_WORKFLOW_FILE` for
    // the same reason the first three are: a name behind an import is a name
    // this assertion cannot see.
    const steps = readFileSync(join(ROOT, "lib", "scaffold", "steps.ts"), "utf-8");
    expect(steps).toContain(
      `[["ci.yml", ciYml], ["gates.yml", gatesYml], ["ai-review.yml", aiReviewYml], ["ai-review-unmeasured.yml", aiReviewUnmeasuredYml], ["adr-accepted.yml", adrAcceptedYml], ["closing-references.yml", closingReferencesYml], ["board-ready.yml", boardReadyYml], ["board-intake.yml", boardIntakeYml], ["intake.yml", intakeYml], ["specs-placed.yml", specsPlacedYml], ["consumer-intake.yml", consumerIntakeYml], ["criterion-label.yml", criterionLabelYml], ["board-flow.yml", boardFlowYml], ["ci-reading.yml", ciReadingYml]] as const`,
    );
    expect(steps, "the scaffold writes release.yml — it is no longer caller-owned")
      .not.toContain("release.yml");
  });
});

/**
 * #472 — the postflight's budget was a guess against an asynchronous pipeline
 * that announces itself.
 *
 * Three consecutive releases published successfully and were reported as
 * failures: 0.3.0, 0.4.0, 0.4.1. #407 widened the budget; #445 fixed the
 * wording. Both left the mechanism alone — a blind poll of an eventually
 * consistent document. 0.4.1 missed by 48 seconds:
 *
 * | Event | Time (UTC) |
 * |---|---|
 * | `npm publish` returns `+ rungate@0.4.1` | 12:41:09 |
 * | postflight gives up, 25 reads over 120s | 12:43:10 |
 * | the registry serves 0.4.1 | 12:43:58 |
 *
 * Raising the budget to 180s catches that one and says nothing about the
 * next, which is the objection #445 raised against the budget it replaced.
 *
 * The evidence was already on the page. npm prints `+ rungate@0.4.1` — a
 * receipt written synchronously at publish time — and in the same output
 * says the packument will lag. The fix reads the receipt.
 *
 * **Two deciders, each with an input only it can reach.** The receipt is the
 * only thing that sees a publish npm never accepted while the registry still
 * serves an older version; the packument is the only thing that sees a
 * receipt for a version that never landed. The cases below are written as
 * pairs for exactly that reason.
 *
 * What was broken to prove it, run and counted rather than asserted, over
 * `test/release-guard.test.ts` (69 tests):
 *
 * | Mutation | Red | Predicted |
 * |---|---|---|
 * | `receipt` nulled on entry to `postflightDecision` — #472 restored | 5 | 5 |
 * | the PROPAGATION PENDING branch removed | 1 | 1 |
 * | the registry consulted BEFORE the receipt | 3 | 1 |
 * | the receipt regex unanchored from the start of a line | 1 | 1 |
 * | an unreadable `--publish-log` swallowed instead of refused | 1 | 1 |
 * | `propagationWarned` dropped from the waiver condition | 1 | 1 |
 * | the ANSI strip removed from the receipt parser | 1 | 1 |
 *
 * None is left in the tree; all were run and reverted. The last two rows are
 * the security review's findings on the first commit, and the first row rose
 * from 4 to 5 because one more case now exercises the receipt path.
 *
 * The ordering row is an impure mutation and the extra two reds are
 * collateral, not coverage: it was performed by returning early with the
 * message `"early"`, which also destroys the two cases that assert what a
 * confirmed release SAYS. The ordering property itself is held by exactly
 * one case — `no receipt refuses EVEN WHEN the registry serves the version`
 * — which is the predicted number. Recorded rather than quietly rounded,
 * because a row whose count comes from the wrong cases is how a mutation
 * battery starts certifying itself.
 */
describe("#472: the publish receipt answers what the packument cannot", () => {
  /** A captured publish log on disk, as the workflow's `tee` would leave it. */
  const publishLog = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "rungate-relog-"));
    scratch.push(dir);
    const path = join(dir, "publish.log");
    writeFileSync(path, body);
    return path;
  };

  /** The verbatim tail of the v0.4.1 publish step. */
  const REAL_OUTPUT = [
    "npm notice 📦  rungate@0.4.1",
    "npm notice name:          rungate",
    "npm notice version:       0.4.1",
    "npm notice publish Signed provenance statement with source and build information from GitHub Actions",
    "npm notice publish Provenance statement published to transparency log: https://search.sigstore.dev/?logIndex=3279500809",
    "npm notice Your package is being processed and may take a few minutes to become available.",
    "+ rungate@0.4.1",
  ].join("\n");

  const STALE = { versions: { "0.4.0": {} }, "dist-tags": { latest: "0.4.0" } };
  const SERVED = { versions: { "0.4.0": {}, "0.4.1": {} }, "dist-tags": { latest: "0.4.1" } };

  const postflight = (version: string, packument: unknown, extra: string[] = []) => [
    "--phase", "postflight",
    "--root", fakeRoot(version),
    "--budget-ms", "0",
    "--registry", fakeRegistry(packument),
    ...extra,
  ];

  test("the receipt is read out of real npm output, and prose is not mistaken for it", () => {
    const got = parsePublishReceipt("rungate", REAL_OUTPUT);
    expect(got.version).toBe("0.4.1");
    expect(got.propagationWarned, "npm's own lag warning was not noticed").toBe(true);

    // The `npm notice` lines name the package and version repeatedly. Only a
    // line that STARTS with `+ ` is the receipt; a detector that matched
    // anywhere would read a failed publish's notices as a success.
    const noticesOnly = REAL_OUTPUT.split("\n").filter(l => !l.startsWith("+ ")).join("\n");
    expect(noticesOnly, "the fixture lost the lines that make this a real test")
      .toContain("rungate");
    expect(parsePublishReceipt("rungate", noticesOnly).version).toBeNull();
    expect(parsePublishReceipt("rungate", "").version).toBeNull();
    expect(parsePublishReceipt("rungate", "").bytes).toBe(0);

    // A scoped name carries regex metacharacters, and an unescaped `/` or `.`
    // would make the pattern match the wrong package.
    expect(parsePublishReceipt("@acme/pkg.js", "+ @acme/pkg.js@1.0.0").version).toBe("1.0.0");
    expect(parsePublishReceipt("@acme/pkg.js", "+ @acmeXpkgYjs@1.0.0").version).toBeNull();
  });

  test("THE 0.4.1 CASE: a receipt turns an exhausted budget into a pass", () => {
    // The exact reading that failed three releases: npm accepted the publish,
    // the packument had not caught up. The job now passes, and says loudly
    // that it is standing on the receipt rather than on a registry read.
    const real = run(SCRIPT, postflight("0.4.1", STALE, ["--publish-log", publishLog(REAL_OUTPUT)]));
    expect(real.code, "a published release was still reported as a failure").toBe(0);
    expect(real.out).toContain("PROPAGATION PENDING");
    expect(real.out, "a fail-open that does not announce itself").toContain(
      "NOT a confirmed read of the registry",
    );
    expect(real.out).toContain("npm view rungate@0.4.1 version");
  }, 180_000);

  test("WITHOUT the receipt the same reading still stops the job", () => {
    // The pair for the case above, and the thing that keeps this able to
    // fail: delete `--publish-log` from the workflow and the guard is back to
    // #445's behaviour exactly. The two runs differ in ONE argument.
    const real = run(SCRIPT, postflight("0.4.1", STALE));
    expect(real.code, "an unconfirmed publish reported success").toBe(2);
    expect(real.out).toContain("RELEASE UNCONFIRMED");
  }, 180_000);

  test("a publish step that produced no receipt is REFUSED, and the mutant is not", () => {
    // The thing the postflight exists for: a skipped `if:`, a swallowed
    // error, a duplicate npm rejected. All three leave output with no `+`
    // line, and all three are now an ESTABLISHED failure rather than an
    // ambiguous one — exit 1, not exit 2.
    const args = postflight("0.4.1", STALE, [
      "--publish-log",
      publishLog("npm error code E403\nnpm error 403 Forbidden - PUT https://registry.npmjs.org/rungate"),
    ]);
    const real = run(SCRIPT, args);
    expect(real.code, "a publish that never happened was not refused").toBe(1);
    expect(real.out).toContain("RELEASE REFUSED");
    expect(real.out).toContain("produced no receipt");
    expect(run(mutantScript(), args).code, "the refusal has a second exit path").toBe(0);
  }, 180_000);

  test("no receipt refuses EVEN WHEN the registry serves the version", () => {
    // The input only the receipt can reach, and the reason it is checked
    // before the registry. A version the registry already serves — published
    // last month — makes the packument read clean over a publish step that
    // did nothing today. That is #364's whole failure mode, and the poll
    // cannot see it.
    const real = run(SCRIPT, postflight("0.4.1", SERVED, ["--publish-log", publishLog("npm error E403")]));
    expect(real.code, "a no-op publish passed because the version was already there").toBe(1);
    expect(real.out).toContain("produced no receipt");
  }, 180_000);

  test("a receipt for the wrong version is refused", () => {
    const real = run(SCRIPT, postflight("0.4.1", STALE, [
      "--publish-log", publishLog("+ rungate@0.3.9"),
    ]));
    expect(real.code).toBe(1);
    expect(real.out).toContain("published rungate@0.3.9");
    expect(real.out).toContain("this tree is 0.4.1");
  }, 180_000);

  test("a receipt the guard was told to read and could not is refused, not ignored", () => {
    // Silent Default Substitution, as `.claude/rules/config-access.md` names
    // it. An ABSENT flag means "no receipt was asked for" and falls back; an
    // absent FILE means the reading the workflow asked for could not be
    // taken, and treating those the same is how a broken `tee` would quietly
    // return the guard to guessing.
    const real = run(SCRIPT, postflight("0.4.1", STALE, [
      "--publish-log", "/nope/no-such-publish.log",
    ]));
    expect(real.code).toBe(1);
    expect(real.out).toContain("could not be read");
  }, 180_000);

  test("a receipt AND a serving registry is the ordinary confirmed release", () => {
    // The positive control. A decision function that refused everything would
    // satisfy every case above.
    const real = run(SCRIPT, postflight("0.4.1", SERVED, [
      "--publish-log", publishLog(REAL_OUTPUT),
    ]));
    expect(real.code, "a clean release was refused").toBe(0);
    expect(real.out).toContain("postflight OK");
    expect(real.out).toContain("the registry serves rungate@0.4.1");
    expect(real.out, "a confirmed read was reported as a pending one")
      .not.toContain("PROPAGATION PENDING");
  }, 180_000);

  test("the registry read still decides a release with no receipt available", () => {
    // The input only the packument can reach. With no log the guard has
    // nothing but the registry, and it must still tell served from absent —
    // otherwise the fall-back path is itself a check that cannot fail.
    expect(run(SCRIPT, postflight("0.4.1", SERVED)).code, "served").toBe(0);
    expect(run(SCRIPT, postflight("0.4.1", STALE)).code, "absent").toBe(2);
  }, 180_000);

  test("ANSI colour does not hide the receipt", () => {
    // npm colourises `+ pkg@version` whenever it believes it is on a TTY, and
    // plenty of CI images set FORCE_COLOR. With colour the anchor missed, the
    // guard found no receipt and REFUSED a release that published perfectly —
    // #472's own symptom arriving through the fix for #472. Found by the
    // security review of the first commit.
    const coloured = "\u001b[32m+ rungate@0.4.1\u001b[39m";
    expect(parsePublishReceipt("rungate", coloured).version).toBe("0.4.1");
    expect(parsePublishReceipt("rungate", "  + rungate@0.4.1").version,
      "an indented receipt was unreadable").toBe("0.4.1");
    // Trailing content is still NOT a receipt: a dry run is a different act.
    expect(parsePublishReceipt("rungate", "+ rungate@0.4.1 (dry-run)").version).toBeNull();
    // The lag notice must survive colouring too, since it now decides.
    expect(parsePublishReceipt("rungate",
      "\u001b[33mnpm notice\u001b[39m Your package is being processed and may take a few minutes.")
      .propagationWarned).toBe(true);
  });

  test("a receipt WITHOUT npm's lag notice does not waive the registry read", () => {
    // The control the security review found inert. `propagationWarned` was
    // parsed, carried and printed while deciding nothing, so a receipt alone
    // waived the registry check — and since the workflow always passes
    // --publish-log, the live pipeline could no longer fail here at all.
    const bare = publishLog("+ rungate@0.4.1");
    const real = run(SCRIPT, postflight("0.4.1", STALE, ["--publish-log", bare]));
    expect(real.code, "a receipt alone waived the registry read").toBe(2);
    expect(real.out).toContain("RELEASE UNCONFIRMED");
    expect(real.out).toContain("did NOT print");

    // ...and WITH the notice the same reading passes. One line apart.
    const warned = publishLog(
      "npm notice Your package is being processed and may take a few minutes to become available.\n+ rungate@0.4.1",
    );
    expect(run(SCRIPT, postflight("0.4.1", STALE, ["--publish-log", warned])).code).toBe(0);
  }, 180_000);

  test("the workflow captures the publish output and hands it to the guard", () => {
    const src = workflowSteps(readFileSync(WORKFLOW, "utf-8"));
    expect(src, "the publish output is not captured, so there is no receipt to read")
      .toContain('tee "$RUNNER_TEMP/publish.log"');
    expect(src, "the postflight is not given the receipt")
      .toContain('--publish-log "$RUNNER_TEMP/publish.log"');
    // Without pipefail `tee` succeeds and npm's failure is lost, which is
    // this workflow's named failure mode arriving through the fix for it.
    const publishStep = src.slice(src.indexOf("- name: Publish"), src.indexOf("--phase postflight"));
    expect(publishStep, "a failed publish would exit 0 through the pipe")
      .toContain("set -euo pipefail");
    // The log path is a runner-provided variable, not interpolated workflow
    // input: `${{ }}` inside a run block is the injection this repo's own
    // header warns about.
    expect(publishStep, "the log path is interpolated rather than read from the environment")
      .not.toMatch(/\$\{\{/);
  });
});

/**
 * The postflight step's NAME, as YAML wrote it.
 *
 * Throws rather than returning `""` when the step has no name line. An empty
 * string satisfies every `not.toContain` below, so a parser that quietly
 * missed the step would turn the whole block green while reading nothing.
 */
export function postflightStepName(src: string): string {
  const line = src.split("\n").find(l => /^\s*-\s+name:\s*Postflight/.test(l));
  if (!line) throw new Error("no `- name: Postflight` step in the workflow");
  return line.slice(line.indexOf("name:") + "name:".length).trim();
}

/**
 * #1563 — the step title asserted the reading its own message withheld.
 *
 * On `v0.8.3` the postflight exited 0 and printed, verbatim:
 *
 *   postflight OK: PROPAGATION PENDING — npm accepted rungate@0.8.3 and the
 *   registry is not serving it yet after 25 reads over 120s. This is NOT a
 *   confirmed read of the registry; it is the publish receipt plus npm's own
 *   stat…
 *
 * Two independent reads outside CI agreed with that message and contradicted
 * the step's name, *"Postflight — the registry actually serves this
 * version"*: `npm view rungate version --prefer-online` returned `0.8.2` and
 * `GET registry.npmjs.org/rungate` carried `dist-tags.latest: 0.8.2` with
 * `0.8.3` absent.
 *
 * **`postflightDecision` returns `confirmed` for two different readings**, and
 * only one of them is a registry read. They share an exit code, a step
 * conclusion and — before this — a step name, so the only place they differed
 * was a 5.7 MB log body. That is the sixth shape in
 * `.claude/rules/checks-must-be-able-to-fail.md` inverted: two mechanisms, one
 * observable, and the observable asserts the stronger of them.
 *
 * **Why the title moved rather than the reading.** The alternative fix is to
 * make the step genuinely take the reading it claimed. It cannot: the
 * packument is CDN-fronted and eventually consistent, `v0.8.1` took about 16
 * minutes and `POSTFLIGHT_BUDGET_MS` is 120s. Waiting longer is the fix #407
 * already shipped and #445 recorded as *a bigger guess rather than a different
 * mechanism*, and failing instead is how 0.3.0, 0.4.0 and 0.4.1 were all
 * recorded as failed releases. The reading is genuinely not available at that
 * point in the job, measured four times.
 *
 * So the criterion is NOT "the title is accurate", which is unfalsifiable
 * prose. It is that **the two confirmed outcomes are distinguishable without
 * opening the log**: one annotation each, carrying different verdicts, on a
 * channel GitHub renders in the run summary beside the title.
 *
 * What was broken to prove it, run and counted rather than asserted, over
 * `test/release-guard.test.ts` (75 tests, baseline 0 red):
 *
 * | Mutation | Red | Predicted |
 * |---|---|---|
 * | the step name put back to *"the registry actually serves this version"* | 1 | 1 |
 * | the PROPAGATION PENDING branch labelled `REGISTRY SERVES` — the defect itself | 3 | 3 |
 * | the annotation computed in the script and never printed | 2 | 2 |
 * | `escapeAnnotation` dropped from the message | 1 | 1 |
 * | the severity hardcoded to `notice` instead of derived from `outcome` | 2 | 2 |
 *
 * None is left in the tree; all were run and reverted. The membership was
 * predicted alongside the counts and matched in every row — a battery that
 * only predicts totals cannot tell a case that caught the mutation from a
 * case that broke for its own reasons.
 *
 * The second row is the one that matters: it is this issue's exact defect
 * reintroduced one layer in. Retitling the step without it would leave both
 * readings sharing an exit code, a conclusion, a name AND an annotation,
 * which is the original complaint with a more careful title on it.
 */
describe("#1563: the postflight's title cannot assert what its message withheld", () => {
  const reading = (packument: { versions: string[]; latest: string | null }) => ({
    latest: packument.latest,
    attempts: 25,
    waitedMs: 120_000,
    verdict: postflightVerdict("rungate", "0.8.3", state(packument.versions, packument.latest), {
      attempts: 25,
      waitedMs: 120_000,
    }),
  });

  const RECEIPT = {
    version: "0.8.3",
    propagationWarned: true,
    bytes: 4096,
  };

  /** The registry carries the version: a real, confirmed read. */
  const served = () =>
    postflightDecision("rungate", "0.8.3", reading({ versions: ["0.8.2", "0.8.3"], latest: "0.8.3" }), RECEIPT);

  /** The v0.8.3 reading itself: receipt plus npm's lag notice, nothing more. */
  const pending = () =>
    postflightDecision("rungate", "0.8.3", reading({ versions: ["0.8.2"], latest: "0.8.2" }), RECEIPT);

  test("the step name does not claim the reading only ONE of the two outcomes takes", () => {
    const name = postflightStepName(readFileSync(WORKFLOW, "utf-8"));
    expect(name.length, "the step name is empty, so every assertion below is vacuous")
      .toBeGreaterThan(10);

    // The positive control for the assertion that follows. `serves` is the
    // wording `lib/release-preflight.ts` reserves for the outcome where the
    // packument actually carried the version, and withholds from the other.
    // If that stops being true this guard is pointed at nothing.
    expect(served().message, "the confirmed-read message no longer says `serves`")
      .toContain("the registry serves");
    expect(pending().message, "the pending message now claims a read it did not take")
      .not.toContain("the registry serves");

    expect(
      name.toLowerCase(),
      `the step is named "${name}", which asserts the registry read that PROPAGATION ` +
        `PENDING explicitly withholds — and both outcomes produce this same name`,
    ).not.toContain("serves");
  });

  test("THE AC: the two green readings differ somewhere other than the log body", () => {
    const a = served();
    const b = pending();

    // The control, and the reason a title could never have fixed this. Every
    // observable the run summary already had is IDENTICAL across the two:
    // same outcome, so same exit code, so same step conclusion, under one
    // static step name. If this pair ever stops being `confirmed`/`confirmed`
    // the assertion below is measuring two things that were always different.
    expect(a.outcome, "the served reading stopped being green").toBe("confirmed");
    expect(b.outcome, "the pending reading stopped being green — this pair is no longer the defect")
      .toBe("confirmed");

    // ...and the observable that now differs.
    expect(a.label).toBe("REGISTRY SERVES");
    expect(b.label).toBe("PROPAGATION PENDING");
    expect(postflightAnnotation(a)).not.toBe(postflightAnnotation(b));
    expect(postflightAnnotation(a)).toContain("::notice title=postflight — REGISTRY SERVES::");
    expect(postflightAnnotation(b)).toContain("::notice title=postflight — PROPAGATION PENDING::");
  });

  test("every reading the guard can take names itself, and no two share a name", () => {
    // Without this, a later branch could be added with a label copied from
    // the one above it and the pair would be indistinguishable again — the
    // same defect, one reading further along.
    const absent = reading({ versions: ["0.8.2"], latest: "0.8.2" });
    const presentReading = reading({ versions: ["0.8.2", "0.8.3"], latest: "0.8.3" });
    const cases: Array<[PostflightLabel, PostflightDecision]> = [
      ["REGISTRY SERVES", postflightDecision("rungate", "0.8.3", presentReading, RECEIPT)],
      ["PROPAGATION PENDING", postflightDecision("rungate", "0.8.3", absent, RECEIPT)],
      ["NO RECEIPT", postflightDecision("rungate", "0.8.3", absent,
        { version: null, propagationWarned: false, bytes: 128 })],
      ["RECEIPT VERSION MISMATCH", postflightDecision("rungate", "0.8.3", absent,
        { version: "0.8.2", propagationWarned: true, bytes: 128 })],
      ["RECEIPT WITHOUT LAG NOTICE", postflightDecision("rungate", "0.8.3", absent,
        { version: "0.8.3", propagationWarned: false, bytes: 128 })],
      ["VERSION ABSENT", postflightDecision("rungate", "0.8.3", absent, null)],
      ["PRERELEASE ON LATEST", postflightDecision("rungate", "0.9.0-rc.1", {
        ...presentReading, latest: "0.9.0-rc.1",
      }, null)],
    ];
    for (const [expected, decision] of cases) {
      expect(decision.label, `the ${expected} branch is labelled ${decision.label}`).toBe(expected);
    }
    expect(new Set(cases.map(([, d]) => d.label)).size, "two readings share a label").toBe(cases.length);

    // The severity is derived from `outcome` and from nothing else, so the
    // `warning`-for-pending question the issue left open stays open.
    for (const [, d] of cases) {
      expect(postflightAnnotation(d).startsWith(d.outcome === "confirmed" ? "::notice " : "::error "),
        `${d.label} is annotated at the wrong severity`).toBe(true);
    }
  });

  test("a registry-supplied string cannot forge a second workflow command", () => {
    // The messages embed `dist-tags.latest`, which is whatever the packument
    // says. GitHub parses `::command::` one per LINE, and `::stop-commands::`
    // on a line of its own switches annotation processing off for everything
    // after it — so an unescaped newline here turns a stopped release into
    // one indistinguishable from a clean run. Measured on the AI-review
    // reader at `22c9da89`; `escapeAnnotation` is imported rather than
    // rewritten for exactly this reason.
    const hostile = reading({ versions: [], latest: "0.0.0\n::stop-commands::deadbeef" });
    const line = postflightAnnotation(postflightDecision("rungate", "0.8.3", hostile, null));
    expect(line.split("\n").length, "the annotation spans more than one line").toBe(1);
    expect(line).toContain("%0A::stop-commands::deadbeef");

    // And the ordinary confirmed message already carries a newline of its
    // own — the `postflight note:` for a lagging dist-tag — so this is not a
    // hypothetical input shape.
    const lagging = reading({ versions: ["0.8.2", "0.8.3"], latest: "0.8.2" });
    const ordinary = postflightDecision("rungate", "0.8.3", lagging, RECEIPT);
    expect(ordinary.message, "the fixture no longer produces a multi-line message")
      .toContain("\npostflight note:");
    expect(postflightAnnotation(ordinary).split("\n").length).toBe(1);
  });

  test("the SCRIPT prints the verdict, and the two green runs print different ones", () => {
    // Through the process, on stdout, which is the channel the runner parses
    // annotations from. The unit cases above cannot see a decision the script
    // computes and never emits.
    const log = (body: string): string => {
      const dir = mkdtempSync(join(tmpdir(), "rungate-relant-"));
      scratch.push(dir);
      const path = join(dir, "publish.log");
      writeFileSync(path, body);
      return path;
    };
    const receiptLog = log(
      "npm notice Your package is being processed and may take a few minutes to become available.\n" +
        "+ rungate@0.8.3",
    );
    const args = (packument: unknown) => [
      "--phase", "postflight",
      "--root", fakeRoot("0.8.3"),
      "--budget-ms", "0",
      "--registry", fakeRegistry(packument),
      "--publish-log", receiptLog,
    ];

    const servedRun = run(SCRIPT, args({
      versions: { "0.8.2": {}, "0.8.3": {} }, "dist-tags": { latest: "0.8.3" },
    }));
    const pendingRun = run(SCRIPT, args({
      versions: { "0.8.2": {} }, "dist-tags": { latest: "0.8.2" },
    }));

    // Same exit code, as on the real v0.8.3 run. That is the control: the
    // thing a reader of the check list sees has not changed and cannot.
    expect(servedRun.code, servedRun.out).toBe(0);
    expect(pendingRun.code, pendingRun.out).toBe(0);

    const annotation = (out: string) =>
      out.split("\n").find(l => l.startsWith("::notice title=postflight"));
    expect(annotation(servedRun.out), servedRun.out)
      .toContain("::notice title=postflight — REGISTRY SERVES::");
    expect(annotation(pendingRun.out), pendingRun.out)
      .toContain("::notice title=postflight — PROPAGATION PENDING::");
    expect(annotation(servedRun.out)).not.toBe(annotation(pendingRun.out));
  }, 180_000);

  test("a stopped run annotates too, so a missing annotation means the step never decided", () => {
    const dir = mkdtempSync(join(tmpdir(), "rungate-relant-"));
    scratch.push(dir);
    const path = join(dir, "publish.log");
    writeFileSync(path, "npm error code E403\nnpm error 403 Forbidden");
    const real = run(SCRIPT, [
      "--phase", "postflight",
      "--root", fakeRoot("0.8.3"),
      "--budget-ms", "0",
      "--registry", fakeRegistry({ versions: { "0.8.2": {} }, "dist-tags": { latest: "0.8.2" } }),
      "--publish-log", path,
    ]);
    expect(real.code, "a publish that never happened was not refused").toBe(1);
    expect(real.out, real.out).toContain("::error title=postflight — NO RECEIPT::");
  }, 180_000);
});

/**
 * #3421: RELEASING.md step 4b is a dispatch of release-rehearsal.yml, not a
 * laptop run. Two properties, both read from the files and not from a comment:
 * every rehearsal step is byte-for-byte a release.yml step on the same runner,
 * and the rehearsal has no way to tag, publish or write.
 */
const REHEARSAL = join(ROOT, ".github", "workflows", "release-rehearsal.yml");

/** A workflow's steps, comments and blank lines gone, one string per step. */
export function stepBlocks(src: string): string[] {
  const out: string[] = [];
  for (const line of workflowSteps(src).split("\n")) {
    if (line.trim() === "") continue;
    if (/^      - /.test(line)) out.push(line);
    else if (out.length > 0 && /^        /.test(line)) out[out.length - 1] += `\n${line}`;
  }
  return out;
}

const runsOn = (src: string) => {
  const all = [...workflowSteps(src).matchAll(/^\s*runs-on:\s*(\S+)/gm)].map(m => m[1]);
  return all.length > 0 && new Set(all).size === 1 ? all[0] : null;
};

const WRITE_PATHS: [string, RegExp][] = [
  ["npm publish", /(npm|bun|yarn|pnpm) publish|gh release (create|upload)|gh api\b.*(-X|--method)\s*(POST|PUT|PATCH|DELETE)/],
  ["npm deprecate", /npm deprecate/],
  ["npm dist-tag", /npm dist-tag/],
  ["an OIDC credential", /id-token/],
  ["a tag or a push", /git (tag|push)/],
  ["a release token", /NPM_TOKEN|NODE_AUTH_TOKEN|NPM_DEPRECATE_TOKEN/],
  ["a write permission", /:\s*write\b/],
  ["a swallowed failure", /continue-on-error/],
  ["a trigger other than workflow_dispatch", /^\s*(push|pull_request\w*|schedule|release|workflow_run):/m],
];

/** The steps without which the rehearsal does not read what release.yml reads. */
const REQUIRED_REHEARSAL_STEPS: RegExp[] = [
  /actions\/checkout@/,
  /name: Fetch the comparison base/,
  /oven-sh\/setup-bun@/,
  /actions\/setup-node@/,
  /name: Install pinned global tools/,
  /- run: bun install$/,
];

/** The release.yml steps that exist only to publish; the rehearsal leaves them out. */
const PUBLISH_ONLY_STEP = /^      - (name: (Upgrade npm|Preflight|Record|Drill|Publish|Postflight|Contents|Rollback|Refuse)\b|run: bun scripts\/typecheck\.ts$)/;

/** What is wrong with step 4b's text in RELEASING.md. Empty means nothing. */
export function step4bViolations(step: string): string[] {
  const out: string[] = [];
  const code = step.split("\n").filter(l => !l.trim().startsWith("#")).join("\n");
  if (/\bbun test\b/.test(code)) out.push("it runs the suite itself");
  // The dispatch, the poll, the reader call and the main-equality check live in
  // scripts/release-step.ts and are asserted there (test/release-step.test.ts, #5012).
  if (!/^bun scripts\/release-step\.ts 4b --version \S+/m.test(code)) out.push("it does not run step 4b through scripts/release-step.ts");
  if (/\bgh workflow run\b/.test(code)) out.push("it dispatches the rehearsal inline, outside the script");
  if (!/UNMEASURED/.test(step)) out.push("it does not say a cancelled, timed-out or conclusion-less run reads UNMEASURED");
  return out;
}

/** What is wrong with a rehearsal, given release.yml. Empty means nothing. */
export function rehearsalViolations(rehearsal: string, release: string): string[] {
  const out: string[] = [];
  const have = new Set(stepBlocks(release));
  const mine = stepBlocks(rehearsal);
  for (const step of mine) {
    if (!have.has(step)) out.push(`a step release.yml does not run, byte for byte:\n${step}`);
  }
  if (!mine.some(s => /^\s*- run: bun test$/m.test(s.split("\n")[0]))) out.push("it never runs `- run: bun test`");
  if (runsOn(rehearsal) === null || runsOn(rehearsal) !== runsOn(release)) {
    out.push(`it runs on ${runsOn(rehearsal)}, release.yml on ${runsOn(release)}`);
  }
  const mineSet = new Set(mine);
  const order = mine.map(m => stepBlocks(release).indexOf(m)).filter(i => i >= 0);
  if (order.some((v, i) => i > 0 && v < order[i - 1])) out.push("its steps run in a different order from release.yml's");
  for (const step of stepBlocks(release)) {
    if (!/^      - [a-z-]+:/.test(step) || PUBLISH_ONLY_STEP.test(step.split("\n")[0]) || mineSet.has(step)) continue;
    out.push(`a release.yml step it does not run, byte for byte:\n${step}`);
  }
  const topKeys = [...workflowSteps(rehearsal).matchAll(/^([a-z-]+):/gm)].map(m => m[1]);
  for (const k of topKeys) if (!["name", "on", "permissions", "jobs"].includes(k)) out.push(`it carries top-level \`${k}:\`, which changes how every step runs`);
  const jobKeys = [...workflowSteps(rehearsal).matchAll(/^    ([a-z-]+):/gm)].map(m => m[1]);
  for (const k of jobKeys) if (!["runs-on", "permissions", "steps"].includes(k)) out.push(`the job carries \`${k}:\`, which can skip or alter the run`);
  for (const need of REQUIRED_REHEARSAL_STEPS) {
    if (!mine.some(m => need.test(m.split("\n")[0]))) out.push(`it lacks the step ${need}`);
  }
  const body = workflowSteps(rehearsal);
  const onBlock = /^on:\s*\n((?:[ \t]+.*\n|\s*\n)*)/m.exec(`${body}\n`)?.[1].split("\n").map(l => l.trim()).filter(Boolean) ?? [];
  if (onBlock.length !== 1 || onBlock[0] !== "workflow_dispatch:") out.push(`its triggers are ${JSON.stringify(onBlock)}, not only workflow_dispatch`);
  for (const [name, re] of WRITE_PATHS) if (re.test(body)) out.push(`it carries ${name}`);
  return out;
}

describe("#3421: the release rehearsal reads what release.yml reads and cannot ship", () => {
  const release = () => readFileSync(WORKFLOW, "utf-8");
  const rehearsal = () => readFileSync(REHEARSAL, "utf-8");

  test("the real rehearsal has no violation, and the reading saw its steps", () => {
    // Positive control: a zero from a parser that found no steps proves nothing.
    expect(stepBlocks(rehearsal()).length, "the step splitter found no rehearsal steps").toBeGreaterThanOrEqual(6);
    expect(stepBlocks(release()).length).toBeGreaterThan(stepBlocks(rehearsal()).length);
    expect(rehearsalViolations(rehearsal(), release())).toEqual([]);
  });

  test("a rehearsal test step that differs from release.yml's is refused", () => {
    const mutant = rehearsal().replace("      - run: bun install\n", "      - run: bun install --frozen-lockfile\n");
    expect(mutant).not.toBe(rehearsal());
    expect(rehearsalViolations(mutant, release()).join("\n")).toContain("bun install --frozen-lockfile");
    // The step the issue names: the suite's own environment.
    const envMutant = rehearsal().replace("AILS_API_KEY: ${{ secrets.AILS_API_KEY }}", "AILS_API_KEY: nope");
    expect(envMutant).not.toBe(rehearsal());
    expect(rehearsalViolations(envMutant, release()).join("\n")).toContain("AILS_API_KEY: nope");
    const argMutant = rehearsal().replace("- run: bun test\n", "- run: bun test --bail\n");
    expect(argMutant).not.toBe(rehearsal());
    expect(rehearsalViolations(argMutant, release()).join("\n")).toContain("bun test --bail");
    const noTest = rehearsal().replace("- run: bun test", "- run: bun run typecheck");
    expect(rehearsalViolations(noTest, release()).length).toBeGreaterThan(0);
  });

  test("a different runner is refused", () => {
    const mutant = rehearsal().replace('runs-on: "ubuntu-24.04"', "runs-on: ubuntu-latest");
    expect(rehearsalViolations(mutant, release()).join("\n")).toContain("ubuntu-latest");
  });

  for (const [name] of WRITE_PATHS) {
    test(`the rehearsal gaining ${name} is refused`, () => {
      const plant: Record<string, string> = {
        "npm publish": "      - run: bun publish\n",
        "npm deprecate": "      - run: npm deprecate rungate@1.0.0 x\n",
        "npm dist-tag": "      - run: npm dist-tag add rungate@1.0.0 latest\n",
        "an OIDC credential": "      - run: echo\n        permissions:\n          id-token: x\n",
        "a tag or a push": "      - run: git tag v1\n",
        "a release token": "      - run: echo $NPM_TOKEN\n",
        "a write permission": "      - run: echo\n        permissions:\n          contents: write\n",
        "a swallowed failure": "      - run: echo\n        continue-on-error: true\n",
        "a trigger other than workflow_dispatch": "",
      };
      const mutant =
        name === "a trigger other than workflow_dispatch"
          ? rehearsal().replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  push:\n")
          : `${rehearsal()}${plant[name]}`;
      expect(mutant).not.toBe(rehearsal());
      expect(rehearsalViolations(mutant, release()).join("\n"), name).toContain(`it carries ${name}`);
    });
  }

  test("a rehearsal missing a required step, or gaining another trigger, is refused", () => {
    const cut = rehearsal().replace(/      - name: Fetch the comparison base[\s\S]*?\n\n/, "");
    expect(cut).not.toBe(rehearsal());
    expect(rehearsalViolations(cut, release()).join("\n")).toContain("Fetch the comparison base");
    const noBun = rehearsal().replace(/      - uses: oven-sh\/setup-bun@[^\n]*\n(        [^\n]*\n)*/, "");
    expect(noBun).not.toBe(rehearsal());
    expect(rehearsalViolations(noBun, release()).join("\n")).toContain("setup-bun");
    const comment = rehearsal().replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  issue_comment:\n    types: [created]\n");
    expect(comment).not.toBe(rehearsal());
    expect(rehearsalViolations(comment, release()).join("\n")).toContain("not only workflow_dispatch");
  });

  test("a rehearsal that lacks a step release.yml runs, or carries a job-level if, is refused", () => {
    const ifStep = release().replace("      - run: bun install\n", "      - if: always()\n        run: bun scripts/prepare-fixtures.ts\n      - run: bun install\n");
    expect(ifStep).not.toBe(release());
    expect(rehearsalViolations(rehearsal(), ifStep).join("\n")).toContain("prepare-fixtures");
    const rel = release().replace("      - run: bun install\n", "      - run: bun scripts/prepare-fixtures.ts\n      - run: bun install\n");
    expect(rel).not.toBe(release());
    expect(rehearsalViolations(rehearsal(), rel).join("\n")).toContain("prepare-fixtures");
    const top = rehearsal().replace("\njobs:\n", "\ndefaults:\n  run:\n    shell: sh\n\njobs:\n");
    expect(top).not.toBe(rehearsal());
    expect(rehearsalViolations(top, release()).join("\n")).toContain("top-level `defaults:`");
    const second = `${rehearsal()}\n  mirror:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n`;
    expect(rehearsalViolations(second, release()).join("\n")).toContain("runs on");
    const tc = release().replace("      - run: bun install\n", "      - name: Typecheck the generated workflows\n        run: bun scripts/typecheck.ts --generated\n      - run: bun install\n");
    expect(tc).not.toBe(release());
    expect(rehearsalViolations(rehearsal(), tc).join("\n")).toContain("Typecheck the generated workflows");
    const blocks = stepBlocks(rehearsal());
    const ti = blocks.findIndex(b => /^      - run: bun test$/m.test(b.split("\n")[0]));
    const ii = blocks.findIndex(b => /^      - run: bun install$/m.test(b.split("\n")[0]));
    expect(ti).toBeGreaterThan(ii);
    const swapped = rehearsal().replace(blocks[ii], "@@I@@").replace(blocks[ti], blocks[ii]).replace("@@I@@", blocks[ti]);
    expect(swapped).not.toBe(rehearsal());
    expect(rehearsalViolations(swapped, release()).join("\n")).toContain("different order");
    const skip = rehearsal().replace("    runs-on:", "    if: false\n    runs-on:");
    expect(skip).not.toBe(rehearsal());
    expect(rehearsalViolations(skip, release()).join("\n")).toContain("`if:`");
  });

  const step4b = () => {
    const guide = readFileSync(join(ROOT, "docs", "guides", "RELEASING.md"), "utf-8");
    const at = guide.indexOf("# 4b.");
    expect(at, "step 4b is gone from RELEASING.md").toBeGreaterThan(-1);
    return guide.slice(at, guide.indexOf("# 5. ", at));
  };

  test("RELEASING.md step 4b dispatches the rehearsal and prints its reading, and says UNMEASURED means no tag", () => {
    expect(step4bViolations(step4b())).toEqual([]);
  });

  test("step 4b mutants are refused: a local bun test, no conclusion, no UNMEASURED line", () => {
    const real = step4b();
    const local = real.replace("\nbun scripts/release-step.ts 4b", "\n(cd ~/Projects/rg-wt-rel-XYZ && bun test)\nbun scripts/release-step.ts 4b");
    expect(local).not.toBe(real);
    expect(step4bViolations(local).join("\n")).toContain("runs the suite itself");
    const noCmd = real.replace("bun scripts/release-step.ts 4b", "echo 4b");
    expect(noCmd).not.toBe(real);
    expect(step4bViolations(noCmd).join("\n")).toContain("through scripts/release-step.ts");
    const inline = real.replace("\nbun scripts/release-step.ts 4b", "\ngh workflow run release-rehearsal.yml\nbun scripts/release-step.ts 4b");
    expect(inline).not.toBe(real);
    expect(step4bViolations(inline).join("\n")).toContain("inline");
    const noUnm = real.replace(/UNMEASURED/g, "unknown");
    expect(noUnm).not.toBe(real);
    expect(step4bViolations(noUnm).join("\n")).toContain("UNMEASURED");
  });
});

/**
 * #4931: `one-process-suite.yml` runs the rehearsal's one-process suite on each
 * push to main and by dispatch. It shares the rehearsal's write guard (every
 * entry of WRITE_PATHS) except the trigger rule, which stays the rehearsal's alone.
 */
const ONE_PROCESS = join(ROOT, ".github", "workflows", "one-process-suite.yml");

/** What is wrong with the one-process suite workflow. Empty means nothing. */
export function oneProcessViolations(src: string): string[] {
  const body = workflowSteps(src);
  const out: string[] = [];
  for (const [name, re] of WRITE_PATHS) {
    if (name.startsWith("a trigger other than")) continue;
    if (re.test(body)) out.push(`it carries ${name}`);
  }
  return out;
}

describe("#4931: the one-process suite workflow cannot ship", () => {
  const src = () => readFileSync(ONE_PROCESS, "utf-8");

  test("the real workflow has no write path, and the reading saw its steps", () => {
    expect(stepBlocks(src()).length, "the step splitter found no steps").toBeGreaterThanOrEqual(7);
    expect(oneProcessViolations(src())).toEqual([]);
  });

  for (const [name] of WRITE_PATHS) {
    if (name.startsWith("a trigger other than")) continue;
    test(`the one-process suite gaining ${name} is refused`, () => {
      const plant: Record<string, string> = {
        "npm publish": "      - run: npm publish\n",
        "npm deprecate": "      - run: npm deprecate rungate@1.0.0 x\n",
        "npm dist-tag": "      - run: npm dist-tag add rungate@1.0.0 latest\n",
        "an OIDC credential": "      - run: echo\n        permissions:\n          id-token: x\n",
        "a tag or a push": "      - run: git tag v1\n",
        "a release token": "      - run: echo $NODE_AUTH_TOKEN\n",
        "a write permission": "      - run: echo\n        permissions:\n          contents: write\n",
        "a swallowed failure": "      - run: echo\n        continue-on-error: true\n",
      };
      const mutant = `${src()}${plant[name]}`;
      expect(mutant).not.toBe(src());
      expect(oneProcessViolations(mutant).join("\n"), name).toContain(`it carries ${name}`);
    });
  }

  test("a push trigger is its own, and the rehearsal's trigger rule still refuses one", () => {
    expect(src()).toMatch(/^  push:/m);
    expect(oneProcessViolations(src())).toEqual([]);
    const rehearsal = readFileSync(REHEARSAL, "utf-8");
    expect(rehearsal).not.toMatch(/^  push:/m);
  });
});

/**
 * ADR-036 row 3 (#3592), which serves the internal-first criterion of
 * CODE-REVIEW-CONVERGENCE-SPEC.md without completing
 * it: a prerelease publishes to `next`, and the postflight reports `next` rather
 * than `latest`. This row does not complete the criterion; #3139 ticks it.
 */
describe("#3592 ADR-036 row 3: a prerelease is published to next and read back from next", () => {
  const RC = "0.9.0-rc.1";
  const rcState = (distTags: Record<string, string>, versions: string[]) => ({
    versions,
    latest: distTags.latest ?? null,
    distTags,
  });
  const rcReading = (distTags: Record<string, string>, versions: string[]) => {
    const state = rcState(distTags, versions);
    const read = { attempts: 1, waitedMs: 0 };
    return {
      latest: state.latest,
      attempts: 1,
      waitedMs: 0,
      verdict: postflightVerdict("rungate", RC, state, read),
    };
  };

  test("distTagFor names next for a prerelease and latest for a final", () => {
    expect(distTagFor("0.9.0-rc.1")).toBe("next");
    expect(distTagFor("0.9.0-beta")).toBe("next");
    expect(distTagFor("0.9.0")).toBe("latest");
    // build metadata is not a prerelease
    expect(distTagFor("0.9.0+build.5")).toBe("latest");
  });

  test("the guard prints the tag the workflow publishes with, from package.json", () => {
    const rc = run(SCRIPT, ["--phase", "dist-tag", "--root", fakeRoot(RC)]);
    const fin = run(SCRIPT, ["--phase", "dist-tag", "--root", fakeRoot("0.9.0")]);
    expect(rc.code).toBe(0);
    expect(rc.out.trim()).toBe("next");
    expect(fin.code).toBe(0);
    expect(fin.out.trim()).toBe("latest");
    // a tree whose version npm would refuse gets no tag at all
    const bad = run(SCRIPT, ["--phase", "dist-tag", "--root", fakeRoot("not-a-version")]);
    expect(bad.code, "a version npm refuses was given a dist-tag").not.toBe(0);
  }, 180_000);

  test("the Publish step passes the guard's tag, so a prerelease cannot reach latest", () => {
    const src = workflowSteps(readFileSync(WORKFLOW, "utf-8"));
    const at = src.indexOf("npm publish --access");
    expect(at).toBeGreaterThan(-1);
    const line = src.slice(at, src.indexOf("\n", at));
    expect(line, "npm publish passes no --tag, so npm refuses a prerelease").toContain('--tag "$DIST_TAG"');
    expect(src, "DIST_TAG is not read from the guard").toMatch(
      /DIST_TAG="\$\(bun scripts\/release-guard\.ts --phase dist-tag\)"/,
    );
  });

  test("a candidate on next reads as caught up: no propagation note, and the tag is named", () => {
    const r = rcReading({ latest: "0.8.54", next: RC }, ["0.8.54", RC]);
    expect(r.verdict.published).toBe(true);
    expect(r.verdict.note, "a candidate on next was reported as lagging").toBeNull();
    const d = postflightDecision("rungate", RC, r, null);
    expect(d.outcome).toBe("confirmed");
    expect(d.message).toContain("dist-tags.next");
    expect(d.message).toContain("latest stays 0.8.54");
  });

  test("a candidate whose next tag has not moved is not confirmed, and is reported against next", () => {
    const r = rcReading({ latest: "0.8.54", next: "0.9.0-rc.0" }, ["0.8.54", "0.9.0-rc.0", RC]);
    expect(r.verdict.published, "a candidate under the wrong tag was confirmed").toBe(false);
    expect(r.verdict.unmeasured).toContain("dist-tags.next is 0.9.0-rc.0");
    expect(r.verdict.unmeasured).not.toContain("dist-tags.latest");
    expect(postflightDecision("rungate", RC, r, null).outcome).not.toBe("confirmed");
  });

  test("a lag-notice receipt does not waive a candidate the packument carries under another tag", () => {
    const r = rcReading({ latest: "0.8.54" }, ["0.8.54", RC]);
    const d = postflightDecision("rungate", RC, r, { version: RC, propagationWarned: true, bytes: 4096 });
    expect(d.outcome, "a candidate under the wrong tag was waived as propagation").not.toBe("confirmed");
    // the receipt names no dist-tag, so it cannot show a candidate went to next:
    // absent from the packument, a candidate is UNMEASURED, never waived
    const absent = rcReading({ latest: "0.8.54" }, ["0.8.54"]);
    const w = postflightDecision("rungate", RC, absent, { version: RC, propagationWarned: true, bytes: 4096 });
    expect(w.outcome, "a candidate of unknown tag was waived as propagation").not.toBe("confirmed");
  });

  test("a final is still judged against latest, wording unchanged", () => {
    const v = postflightVerdict("rungate", "0.9.0", rcState({ latest: "0.8.54", next: RC }, ["0.9.0"]), {
      attempts: 1,
      waitedMs: 0,
    });
    expect(v.note).toContain("dist-tags.latest is 0.8.54");
  });

  test("a prerelease that latest points at is refused by name", () => {
    const r = rcReading({ latest: RC, next: RC }, [RC]);
    const d = postflightDecision("rungate", RC, r, null);
    expect(d.outcome).toBe("refused");
    expect(d.label).toBe("PRERELEASE ON LATEST");
    expect(d.message).toContain("latest");
  });

  test("an earlier candidate on latest is refused too, while a final on latest is fine", () => {
    const other = rcReading({ latest: "0.9.0-rc.0", next: RC }, ["0.9.0-rc.0", RC]);
    expect(postflightDecision("rungate", RC, other, null).label).toBe("PRERELEASE ON LATEST");
    const fine = rcReading({ latest: "0.8.54", next: RC }, ["0.8.54", RC]);
    expect(postflightDecision("rungate", RC, fine, null).outcome).toBe("confirmed");
  });

  test("a final whose read finds a prerelease on latest is refused too", () => {
    const stale = rcReading({ latest: RC, next: RC }, [RC, "0.9.0"]);
    const d = postflightDecision("rungate", "0.9.0", stale, null);
    expect(d.outcome).toBe("refused");
    expect(d.label).toBe("PRERELEASE ON LATEST");
  });

  test("the rollback job does not run for a prerelease, which never moved latest", () => {
    const src = readFileSync(WORKFLOW, "utf-8");
    const at = src.indexOf("\n  rollback:\n");
    expect(at).toBeGreaterThan(-1);
    const cond = src.slice(at).split("\n").find(l => l.trim().startsWith("if:")) ?? "";
    expect(cond).toContain("needs.release.outputs.mismatch == 'true'");
    expect(cond).toContain("!contains(needs.release.outputs.version, '-')");
  });

  test("the postflight script exits 0 for a candidate on next and 1 for one on latest", () => {
    const base = ["--phase", "postflight", "--root", fakeRoot(RC), "--budget-ms", "0"];
    const ok = run(SCRIPT, [...base, "--registry", fakeRegistry({
      versions: { "0.8.54": {}, [RC]: {} },
      "dist-tags": { latest: "0.8.54", next: RC },
    })]);
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toContain("dist-tags.next");
    const badArgs = [...base, "--registry", fakeRegistry({
      versions: { "0.8.54": {}, [RC]: {} },
      "dist-tags": { latest: RC, next: RC },
    })];
    const bad = run(SCRIPT, badArgs);
    expect(bad.code, bad.out).toBe(1);
    expect(bad.out).toContain("PRERELEASE ON LATEST");
    expect(run(mutantScript(), badArgs).code, "zeroing REFUSE_EXIT changed nothing").toBe(0);
  }, 180_000);

  test("registryState reads every dist-tag, not only latest", async () => {
    const base = fakeRegistry({
      versions: { [RC]: {} },
      "dist-tags": { latest: "0.8.54", next: RC },
    });
    const s = await registryState("rungate", fetch, base);
    expect(s.distTags?.next).toBe(RC);
    expect(s.latest).toBe("0.8.54");
  });
});
