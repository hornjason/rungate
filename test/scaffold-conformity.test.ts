import { resolve } from "path";
import { afterAll, setDefaultTimeout } from "bun:test";
import { githubProtectionProbe } from "../lib/branch-protection";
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
// The key is set only while the probe runs and cleared after, so no later file inherits it.
runBranchProtectionValidation(ROOT, {
  probe: async (slug) => {
    Reflect.set(globalThis, "__noNetworkAttemptOwner", "test/scaffold-conformity.test.ts");
    try {
      return await githubProtectionProbe(slug);
    } finally {
      Reflect.deleteProperty(globalThis, "__noNetworkAttemptOwner");
    }
  },
});
runWorkflowDriftValidation(ROOT);
runBoardKeysValidation(ROOT);
runInstructionSurfaceValidation(ROOT);
runFeatureManifestValidation(ROOT);

afterAll(() => writeFindingsReport(ROOT));
