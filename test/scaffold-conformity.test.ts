import { resolve } from "path";
import { afterAll, setDefaultTimeout } from "bun:test";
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
Reflect.set(globalThis, "__noNetworkAttemptOwner", "test/scaffold-conformity.test.ts");
runBranchProtectionValidation(ROOT);
runWorkflowDriftValidation(ROOT);
runBoardKeysValidation(ROOT);
runInstructionSurfaceValidation(ROOT);
runFeatureManifestValidation(ROOT);

afterAll(() => writeFindingsReport(ROOT));
