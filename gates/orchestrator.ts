import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, statSync, unlinkSync, appendFileSync } from "fs";
import { join, dirname } from "path";
import { createHash, createHmac, randomBytes } from "crypto";
import { execSync } from "child_process";
import { WorkflowStateSchema, ACSchema, AfkBatchPlanSchema, REJECTED_SKIP_REASONS, ShipEvidenceSchema } from "./schema";
import { validateArtifactSchema } from "../lib/artifact-schema";
import { ZodError } from "zod";
import { createGitHubClient, addLabels, addComment, type GitHubClient } from "../lib/github";
import { computeACHash } from "../lib/workflow-security";
import { verifiedPush, leftWorkLocal, type PushOutcome } from "../lib/verified-push";
import { acProvenance, beginRun } from "./run-attribution";
import { unionNames } from "../lib/junit-checks";
import { checksPassedDigest } from "../lib/gate-refusal-currency";
import { recordStateWrite } from "../lib/trajectory";

/**
 * ADR-009 acHash over AC *definition* fields only.
 *
 * This projection + hash was duplicated verbatim at the scope-PASS site and
 * the writeWorkflowState site. #43 was an acHash bug; having two copies is
 * how a fix lands in one of them and not the other. Both now call this, and
 * this delegates to lib/workflow-security.ts so the shipped helper and the
 * production path cannot diverge (they previously did — the lib sorts, these
 * did not, so the "extracted" function computed a different hash than the
 * code it was extracted from).
 *
 * Verdict and evidence fields are excluded on purpose: gates populate them
 * after scope, and including them caused false mismatches.
 */
export function hashAcDefinitions(acs: Array<Record<string, unknown>>): string {
  return computeACHash(
    acs.map((ac) => ({
      id: ac.id, type: ac.type, statement: ac.statement,
      specElement: ac.specElement, threshold: ac.threshold,
      evidenceMethod: ac.evidenceMethod,
    })) as any,
  );
}

export interface GateResult {
  check: string;
  result: "PASS" | "FAIL" | "WARN";
  detail: string;
}

// ── Gate contract interfaces (SC-373) ─────────────────────────────────────

export interface WriteGateResultInput {
  sf: string;
  gate: string;
  passes: number;
  fails: number;
  warns: number;
  results: GateResult[];
  projectRoot?: string;
}

export interface InitWorkflowInput {
  issue: number;
  repo: string;
  issueRepo?: string;
  projectRoot: string;
  slug: string;
  issueGoal: string;
  sizing?: { predicted?: string; ceremonyTier?: string };
  sourceSpecs?: Array<{ path: string; citedInDiscovery: boolean; specElements?: string[] }>;
  bootstrappedFrom?: string;
  /** The coverage decision discovery made (#251). Null when it made none. */
  acCoverage?: {
    criteriaCount: number;
    acCount: number;
    covered: string[];
    deferrals: Array<{ specElement: string; reason: string; subIssue?: number }>;
    uncovered: string[];
  } | null;
  /**
   * The prior branch this run adopted work from, as detection reported it
   * (#288).
   *
   * Declared so it cannot be dropped again without a type error. ship.js has
   * passed this since the field existed, and nothing persisted it: the call
   * is assembled into a `bun -e` template string and evaluated at runtime, so
   * TypeScript never saw the excess property and the drop was silent.
   *
   * `undefined` and `null` are different. Absent means nothing looked;
   * `null` means detection ran and found none. Writing `null` for both is
   * what makes #185 and #223 so hard to investigate — prior-branch detection
   * leaves no trace, so every post-mortem reconstructs it from scratch.
   */
  priorWork?: {
    branch?: string;
    refName?: string;
    commitCount?: number | null;
    acStatus?: Array<{ id: string; status: string; evidence?: string }>;
  } | null;
}

interface WorkflowState {
  [key: string]: any;
}

function readState(sf: string): WorkflowState {
  return JSON.parse(readFileSync(sf, "utf-8"));
}

