/**
 * SC-299: phase headers auto-flip based on SC completion within each phase.
 *
 * The pieces were tested apart (`test/update-project-state.test.ts` renders
 * headers from `done` values written into the record, and reads the
 * promote-only sync back from the JSON), so a renderer that stopped reading
 * the specs would have kept every suite green. This file runs the chain: a box
 * ticked in a spec, the real `scripts/update-project-state.ts` run in a temp
 * root, and the header read back from the rendered `PROJECT-STATE.md`.
 *
 * The record's criteria use ids no spec of the checkout declares, so the
 * DA-owned records are never touched. Forward flips only: the sync is
 * promote-only by design, so unticking a box never moves a header back.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { makeProjectStateTempRoot, type ProjectStateTempRoot } from "./helpers/project-state-temp-root";

let tmp: ProjectStateTempRoot;

const A1 = "SC-98001";
const A2 = "SC-98002";
const B1 = "SC-98003";

const P1 = "Phase 1 — First";
const P2 = "Phase 2 — Second";

beforeAll(() => {
  tmp = makeProjectStateTempRoot("ps-phase-flip-");
});
afterAll(() => tmp?.cleanup());

function writeRecord(): void {
  writeFileSync(
    join(tmp.root, "project-state.json"),
    JSON.stringify(
      {
        updated: "2026-01-01",
        priorities: [],
        phases: [
          { name: P1, scs: [{ id: A1, what: "A1", done: false }, { id: A2, what: "A2", done: false }] },
          { name: P2, scs: [{ id: B1, what: "B1", done: false }] },
        ],
        sessions: [],
      },
      null,
      2,
    ),
  );
}

/** One flat spec, and one in a nested folder, whose boxes are the only thing a run reads. */
function writeSpecs(boxes: Record<string, boolean>, nested: string[] = []): void {
  const line = (id: string) => `- [${boxes[id] ? "x" : " "}] ${id}: a criterion`;
  const flat = Object.keys(boxes).filter(id => !nested.includes(id));
  writeFileSync(join(tmp.specs, "flat.md"), `# flat\n\n${flat.map(line).join("\n")}\n`);
  mkdirSync(join(tmp.specs, "deep", "er"), { recursive: true });
  writeFileSync(join(tmp.specs, "deep", "er", "nested.md"), `# nested\n\n${nested.map(line).join("\n")}\n`);
}

function render(): { md: string; record: any } {
  const r = spawnSync("bun", [tmp.script], { cwd: tmp.root, encoding: "utf-8", timeout: 20000 });
  expect(r.status, `the renderer exited ${r.status}:\n${r.stdout}${r.stderr}`).toBe(0);
  return {
    md: readFileSync(join(tmp.root, "PROJECT-STATE.md"), "utf-8"),
    record: JSON.parse(readFileSync(join(tmp.root, "project-state.json"), "utf-8")),
  };
}

const NOT_STARTED = (n: string) => `## ⬜ ${n} (NOT STARTED)`;
const IN_PROGRESS = (n: string) => `## 🔄 ${n} (IN PROGRESS)`;
const COMPLETE = (n: string) => `## ✅ ${n} (COMPLETE)`;

describe("SC-299: phase headers follow the spec boxes of their criteria", () => {
  test("control: with every box open, both phases are not started and the first is current", () => {
    writeRecord();
    writeSpecs({ [A1]: false, [A2]: false, [B1]: false });
    const { md } = render();
    expect(md).toContain(NOT_STARTED(P1));
    expect(md).toContain(NOT_STARTED(P2));
    expect(md).toContain(`**Current phase: ${P1} — 2 SCs open**`);
    expect(md).not.toContain("COMPLETE)");
  });

  test("SC-299: ticking the boxes of a phase moves its header to in progress, then complete, and the next phase becomes current", () => {
    writeRecord();

    writeSpecs({ [A1]: true, [A2]: false, [B1]: false });
    let out = render();
    expect(out.md).toContain(IN_PROGRESS(P1));
    expect(out.md).toContain(NOT_STARTED(P2));
    expect(out.md).toContain(`**Current phase: ${P1} — 1 SCs open**`);

    writeSpecs({ [A1]: true, [A2]: true, [B1]: false });
    out = render();
    expect(out.md).toContain(COMPLETE(P1));
    expect(out.md).toContain(NOT_STARTED(P2));
    expect(out.md).toContain(`**Current phase: ${P2} — 1 SCs open**`);

    writeSpecs({ [A1]: true, [A2]: true, [B1]: true });
    out = render();
    expect(out.md).toContain(COMPLETE(P1));
    expect(out.md).toContain(COMPLETE(P2));
    expect(out.md).toContain("**Current phase: All phases complete**");
  });

  test("a box in a nested spec folder counts, and the run writes back to the record what the specs say", () => {
    writeRecord();
    writeSpecs({ [A1]: true, [A2]: true, [B1]: true }, [A2, B1]);
    const { md, record } = render();
    expect(md).toContain(COMPLETE(P1));
    expect(md).toContain(COMPLETE(P2));
    const done = Object.fromEntries(record.phases.flatMap((p: any) => p.scs.map((s: any) => [s.id, s.done])));
    expect(done).toEqual({ [A1]: true, [A2]: true, [B1]: true });
  });
});
