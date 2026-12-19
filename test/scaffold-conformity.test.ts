import { resolve } from "path";
import { afterAll, setDefaultTimeout } from "bun:test";
import { githubProtectionProbe, guardedProtectionFacts } from "../lib/branch-protection";
import { CONFORMITY_TEST_BUDGET_MS, runScaffoldConformity, runSpecDiscovery, runSpecDrift, runDocHygiene, runFallowCheck, runAgentFileValidation, runDirectoryValidation, runPackageValidation, runTsconfigValidation, runConfigAccessValidation, runPromptConfigAccessValidation, runSuccessDocValidation, runAiReviewValidation, runBranchProtectionValidation, runWorkflowDriftValidation, runBoardKeysValidation, runInstructionSurfaceValidation, runFeatureManifestValidation, writeFindingsReport } from "../lib/conformity";

const ROOT = resolve(import.meta.dir, "..");

setDefaultTimeout(CONFORMITY_TEST_BUDGET_MS);

runScaffoldConformity(ROOT);
runSpecDiscovery(ROOT);
runSpecDrift(ROOT);
runDocHygiene(ROOT);
runFallowCheck(ROOT);
runAgentFileValidation(ROOT);
runDirectoryValidation(ROOT);
runPackageValidation(ROOT);
runTsconfigValidation(ROOT);
runConfigAccessValidation(ROOT);
runPromptConfigAccessValidation(ROOT);
runSuccessDocValidation(ROOT);
runAiReviewValidation(ROOT);
// PROTECT-1 reads the branch protection from api.github.com after an await inside octokit, so
// the no-network job sees no frame of this file on the call: this says whose read it is (#3977).
// The owner follows this probe's own async chain (the preload's AsyncLocalStorage), so a read
// another file starts meanwhile is not charged here (#4032). Absent without the preload.
runBranchProtectionValidation(ROOT, {
  probe: (slug) => {
    const guarded = guardedProtectionFacts(slug, process.env);
    if (guarded) return Promise.resolve(guarded);
    const run = Reflect.get(globalThis, "__noNetworkOwnerRun") as undefined | (<T>(file: string, fn: () => T) => T);
    const read = () => githubProtectionProbe(slug);
    return run ? run("test/scaffold-conformity.test.ts", read) : read();
  },
});
runWorkflowDriftValidation(ROOT);
runBoardKeysValidation(ROOT);
runInstructionSurfaceValidation(ROOT);
runFeatureManifestValidation(ROOT);

afterAll(() => writeFindingsReport(ROOT));