function writeState(sf: string, state: WorkflowState): void {
  const tmp = `${sf}.${process.pid}.tmp`;
  const json = JSON.stringify(state, null, 2);
  writeFileSync(tmp, json);
  try {
    JSON.parse(readFileSync(tmp, "utf-8"));
    const { renameSync } = require("fs");
    renameSync(tmp, sf);
  } catch {
    try { unlinkSync(tmp); } catch {}
    throw new Error("writeState produced invalid JSON");
  }
}

function gitSha(cwd?: string): string {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf-8", timeout: 5000, cwd }).trim();
  } catch {
    return "unknown";
  }
}

function isoNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

const PHASE_ADVANCE: Record<string, string> = {
  scope: "BUILD",
  verify: "SHIP",
  ship: "DONE",
};

export function writeGateResult(
  sf: string,
  gate: string,
  passes: number,
  fails: number,
  warns: number,
  results: GateResult[],
  projectRoot?: string,
  checksRun?: string[] | null,
  failedTestcases?: string[] | null,
): { resultVal: "PASS" | "FAIL"; attempt: number } {
  const state = readState(sf);
  let resultVal: "PASS" | "FAIL" = fails === 0 ? "PASS" : "FAIL";

  // #514: Block phase advance when non-OUTCOME ACs have FAIL verdicts
  if ((gate === "verify" || gate === "ship") && resultVal === "PASS") {
    const failedACs = (state.acs || []).filter(
      (ac: any) => ac.verdict === "FAIL" && ac.type !== "OUTCOME"
    );
    if (failedACs.length > 0) {
      resultVal = "FAIL";
      for (const ac of failedACs) {
        results.push({
          check: `ac-verdict-fail: ${ac.id}`,
          result: "FAIL",
          detail: `${ac.id} has FAIL verdict`,
        });
      }
      fails += failedACs.length;
    }
  }

  const prev = state.gates?.[gate]?.attempt ?? 0;
  const attempt = prev + 1;
  const ts = isoNow();
  // #531. The TREE UNDER TEST, not the project root. `commitSha` is read back
  // by three gate checks to build "what did this branch change", and on a
  // worktree run `projectRoot` is the main checkout — which is sitting on
  // whatever branch somebody left it on. Run `wf_e230fddc-a71` recorded the
  // tip of an unrelated branch and the gate then refused over a Dockerfile
  // and seven `.tsx` files the shipped branch has never contained. The state
  // named the right tree the whole time; the writer read HEAD from somewhere
  // else. Same precedent as the test census at
  // `gates/gate-executor.ts`'s `censusRoot`.
  //
  // `treeUnderTest` comes out of the state file, so it is a state-controlled
  // working directory. Three things bound that, and they are written down
  // because "it was already like this" is not a containment argument:
  // `gitSha` spawns a FIXED command and passes the path as `cwd`, not into a
  // shell, so there is nothing to inject; it is the same value `treeRoot()`
  // already hands to the three diff reads and `censusRoot` to the census, so
  // this introduces no new trust; and a path that is not a git tree yields
  // `"unknown"`, which `lib/branch-diff.ts` refuses by name rather than
  // sending to git as a revision.
  const sha = gitSha(state.treeUnderTest || projectRoot);

  const failures = results.filter(r => r.result === "FAIL");

  // #532. Every check this run reported a verdict for, PASS and FAIL alike.
  // The ship gate re-runs the verify checks, so a `verify checks >` name
  // missing from `gates.ship.failures` means either it passed there or ship
  // never ran it — opposite facts, and the failure list cannot tell them
  // apart. This is the positive witness that can.
  //
  // It is NOT `results.map(...)`: bun prints no `(pass)` markers, so
  // `results` is a failure list and a `checksRun` built from it would retire
  // nothing on any run that has ever happened. The names come from the
  // JUnit report the gate run wrote (lib/junit-checks.ts); the union below
  // adds the verdicts this function appends after the caller read them.
  //
  // `undefined` and `null` are both "this gate said nothing about what it
  // ran", and the field is left OFF rather than written empty — an empty
  // list says the gate ran nothing, which is a claim, and a wrong one.
  const measuredChecks = unionNames(checksRun ?? null, results.map(r => r.check));

  // #2692. What passed, computed here from the verdicts rather than left for
  // the gate's agent to infer from `failures`: a check it dropped from its
  // failed list read as passed. A FAIL or WARN verdict is not a pass, and with
  // no `checksRun` reading there is no list, as there is no `checksRun`.
  //
  // #2695 review: `checksRun`'s names come from the JUnit report, and the
  // console parser cuts a failing title at " [", so its verdict can carry a
  // shorter name than the testcase. The report's own failed testcases are
  // subtracted too, so a failing test is never passed under its full name.
  const notPassed = new Set([
    ...results.filter(r => r.result !== "PASS").map(r => r.check),
    ...(failedTestcases ?? []),
  ]);
  const passedChecks = measuredChecks === null ? null : measuredChecks.filter(c => !notPassed.has(c));

  state.gates = state.gates || {};
  state.gates[gate] = {
    result: resultVal,
    attempt,
    failures,
    ...(measuredChecks === null ? {} : { checksRun: measuredChecks }),
    ...(passedChecks === null ? {} : { checksPassed: passedChecks, checksPassedDigest: checksPassedDigest(passedChecks) }),
    ts,
    commitSha: sha,
  };
  state.updatedTs = ts;
  state.changelog = state.changelog || [];
  state.changelog.push({
    ts,
    event: `gate-${gate}`,
    detail: `${passes} pass, ${fails} fail, ${warns} warn`,
    actor: "gate-runner",
  });

  // ADR-009: Record AC hash at scope PASS for cross-gate consistency
  // Hash only AC definitions (inputs), not verdicts/evidence (outputs populated by gates)
  if (gate === "scope" && resultVal === "PASS") {
    state.gates.scope.acHash = hashAcDefinitions(state.acs || []);
  }

  if (gate === "ship" && resultVal === "PASS") {
    state.mergeCommitSha = sha;
  }

  // #514 SC-2: Ship gate failure resets phase to VERIFY for re-iteration
  if (gate === "ship" && resultVal === "FAIL") {
    state.phase = "VERIFY";
    state.changelog.push({
      ts,
      event: "ship-fail-regression",
      detail: "Ship gate FAIL — resetting to VERIFY for re-iteration",
      actor: "gate-runner",
    });
  }

  const next = resultVal === "PASS" ? PHASE_ADVANCE[gate] : undefined;
  if (next) {
    state.phaseTimings = state.phaseTimings || {};
    const currentPhase = state.phase;
    const currentTimings = state.phaseTimings[currentPhase] || [];
    if (currentTimings.length > 0) {
      currentTimings[currentTimings.length - 1].exitedTs = ts;
    }
    state.phaseTimings[currentPhase] = currentTimings;

    state.phaseTimings[next] = (state.phaseTimings[next] || []).concat([
      { enteredTs: ts, source: "gate-runner" },
    ]);
    state.phase = next;
  }

  writeState(sf, state);
  return { resultVal, attempt };
}

