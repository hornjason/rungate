import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { scanDocsDirectory } from "../lib/doc-routing";

// #3870: the rows came out in readdir order, which differs between a laptop and
// a CI runner, so `scaffold . --fix` rewrote docs-routing.md on a clean export.
test("scanDocsDirectory lists subdirectory rows sorted, whatever order the filesystem lists them", () => {
  const root = mkdtempSync(join(tmpdir(), "doc-routing-order-"));
  try {
    const names = ["spikes", "zeta", "incidents", "mid", "alpha", "omega", "beta"];
    for (const n of names) {
      mkdirSync(join(root, n), { recursive: true });
      writeFileSync(join(root, n, "a.md"), "# a\n");
    }
    const rows = scanDocsDirectory(root, []).map(r => r.need);
    expect(rows).toEqual([...names].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
