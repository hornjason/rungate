/**
 * Covers CRC-C2 (CODE-REVIEW-CONVERGENCE-SPEC.md), #3655, ADR-032:
 * a pull request cannot merge while a bug-review or security-review finding is
 * open.
 *
 * Two halves, two mechanisms, both read here by the code that gates a tree:
 *   - bug review: `ai-review` is a required context and `ai-review-threads`
 *     opens a thread per finding, and `required_conversation_resolution` makes
 *     an open thread refuse the merge (`readFindingDisposition`, PROTECT-2);
 *   - security review: the `CodeQL` result check is a required context, so a
 *     critical or high alert refuses the merge (`readSecurityGate`, PROTECT-3).
 *
 * What this test does NOT do is read GitHub: the protection endpoint answers
 * 404 to the worker's token, and a test that needs the network is not a test
 * CI can run. The required set below is the one the helm read from the API and
 * recorded on #3655 (2026-12-09, after it added `CodeQL`); whether the live
 * rule still holds that set is what `rungate protect` / PROTECT-3 report on
 * every run, and the tests here prove those readers refuse the set minus each
 * half.
 */
import { describe, expect, test } from "bun:test";
import { join } from "path";
import {
  readFindingDisposition,
  readSecurityGate,
  readSecurityPass,
  readThreadProducer,
  type ProtectionFacts,
} from "../lib/branch-protection";

const ROOT = join(import.meta.dir, "..");

/** main's required contexts as recorded on #3655, 2026-12-09 21:56Z (strict). */
const MAIN_REQUIRED = ["test", "ai-review", "closing-references", "ai-review-answered", "CodeQL"];

function facts(over: Partial<ProtectionFacts> = {}): ProtectionFacts {
  return {
    slug: "hornjason/rungate",
    branch: "main",
    strict: true,
    ownerType: "User",
    contexts: MAIN_REQUIRED,
    mergeQueueEnabled: null,
    conversationResolution: true,
    unreadable: null,
    statusChecks: "required-checks",
    ...over,
  };
}

describe("CRC-C2: a pull request cannot merge while a bug-review or security-review finding is open", () => {
  const pass = readSecurityPass(ROOT);
  const producer = readThreadProducer(ROOT);

  test("CRC-C2: this tree runs both review passes, readable, so both halves are owed", () => {
    expect(pass.unmeasured, "an unread pass would clear the security gate vacuously").toBeNull();
    expect(pass.present).toBe(true);
    expect(producer.unmeasured, "an unread tree would clear the thread gate vacuously").toBeNull();
    expect(producer.produces).toBe(true);
  });

  test("CRC-C2: the security half holds — CodeQL required, a critical or high alert refuses the merge", () => {
    expect(readSecurityGate(facts(), pass).verdict).toBe("PASS");
  });

  test("CRC-C2: the security half fails without CodeQL, the state main was in until 2026-12-09", () => {
    const without = MAIN_REQUIRED.filter(c => c !== "CodeQL");
    const r = readSecurityGate(facts({ contexts: without }), pass);
    expect(r.verdict).toBe("FAIL");
    expect(r.reason).toContain("CodeQL is not a required context");
  });

  test("CRC-C2: the bug half holds — threads are opened, and an open thread refuses the merge", () => {
    expect(readFindingDisposition(facts(), producer).verdict).toBe("PASS");
    expect(MAIN_REQUIRED).toContain("ai-review");
    expect(MAIN_REQUIRED).toContain("ai-review-answered");
  });

  test("CRC-C2: the bug half fails with conversation resolution off, the state of 2026-11-07", () => {
    expect(readFindingDisposition(facts({ conversationResolution: false }), producer).verdict).toBe("FAIL");
  });

  test("CRC-C2: an unreadable protection reading is UNMEASURED for both halves, never a pass", () => {
    const blind = facts({ contexts: [], conversationResolution: null, unreadable: "404 from the API" });
    expect(readSecurityGate(blind, pass).verdict).toBe("UNMEASURED");
    expect(readFindingDisposition(blind, producer).verdict).toBe("UNMEASURED");
  });
});