import { ensureGateSalt, gateSaltPath } from "../lib/paths";

const GATE_SALT_PATH = gateSaltPath();

export function generateHmac(sf: string, slug: string, issue: number, projectRoot?: string): string {
  // Creation + chmod moved to ensureGateSalt() so every reader shares one
  // definition. Inlined here, it made the salt's existence a side effect of
  // this function having run, which other tests were silently relying on.
  const salt = readFileSync(ensureGateSalt(), "utf-8").trim();
  const sha = gitSha(projectRoot);
  const input = `${slug}:${issue}:PASS:${sha}`;
  const hash = createHmac("sha256", salt).update(input).digest("hex").slice(0, 16);

  const state = readState(sf);
  state.gates = state.gates || {};
  state.gates.ship = state.gates.ship || {};
  state.gates.ship.hash = hash;
  writeState(sf, state);

  return hash;
}

export function runConvergence(
  sf: string,
  gate: string,
  resultVal: string,
  ceremonyProfilePath: string,
): { action: "circuit-break" | "stall" | "loop-back" | "skip"; iteration?: number } {
  if (gate !== "verify" || resultVal !== "FAIL") {
    return { action: "skip" };
  }

  const state = readState(sf);
  const profile = JSON.parse(readFileSync(ceremonyProfilePath, "utf-8"));
  const tier = state.sizing?.ceremonyTier || "STANDARD";
  const maxIter = profile.tiers?.[tier]?.maxIterations ?? 5;

  const loopbacks = (state.changelog || []).filter(
    (e: any) => e.event === "iteration-loopback",
  );
  const iterCount = loopbacks.length;

  const failNames = (state.gates?.verify?.failures || [])
    .map((f: any) => f.check)
    .sort()
    .join(",");

  // Read previous hash BEFORE appending new one
  let prevHash = "";
  if (iterCount >= 1) {
    prevHash = loopbacks[loopbacks.length - 1]?.failureHash || "";
  }

  const ts = isoNow();
  const newIter = iterCount + 1;

  state.changelog = state.changelog || [];
  state.changelog.push({
    ts,
    event: "iteration-loopback",
    detail: `iteration ${newIter} — failures: ${failNames}`,
    failureHash: failNames,
    actor: "gate-runner",
  });

  // Circuit breaker
  if (newIter >= maxIter) {
    state.phaseTimings = state.phaseTimings || {};
    const currentPhase = state.phase;
    const currentTimings = state.phaseTimings[currentPhase] || [];
    if (currentTimings.length > 0) {
      currentTimings[currentTimings.length - 1].exitedTs = ts;
    }
    state.phaseTimings[currentPhase] = currentTimings;
    state.phaseTimings["CIRCUIT_BREAK"] = [{ enteredTs: ts, source: "gate-runner" }];
    state.phase = "CIRCUIT_BREAK";
    writeState(sf, state);
    return { action: "circuit-break", iteration: newIter };
  }

  // Stall detection
  if (prevHash && prevHash === failNames) {
    state.changelog.push({
      ts,
      event: "council-recommended",
      detail: "same failure hash in consecutive iterations — consider council review",
      actor: "gate-runner",
    });
  }

  // Loop back to BUILD
  state.phaseTimings = state.phaseTimings || {};
  const currentPhase = state.phase;
  const currentTimings = state.phaseTimings[currentPhase] || [];
  if (currentTimings.length > 0) {
    currentTimings[currentTimings.length - 1].exitedTs = ts;
  }
  state.phaseTimings[currentPhase] = currentTimings;

  const buildTimings = state.phaseTimings["BUILD"] || [];
  state.phaseTimings["BUILD"] = buildTimings.concat([
    { enteredTs: ts, source: "gate-runner", iteration: buildTimings.length + 1 },
  ]);
  state.phase = "BUILD";
  writeState(sf, state);

  const isStall = prevHash !== "" && prevHash === failNames;
  return { action: isStall ? "stall" : "loop-back", iteration: newIter };
}

