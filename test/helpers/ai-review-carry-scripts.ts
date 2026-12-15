/**
 * The generated carry and persist scripts, for a suite that runs them rather
 * than reads a workflow. A suite that names a workflow emitter joins the
 * census-routing population, which is capped at a quarter of the suites on disk
 * (`test/census-routing.test.ts`, #1927); this helper is not a suite, so the
 * suite that runs the scripts stays out of it. A namespace import keeps a
 * missing export a failure of the one case that calls it.
 */
import * as step from "../../lib/scaffold/ai-review-step.ts";

export const carryScript = (): string => step.buildCarryScript();
export const persistScript = (): string => step.buildPersistScript();
export const ledgerAssembleJq = (): string => step.AI_REVIEW_LEDGER_ASSEMBLE_JQ;
