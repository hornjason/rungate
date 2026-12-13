/**
 * lib/brief-precedence.ts: the notice an implement agent is handed and the
 * refusal for a reply that worked from a relayed request instead of the brief.
 *
 * Kept from the deleted test/implement-brief-precedence.test.ts (#4205): its
 * cases that read workflows/ship.js went with the pipeline, and the library
 * half stays because the library does.
 */

import { describe, expect, test } from "bun:test";

import { TASK_SOURCES, briefPrecedenceNotice, taskSourceRefusal } from "../lib/brief-precedence";

describe("briefPrecedenceNotice: a relayed request does not replace the brief", () => {
  test("says the brief is the task, names the relay and the brief's own path", () => {
    const notice = briefPrecedenceNotice("/p/.claude/agents/marcus.md");
    expect(notice).toContain("the brief is the task");
    expect(notice).toContain("relayed");
    expect(notice).toContain("/p/.claude/agents/marcus.md");
  });

  test("keeps the relay useful rather than denouncing it", () => {
    const notice = briefPrecedenceNotice("/b.md");
    expect(notice.toLowerCase()).toMatch(/narrow|prioritis/);
    expect(notice.toLowerCase(), "the notice tells the agent to ignore the relay outright").not.toMatch(
      /\bignore\b/,
    );
  });

  test("asks for the reply field by name, with every allowed value", () => {
    const notice = briefPrecedenceNotice("/b.md");
    for (const source of TASK_SOURCES) expect(notice).toContain(source);
    expect(notice).toContain("taskSource");
  });
});

describe("taskSourceRefusal: taskSource is a value in the reply, not prose nobody parses", () => {
  test("the brief as the source is accepted", () => {
    expect(taskSourceRefusal({ taskSource: "brief" }, "marcus")).toBeNull();
  });

  test("working from the relay instead is refused, and the refusal says what the brief carries", () => {
    const refusal = taskSourceRefusal({ taskSource: "relayed-request" }, "marcus");
    expect(refusal).toContain("relayed");
    expect(refusal).toMatch(/acceptance criteria/i);
  });

  test("both is accepted, because narrowing a brief is the supported case", () => {
    expect(taskSourceRefusal({ taskSource: "both" }, "marcus")).toBeNull();
  });

  test("absent is a refusal, not a pass", () => {
    for (const reply of [{}, { taskSource: undefined }, { taskSource: "" }, null, undefined]) {
      expect(taskSourceRefusal(reply, "marcus"), JSON.stringify(reply)).toContain("no taskSource");
    }
  });

  test("a value outside the enum is not a verdict", () => {
    for (const bad of ["BRIEF", "the brief", 1, true, ["brief"]]) {
      expect(taskSourceRefusal({ taskSource: bad }, "marcus"), JSON.stringify(bad)).toMatch(
        /not one of|no taskSource/,
      );
    }
  });

  test("the label travels, so a decomposed run names the sub-issue", () => {
    expect(taskSourceRefusal({}, "marcus-sub-66002")).toContain("marcus-sub-66002");
  });
});