export function generateShipEvidence(
  sf: string,
  workDir: string,
  issue: number,
  issueRepo: string,
  passes: number,
  fails: number,
  warns: number,
): string | null {
  const state = readState(sf);
  const sha = gitSha();
  const ts = isoNow();

  const loopbacks = (state.changelog || []).filter(
    (e: any) => e.event === "iteration-loopback",
  );
  const iterCount = loopbacks.length + 1;
  const predicted = state.sizing?.predicted || "unknown";

  const acEvidence = (state.acs || []).map((ac: any) => ({
    criterion: `${ac.id}: ${ac.statement}`,
    result: ac.verdict || "SKIP",
    detail: ac.evidence?.content || ac.evidence || "no evidence",
  }));

  // Auto-push, BEFORE the evidence is written (#213).
  //
  // The order is the point. This used to be the last thing the function did,
  // inside `try { … } catch {}`, and `runGate` only calls this function once
  // the ship gate has already recorded PASS — so a rejected push, an unset
  // upstream, or a push that reached no remote all produced a run that
  // reported success with the commit still on the local branch, and left no
  // trace anywhere a human or a later gate would look.
  //
  // Running it first means the outcome lands in ship-evidence.json, which is
  // the artefact the run is judged by. It still does not fail the gate: the
  // verdict was reached before this function was called, and inventing a
  // second place for a gate to fail would hide the first. Recorded and loud,
  // not fatal.
  //
  // GATE_PASSED_PUSH is carried over verbatim: scripts/git-hooks/pre-push
  // reads it and skips re-running the gates when the SHA matches the one the
  // ship gate recorded. #213's body calls it "set here and read nowhere" —
  // that is wrong, and dropping it would make every gate-passed push re-run
  // the whole suite from inside the hook.
  // The tree is process.cwd(), deliberately, and NOT `state.projectRoot`.
  // Two reasons, and the second is the one that settles it:
  //
  //  - `mergeCommitSha` above comes from `gitSha()` with no argument, which is
  //    process.cwd(). A push from a different tree would confirm a remote
  //    against a SHA this evidence never measured — the two have to be the
  //    same repo or the artefact contradicts itself.
  //  - `state.projectRoot` is a value read out of workflow-state.json. Letting
  //    a field in a state file choose which repository a `git push` runs
  //    against is a privileged operation taking its target from data, and the
  //    code this replaces did not do that. Minimal scope: keep the tree the
  //    old call used.
  //
  // `verifiedPush` is total and documented not to throw, but this is
  // post-verdict bookkeeping and the old code could not crash the run no
  // matter what. An unexpected throw is recorded as UNMEASURED, which
  // `leftWorkLocal` already treats as "work may be local" — fail closed.
  let pushOutcome: PushOutcome | null = null;
  if (issueRepo && issue > 0) {
    try {
      // `expectRepo` is the other half of the cwd decision above (#430). The
      // tree is process.cwd() for the reasons given, and `issueRepo` says
      // which repository the run believes it is shipping — so the two are
      // compared rather than assumed to agree. A fixture `issueRepo` run from
      // a real checkout, which is what test/contract.test.ts was doing, now
      // refuses instead of pushing.
      pushOutcome = verifiedPush(process.cwd(), {
        env: { ...process.env, GATE_PASSED_PUSH: "1" },
        expectRepo: issueRepo,
      });
    } catch (e: any) {
      pushOutcome = {
        kind: "unmeasured",
        detail: `the auto-push threw (${e?.name ?? typeof e}), so whether the commit reached ` +
          `the remote is unknown. UNMEASURED is not PASS.`,
      };
    }
  }
  if (pushOutcome) {
    const line = `Auto-push: ${pushOutcome.kind} — ${pushOutcome.detail}`;
    if (leftWorkLocal(pushOutcome)) {
      console.error(`\n⚠️  SHIP EVIDENCE MAY DESCRIBE A COMMIT THAT IS NOT ON THE REMOTE`);
      console.error(`    ${line}`);
    } else {
      console.log(line);
    }
  }

  const evidence = {
    contractVersion: "1.0",
    issueNumber: issue,
    gateOut: { status: "PASS" as const, evidence: acEvidence },
    mergeCommitSha: sha,
    capturedAt: ts,
    iterationCount: iterCount,
    sizing: { predicted, actual: predicted },
    // Absent when there was no issue to ship against, which is the one case
    // where no push was attempted. Absent and "attempted, outcome unknown"
    // must not look the same — that equivalence is the whole of #213.
    ...(pushOutcome ? { push: pushOutcome, pushLeftWorkLocal: leftWorkLocal(pushOutcome) } : {}),
  };

  // #2255 / SC-2770: checked against its one contract before it is written,
  // as prove-evidence.json is (#1559). An artifact the schema refuses is not
  // written, and the fields are named. The gate's verdict is untouched: by
  // here the ship gate has already passed and the push has happened, and the
  // missing artifact is the visible consequence.
  const evidencePath = join(workDir, "ship-evidence.json");
  const violations = validateArtifactSchema(evidence, ShipEvidenceSchema);
  if (violations.length > 0) {
    console.error("ship gate: ship-evidence.json NOT written — it fails ShipEvidenceSchema (SC-2770):");
    for (const v of violations) console.error(`  - ${v}`);
  } else {
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  }

  // GitHub: add shipped label + post comment via Octokit (best-effort, fire-and-forget)
  // Uses POST additive label strategy (D-5) — never PUT/replace
  //
  // Not when the contract refused the artifact (#2255): labelling the issue
  // shipped and posting "Ship Complete" beside a refusal is a public success
  // report the run's own record contradicts, and a label is harder to take
  // back than to withhold.
  if (violations.length > 0 && issueRepo && issue > 0) {
    console.error(`ship gate: #${issue} NOT labelled shipped and no Ship Complete comment posted — the evidence was not recorded`);
  }
  if (violations.length === 0 && issueRepo && issue > 0) {
    try {
      const github = createGitHubClient();
      addLabels(github, issueRepo, issue, ["shipped"]).catch(() => {});

      const scTable = (state.acs || [])
        .map((ac: any) => `| ${ac.id} | ${ac.verdict || "SKIP"} | ${ac.evidence?.content || "—"} |`)
        .join("\n");

      const commentBody = [
        "## Ship Complete (automated)\n",
        `**Commit:** ${sha}`,
        `**Gate:** ${passes} pass, ${fails} fail, ${warns} warn\n`,
        "### SC Results",
        "| SC | Verdict | Evidence |",
        "|---|---|---|",
        scTable,
        "\nChain mode — issue stays open for /prove.",
      ].join("\n");

      addComment(github, issueRepo, issue, commentBody).catch(() => {});
    } catch {}
  }

  return violations.length > 0 ? null : evidencePath;
}

