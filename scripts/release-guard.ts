/**
 * The release pipeline's two gates, as one refusing script (#364).
 *
 * Usage:
 *   bun scripts/release-guard.ts --phase preflight [--tag v0.2.3] [--main-ref origin/main]
 *                                                    # a final also refuses unless HEAD is a soaked
 *                                                    # candidate's tree (ADR-036, lib/release-soak.ts)
 *   bun scripts/release-guard.ts --phase postflight
 *   bun scripts/release-guard.ts --phase dist-tag   # prints next or latest; no registry read;
 *                                                    # the workflow's Publish step uses it for --tag
 *
 * Prints one line on stdout saying what it read; refusals go to stderr and
 * exit non-zero. The decision itself lives in `lib/release-preflight.ts` so
 * there is one binding to mutate and so it can be exercised without a network
 * — this file is the trigger, nothing more.
 *
 * ONE PROPERTY THIS FILE MUST KEEP, asserted by test/release-guard.test.ts
 * (see .claude/rules/checks-must-be-able-to-fail.md): every non-zero exit
 * travels through REFUSE_EXIT or UNMEASURED_EXIT, each declared exactly once.
 * The test builds a mutant copy with both set to 0 and runs every negative
 * case twice — the real script stops, the mutant does not. An exit written as
 * a literal would slip past the mutation, and the case guarding it would stop
 * being distinguishable from one passing by accident.
 *
 * WHY THERE ARE TWO (#445, SC-6). A refusal is something the guard
 * ESTABLISHED: the version is already published, the tag disagrees with
 * package.json, the registry could not be read at all. UNMEASURED is the
 * postflight running out of budget with the version still absent, where "the
 * publish did not take effect" and "the packument has not propagated" are the
 * same observation. Both stop the job, and that is the recorded decision:
 * GitHub Actions offers a `run:` step no neutral outcome — the only way not
 * to fail is `continue-on-error`, which test/release-guard.test.ts forbids
 * and which would turn this file back into a job that reports a release it
 * never made. So the job still goes red; what changes is that the exit code
 * and the message distinguish "we know this went wrong" from "we could not
 * tell", instead of the second being reported as the first.
 *
 * Unlike `scripts/rook-review-scope.ts` this file DOES import from `lib/`,
 * and the mutant builder rewrites that specifier to an absolute path before
 * running the copy from a temp directory. A specifier it cannot see aborts
 * the build rather than letting the mutant die on module resolution — which
 * exits non-zero, and would read as the mutation having been rejected on the
 * merits.
 */

import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import {
  awaitRegistryServes,
  distTagFor,
  isNpmVersion,
  NPM_REGISTRY,
  parsePublishReceipt,
  postflightAnnotation,
  postflightDecision,
  preflightRefusal,
  registryState,
  staleBaseRefusal,
  type PublishReceipt,
} from "../lib/release-preflight";
import { resolveGitHubToken } from "../lib/github";
import { githubEvidence, type ReviewEvidence } from "../lib/release-review-evidence";
import { soakKind, soakLine, soakRefusal, type Git } from "../lib/release-soak";

/** The one exit code every established refusal travels through. */
export const REFUSE_EXIT = 1;

/** The one exit code every could-not-tell travels through. See the note above. */
export const UNMEASURED_EXIT = 2;

const PKG = "rungate";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function refuse(message: string): never {
  console.error(`RELEASE REFUSED: ${message}`);
  process.exit(REFUSE_EXIT);
}

/** Not a refusal. The guard looked and could not tell; it says so and stops. */
function unmeasured(message: string): never {
  console.error(`RELEASE UNCONFIRMED: ${message}`);
  process.exit(UNMEASURED_EXIT);
}