const GATE_PENDING_PATH = join(
  process.env.HOME || "",
  ".claude",
  "MEMORY",
  "STATE",
  "gate-pending.json",
);

export function writeGateSummary(
  gate: string,
  passes: number,
  fails: number,
  warns: number,
  results: GateResult[],
  issue: number,
  slug: string,
  sessionId: string,
): "BLOCKED" | "ALL CLEAR" {
  console.log("-----------------------------------");
  console.log(`${gate} GATE: ${passes} pass, ${fails} fail, ${warns} warn`);

  if (fails > 0) {
    mkdirSync(dirname(GATE_PENDING_PATH), { recursive: true });
    const failItems = results
      .filter(r => r.result === "FAIL")
      .map(r => ({ check: r.check, detail: r.detail }));

    const pending = {
      session_id: sessionId || "unknown",
      gate,
      issue,
      slug,
      failures: failItems,
      strike_count: 0,
      max_strikes: 3,
      outcome_ac_failure: false,
      created_at: isoNow(),
      expires_ts: Math.floor(Date.now() / 1000) + 14400,
    };

    writeFileSync(GATE_PENDING_PATH, JSON.stringify(pending, null, 2));
    console.log("BLOCKED");
    return "BLOCKED";
  }

  try { unlinkSync(GATE_PENDING_PATH); } catch {}
  console.log("ALL CLEAR");
  return "ALL CLEAR";
}

// ── acHash field-level diff (#43) ────────────────────────────────────────

export interface AcHashDiffResult {
  changed: boolean;
  changedFields: Array<{ acId: string; field: string; before: unknown; after: unknown }>;
}

/**
 * Compare AC definition fields between the scope-time hash snapshot and the current ACs.
 * Logs field-level diff showing exactly which AC fields changed, enabling root-cause
 * diagnosis when acHash mismatches occur.
 */
export function diffAcHashFields(
  scopeAcDefs: Array<Record<string, unknown>>,
  currentAcs: Array<Record<string, unknown>>,
): AcHashDiffResult {
  const HASH_FIELDS = ["id", "type", "statement", "specElement", "threshold", "evidenceMethod"] as const;
  const changedFields: AcHashDiffResult["changedFields"] = [];

  const currentDefs = currentAcs.map((ac) => {
    const def: Record<string, unknown> = {};
    for (const f of HASH_FIELDS) def[f] = ac[f];
    return def;
  });

  // Length mismatch
  if (scopeAcDefs.length !== currentDefs.length) {
    changedFields.push({
      acId: "*",
      field: "count",
      before: scopeAcDefs.length,
      after: currentDefs.length,
    });
  }

  // Per-AC field comparison
  const maxLen = Math.max(scopeAcDefs.length, currentDefs.length);
  for (let i = 0; i < maxLen; i++) {
    const before = scopeAcDefs[i];
    const after = currentDefs[i];
    if (!before || !after) continue;
    for (const field of HASH_FIELDS) {
      const bVal = JSON.stringify(before[field]);
      const aVal = JSON.stringify(after[field]);
      if (bVal !== aVal) {
        changedFields.push({
          acId: String(after.id ?? before.id ?? `index-${i}`),
          field,
          before: before[field],
          after: after[field],
        });
      }
    }
  }

  return { changed: changedFields.length > 0, changedFields };
}