async function main(): Promise<void> {
  const root = arg("root") ?? join(import.meta.dir, "..");
  const phase = arg("phase");
  if (phase !== "preflight" && phase !== "postflight" && phase !== "dist-tag") {
    refuse("--phase must be preflight, postflight or dist-tag");
  }

  let treeVersion: string;
  try {
    treeVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).version;
  } catch (e) {
    refuse(`could not read package.json: ${(e as Error).message}`);
  }
  if (typeof treeVersion! !== "string") refuse("package.json has no version");

  // ADR-036 (#3592): the dist-tag this tree publishes to, for the workflow's
  // `npm publish --tag`. No registry read. A version npm would refuse gets no
  // tag, so the publish step cannot run on one the preflight would reject.
  if (phase === "dist-tag") {
    if (!isNpmVersion(treeVersion!)) {
      refuse(`package.json version ${JSON.stringify(treeVersion!)} is not a version npm will accept`);
    }
    console.log(distTagFor(treeVersion!));
    return;
  }

  // An unreachable registry throws out of registryState rather than
  // returning an empty reading, and the throw lands here as a refusal. A
  // release gate that cannot see the registry has not measured anything, and
  // "could not measure" must not read as "nothing wrong".
  // `--registry` exists so the test suite can drive every branch below
  // against a local stub rather than npm. It is a CLI flag and not an
  // environment variable on purpose: a knob that redirects where a release
  // gate looks belongs somewhere a reader of the workflow file can see it.
  // test/release-guard.test.ts asserts the workflow passes no `--registry`.
  const base = arg("registry") ?? NPM_REGISTRY;

  if (phase === "preflight") {
    let state;
    try {
      state = await registryState(PKG, fetch, base);
    } catch (e) {
      refuse(`could not read the registry: ${(e as Error).message}`);
    }
    const tag = (arg("tag") ?? "").replace(/^refs\/tags\//, "") || null;
    const no = preflightRefusal(treeVersion!, tag, state!);
    if (no) refuse(no);

    // ADR-036 row 4 (#3593): a final is a soaked candidate's tree. Git, not the
    // registry, answers it; a history that cannot be read is a refusal, not a
    // pass. A prerelease is the candidate and is not asked.
    const git: Git = (args, okCodes = [0]) => {
      const r = spawnSync("git", ["-C", root, ...args], { maxBuffer: 256 * 1024 * 1024 });
      if (r.error || r.status === null || !okCodes.includes(r.status)) {
        throw new Error(`git ${args.join(" ")} failed: ${r.error?.message ?? r.stderr?.toString().trim()}`);
      }
      return r.stdout;
    };
    const mainRef = arg("main-ref") ?? "origin/main";
    // ADR-036 amendment (#5256): a release changing only review tooling soaks for one
    // merge, on evidence read from GitHub with the workflow's token. No token or
    // repository in the environment is no reader, and no reader is a normal release.
    // `--github-api` exists so test/release-guard.test.ts can point it at a local stub, as
    // `--registry` does for npm; the workflow passes neither (asserted there).
    const token = resolveGitHubToken({ ...process.env }) ?? ""; // a copy: never the gh-login fallback, so no token is no reader
    const repo = process.env.GITHUB_REPOSITORY ?? "";
    const evidence: ReviewEvidence | undefined = token && repo ? githubEvidence(repo, token, fetch, arg("github-api") ?? undefined) : undefined;
    let soak: string | null;
    try {
      const kind = await soakKind(git, treeVersion!, mainRef, evidence);
      // ADR-036 amendment 2027-01-02 (#5468): the guard's own clock, never an argument a worker types.
      // A window pass prints its own line; soakLine would add "3 of 3" for merges that did not happen.
      let byWindow = false;
      soak = soakRefusal(git, treeVersion!, "HEAD", mainRef, kind, Math.floor(Date.now() / 1000), (line) => {
        byWindow = true;
        console.log(line);
      });
      if (distTagFor(treeVersion!) !== "next" && !byWindow) console.log(soakLine(kind));
    } catch (e) {
      refuse(`could not read the git history to check the soak: ${(e as Error).message}`);
    }
    if (soak!) refuse(soak!);

    // #3988: a prerelease is the candidate and is not asked for a soak, but its
    // base must not be behind main's workflows or its soak freezes at 0. Same
    // reader; a history it cannot read refuses, as the final's soak read does.
    if (distTagFor(treeVersion!) === "next") {
      let stale: string | null;
      try {
        const wf = (ref: string) => git(["rev-parse", `${ref}:.github/workflows`]).toString("utf-8").trim();
        const mergeBase = git(["merge-base", "HEAD", mainRef]).toString("utf-8").trim();
        const baseTree = wf(mergeBase);
        const mainTree = wf(mainRef);
        const touching = baseTree === mainTree
          ? []
          : git(["log", "--format=%H %s", `${mergeBase}..${mainRef}`, "--", ".github/workflows"])
              .toString("utf-8").split("\n").filter(Boolean)
              .map((l) => {
                const sp = l.indexOf(" ");
                return `${l.slice(0, Math.min(9, sp))}${l.slice(sp)}`;
              });
        stale = staleBaseRefusal(baseTree, mainTree, mainRef, touching);
      } catch (e) {
        refuse(`could not read the git history to check the candidate's base: ${(e as Error).message}`);
      }
      if (stale!) refuse(stale!);
    }
    console.log(
      `preflight OK: ${PKG}@${treeVersion!} is not on the registry ` +
        `(${state!.versions.length} published, latest ${state!.latest ?? "none"})`,
    );
    return;
  }

  // Postflight POLLS rather than reading once (#407). v0.3.0 published
  // cleanly and this step still refused, because it read the registry about a
  // second after the publish and the packument was still serving 0.2.1.
  // `--budget-ms` and `--delay-ms` exist so the test suite can drive the
  // exhaustion branch without two minutes (a candidate: twenty) of real sleep; the workflow passes
  // neither, which test/release-guard.test.ts asserts.
  const num = (name: string): number | undefined => {
    const raw = arg(name);
    return raw === null ? undefined : Number(raw);
  };
  let reading;
  try {
    reading = await awaitRegistryServes(PKG, treeVersion!, {
      base,
      budgetMs: num("budget-ms"),
      delayMs: num("delay-ms"),
    });
  } catch (e) {
    refuse(`could not read the registry: ${(e as Error).message}`);
  }
  // npm's own receipt for this publish, when the workflow captured it (#472).
  // An ABSENT flag is `null` and means "no receipt was available", which falls
  // back to #445's behaviour. An absent FILE is a refusal: the workflow asked
  // for a reading that could not be taken, and that is not the same as not
  // asking. Distinguishing the two is the whole of `.claude/rules/config-
  // access.md`'s Silent Default Substitution.
  const logPath = arg("publish-log");
  let receipt: PublishReceipt | null = null;
  if (logPath !== null) {
    try {
      receipt = parsePublishReceipt(PKG, readFileSync(logPath, "utf-8"));
    } catch (e) {
      refuse(`--publish-log ${logPath} could not be read: ${(e as Error).message}`);
    }
  }

  const decision = postflightDecision(PKG, treeVersion!, reading!, receipt);
  // The verdict, on a channel that leaves the log (#1563). Emitted BEFORE the
  // exits below, because `refuse` and `unmeasured` never return — and emitted
  // for every outcome, so the annotation's absence means the step did not
  // reach its decision rather than meaning the decision was fine.
  console.log(postflightAnnotation(decision));
  if (decision.outcome === "refused") refuse(decision.message);
  if (decision.outcome === "unmeasured") unmeasured(decision.message);
  console.log(`postflight OK: ${decision.message}`);
}

await main();