// ── Write-time Zod validation (#453) ─────────────────────────────────────

export function writeWorkflowState(sf: string, state: Record<string, unknown>): void {
  try {
    WorkflowStateSchema.passthrough().parse(state);
  } catch (err) {
    if (err instanceof ZodError) {
      const messages = err.issues.map(issue => {
        if (issue.code === "invalid_value") {
          // zod 4 reports an enum miss as `invalid_value` and drops `received`;
          // the offending value is read back from the state itself.
          let received: unknown = state;
          for (const key of issue.path) received = (received as Record<PropertyKey, unknown> | undefined)?.[key];
          return `${issue.path.join(".")}: expected one of [${issue.values.join(", ")}], got ${JSON.stringify(received)}`;
        }
        return `${issue.path.join(".")}: ${issue.message}`;
      });
      throw new Error(`Workflow state validation failed:\n${messages.join("\n")}`);
    }
    throw err;
  }

  // ADR-009: Recompute acHash when ACs are modified through writeWorkflowState.
  // Root cause: heal agents modify AC definition fields (statement, evidenceMethod, threshold)
  // between scope and verify/ship gates, causing false hash mismatches. writeWorkflowState is
  // the authorized modification path — it recomputes acHash from definition fields only,
  // excluding mutable verdict and evidence fields, keeping the hash stable.
  const gates = state.gates as Record<string, any> | undefined;
  const acs = state.acs as Array<Record<string, unknown>> | undefined;
  if (gates?.scope?.acHash && acs?.length) {
    gates.scope.acHash = hashAcDefinitions(acs);
  }

  // #60 — the one door every state write goes through, which is why the
  // mutation record lives here rather than at the call sites. Read BEFORE the
  // write, because afterwards there is nothing left to diff against.
  //
  // `null` for a first write, not an empty object: "there was no prior state"
  // and "the prior state was empty" are different facts and only one of them
  // is an initial write. A read that throws is also `null` and that is a
  // deliberate loss — a corrupt prior state must not stop this write, and the
  // row it produces says `<initial write>`, which is wrong but visibly so
  // beside a run that already has rows.
  let before: Record<string, unknown> | null = null;
  try {
    before = existsSync(sf) ? (JSON.parse(readFileSync(sf, "utf-8")) as Record<string, unknown>) : null;
  } catch {
    before = null;
  }

  writeState(sf, state as WorkflowState);
  recordStateWrite(sf, before, state, process.env.RUNGATE_AGENT_LABEL || undefined);
}

// ── Structured workflow authoring (#454) ─────────────────────────────────

export function initWorkflow(sf: string, opts: InitWorkflowInput): void {
  const ts = isoNow();

  // Claim the directory before writing into it (#288). The stamp and the
  // sweep are one action on purpose: a marker written without the sweep
  // leaves the previous run's findings sitting beside a marker claiming the
  // directory belongs to this one, which is worse than no marker at all.
  const marker = beginRun(dirname(sf), { issue: opts.issue, slug: opts.slug });

  const state: Record<string, any> = {
    schemaVersion: 2,
    runId: marker.runId,
    issue: opts.issue,
    repo: opts.repo,
    issueRepo: opts.issueRepo || opts.repo,
    projectRoot: opts.projectRoot,
    slug: opts.slug,
    issueGoal: opts.issueGoal,
    phase: "GOAL",
    acs: [],
    gates: {},
    changelog: [],
    startTs: ts,
    updatedTs: ts,
  };

  if (opts.sizing) state.sizing = opts.sizing;
  if (opts.sourceSpecs) state.sourceSpecs = opts.sourceSpecs;
  if (opts.bootstrappedFrom) state.bootstrappedFrom = opts.bootstrappedFrom;
  // Written even when the run covered everything: "six ACs for six criteria,
  // nothing deferred" is the reading that makes a short AC list legible, and
  // an absent record would leave it looking exactly like a silent drop (#251).
  if (opts.acCoverage) state.acCoverage = opts.acCoverage;
  // `in`, not truthiness: an explicit null is detection reporting that it
  // looked and found nothing, which is a measurement and is recorded. An
  // absent key is nobody having looked (#288).
  if ("priorWork" in opts) {
    state.priorWork = opts.priorWork;
    const provenance = acProvenance(opts.priorWork);
    if (provenance) state.acProvenance = provenance;
  }

  WorkflowStateSchema.passthrough().parse(state);
  mkdirSync(dirname(sf), { recursive: true });
  writeState(sf, state);
}

export function writeACs(sf: string, acs: Array<{
  id: string;
  type?: string;
  statement: string;
  threshold?: { op: string; value: string | number; unit?: string };
  evidenceMethod?: { type: string; command?: string };
  specElement?: string;
}>): void {
  const state = readState(sf);

  state.acs = acs.map(ac => {
    const enriched = { ...ac, evidence: null, verdict: "PENDING" as const };
    const result = ACSchema.safeParse(enriched);
    if (!result.success) {
      const issues = result.error.issues.map(i => i.message).join('; ');
      console.warn(`WARN: AC ${ac.id} has validation issues (will be caught at gate time): ${issues}`);
    }
    return enriched as (typeof state.acs)[number];
  });

  writeState(sf, state);
}

// ── AFK batch plan helpers (#468) ──────────────────────────────────────

const AFK_BATCH_FILE = "afk-batch.json";

function readBatchPlan(dir: string): any {
  const fp = join(dir, AFK_BATCH_FILE);
  return JSON.parse(readFileSync(fp, "utf-8"));
}

function writeBatchPlanFile(dir: string, plan: any): void {
  AfkBatchPlanSchema.parse(plan);
  const fp = join(dir, AFK_BATCH_FILE);
  writeFileSync(fp, JSON.stringify(plan, null, 2));
}

export function initBatchPlan(dir: string, planned: number[]): void {
  mkdirSync(dir, { recursive: true });
  const plan = {
    approvedAt: isoNow(),
    planned,
    shipped: [],
    skipped: [],
    inProgress: null,
  };
  writeBatchPlanFile(dir, plan);
}

export function recordBatchShipped(dir: string, issue: number): void {
  const plan = readBatchPlan(dir);
  if (!plan.shipped.includes(issue)) {
    plan.shipped.push(issue);
  }
  if (plan.inProgress === issue) {
    plan.inProgress = null;
  }
  writeBatchPlanFile(dir, plan);
}

export function recordBatchSkipped(dir: string, issue: number, reason: string, delegationAction?: string): void {
  // Enforce rejection rules before mutating state
  if (REJECTED_SKIP_REASONS.includes(reason.toLowerCase())) {
    throw new Error(`Rejected skip reason: "${reason}" — must delegate instead`);
  }
  const plan = readBatchPlan(dir);
  const entry: any = { issue, reason };
  if (delegationAction !== undefined) {
    entry.delegationAction = delegationAction;
  }
  plan.skipped.push(entry);
  if (plan.inProgress === issue) {
    plan.inProgress = null;
  }
  writeBatchPlanFile(dir, plan);
}

// #513: Mark ACs without evidenceMethod.command as SKIP
export function markCommandlessACsAsSkip(sf: string): number {
  const state = readState(sf);
  let count = 0;
  for (const ac of state.acs || []) {
    if (ac.verdict && ac.verdict !== "PENDING") continue;
    if (!ac.evidenceMethod?.command) {
      ac.verdict = "SKIP";
      ac.evidence = { type: "manual-attestation", content: "No evidenceMethod.command defined" };
      count++;
    }
  }
  if (count > 0) writeState(sf, state);
  return count;
}

export function validateBatchComplete(dir: string): { complete: boolean; missing: number[] } {
  const plan = readBatchPlan(dir);
  const resolved = new Set([
    ...plan.shipped,
    ...plan.skipped.map((s: any) => s.issue),
  ]);
  const missing = plan.planned.filter((n: number) => !resolved.has(n));
  return { complete: missing.length === 0, missing };
}
