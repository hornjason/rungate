/**
 * The bun-audit intake source (#3118, ADR-031).
 *
 * Covers SC-2830 (SCAFFOLD-DECOMPOSITION-SPEC.md).
 *
 * Every case runs against a planted `bun.lock` and an injected `bun audit`
 * answer: nothing here reads the registry, so the result is the same offline
 * and in CI.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { fixedVersion, readBunAudit, formatBunAudit, type AuditRun } from "../lib/bun-audit";
import { INTAKE_SOURCES, bunAuditDetail } from "../lib/intake-sources";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const LOCK = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "x" } },
  "packages": {
    "lodash": ["lodash@4.17.20", "", {}, "sha512-aaa"],
    "zod": ["zod@3.25.76", "", {}, "sha512-bbb"],
    "old/semver": ["semver@5.7.0", "", {}, "sha512-ccc"],
    "semver": ["semver@7.0.0", "", {}, "sha512-ddd"],
  }
}
`;

function project(lock: string | null = LOCK): string {
  const d = mkdtempSync(join(tmpdir(), "rungate-bun-audit-"));
  dirs.push(d);
  if (lock !== null) writeFileSync(join(d, "bun.lock"), lock);
  return d;
}

const adv = (severity: string, vulnerable_versions: string, extra: object = {}) => ({
  id: 1,
  url: "https://github.com/advisories/GHSA-x",
  title: "a title",
  severity,
  vulnerable_versions,
  ...extra,
});

const answer = (body: unknown, status: number | null = 1): AuditRun => () => ({
  status,
  stdout: typeof body === "string" ? body : JSON.stringify(body),
  stderr: "",
});

describe("SC-2830: the lowest version that fixes an advisory", () => {
  test("SC-2830: the upper bound of the range the installed version is in", () => {
    expect(fixedVersion("<4.17.21", ["4.17.20"])).toBe("4.17.21");
    expect(fixedVersion(">=4.0.0 <4.17.21", ["4.17.20"])).toBe("4.17.21");
    expect(fixedVersion("<1.2.0 || >=2.0.0 <2.1.5", ["2.0.3"])).toBe("2.1.5");
  });

  test("SC-2830: an inclusive or open range names no fixed version, rather than a guessed one", () => {
    expect(fixedVersion("<=3.22.2", ["3.20.0"])).toBeNull();
    expect(fixedVersion(">=1.0.0", ["1.4.0"])).toBeNull();
  });

  test("SC-2830: with no installed version in any clause, the fix is unknown, not an older clause's bound", () => {
    expect(fixedVersion("<1.2.0 || >=2.0.0 <2.1.5", [])).toBeNull();
    expect(fixedVersion("<5.7.2 || >=7.0.0 <7.5.2", ["6.0.0"])).toBeNull();
  });

  test("SC-2830: a copy in an inclusive clause leaves the package with no named fix", () => {
    expect(fixedVersion("<=5.0.0 || >=7.0.0 <7.5.2", ["4.0.0", "7.0.0"])).toBeNull();
    expect(fixedVersion("<5.7.2 || >=7.0.0 <7.5.2", ["5.7.0", "7.0.0"])).toBe("7.5.2");
  });

  test("SC-2830: a bound inside another vulnerable clause is walked up out of it", () => {
    expect(fixedVersion("<1.0.0 || >=1.0.0 <1.5.0", ["0.9.0"])).toBe("1.5.0");
  });

  test("SC-2830: an inclusive bound beside an exclusive one names no fix", () => {
    expect(fixedVersion("<=1.5.0 <2.0.0", ["1.0.0"])).toBeNull();
  });
});

describe("SC-2830: what the reader cannot trust it does not print", () => {
  test("SC-2830: a pretty-printed answer after a banner line is read", () => {
    const out = "bun audit v1.3.14\n" + JSON.stringify({ lodash: [adv("high", "<4.17.21")] }, null, 2);
    const r = readBunAudit({ projectRoot: project(), run: answer(out) });
    expect(r.reading).toBe("MEASURED");
    expect(r.advisories.length).toBe(1);
  });

  test("SC-2830: an advisory for a package the lock does not list is UNMEASURED", () => {
    const r = readBunAudit({ projectRoot: project(), run: answer({ "not-in-lock": [adv("high", "<1.0.0")] }) });
    expect(r.reading).toBe("UNMEASURED");
  });

  test("SC-2830: an UNMEASURED reading prints no list and no count", () => {
    const r = readBunAudit({
      projectRoot: project(),
      run: answer({ lodash: [adv("high", "<4.17.21"), { severity: "severe", vulnerable_versions: "<1" }] }),
    });
    expect(r.reading).toBe("UNMEASURED");
    expect(formatBunAudit(r)).toEqual([]);
  });
});

describe("SC-2830: an UNMEASURED reading prints no below-high count", () => {
  test("SC-2830: a partial count is not printed under UNMEASURED", () => {
    const r = readBunAudit({
      projectRoot: project(),
      run: answer({ lodash: [adv("moderate", "<1"), adv("moderate", "<1"), { severity: "severe", vulnerable_versions: "<1" }] }, 1),
    });
    expect(r.reading).toBe("UNMEASURED");
    expect(formatBunAudit(r).join("\n")).not.toContain("below high");
  });
});

describe("SC-2830: advisories at high or above are listed, the rest are counted", () => {
  test("SC-2830: high and critical are listed with package, severity and fix; moderate and low are counted", () => {
    const r = readBunAudit({
      projectRoot: project(),
      run: answer({
        lodash: [
          adv("high", "<4.17.21"),
          adv("moderate", ">=4.0.0 <4.17.21"),
          adv("critical", ">=4.0.0 <4.17.22"),
        ],
        zod: [adv("low", "<=3.22.2")],
      }),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.advisories.map((a) => [a.package, a.severity, a.fixedIn])).toEqual([
      ["lodash", "critical", "4.17.22"],
      ["lodash", "high", "4.17.21"],
    ]);
    expect(r.belowHigh).toBe(2);
    const text = formatBunAudit(r).join("\n");
    expect(text).toContain("lodash");
    expect(text).toContain("4.17.21");
    expect(text).toContain("2 advisory(ies) below high");
  });

  test("SC-2830: an advisory with no fixed version says so in the listing", () => {
    const r = readBunAudit({ projectRoot: project(), run: answer({ zod: [adv("high", "<=3.30.0")] }) });
    expect(r.advisories[0].fixedIn).toBeNull();
    expect(formatBunAudit(r).join("\n")).toMatch(/fixed version not named/);
  });

  test("SC-2830: an empty answer with exit 0 is a clean MEASURED reading", () => {
    const r = readBunAudit({ projectRoot: project(), run: answer({}, 0) });
    expect(r.reading).toBe("MEASURED");
    expect(r.advisories).toEqual([]);
    expect(r.belowHigh).toBe(0);
  });
});

describe("SC-2830: what it cannot read is UNMEASURED, never clean", () => {
  const unmeasured = (run: AuditRun, lock: string | null = LOCK) => {
    const r = readBunAudit({ projectRoot: project(lock), run });
    expect(r.reading).toBe("UNMEASURED");
    expect(r.unmeasuredReasons.length).toBeGreaterThan(0);
    return r;
  };

  test("SC-2830: a registry failure (empty stdout, error on stderr) is UNMEASURED", () => {
    unmeasured(() => ({ status: 1, stdout: "", stderr: "ConnectionRefused: audit request failed" }));
  });

  test("SC-2830: output that is not JSON, or not an object of arrays, is UNMEASURED", () => {
    unmeasured(answer("<html>502 Bad Gateway</html>"));
    unmeasured(answer("[]"));
    unmeasured(answer('{"zod": "nope"}'));
    unmeasured(answer("null"));
  });

  test("SC-2830: an empty object with a failing exit is UNMEASURED, since a clean audit exits 0", () => {
    unmeasured(answer({}, 1));
    unmeasured(answer({}, null));
  });

  test("SC-2830: an exit other than 0 or 1 (a signal, a timeout kill) is UNMEASURED even with a body", () => {
    unmeasured(answer({ lodash: [adv("high", "<4.17.21")] }, 2));
    unmeasured(answer({ lodash: [adv("high", "<4.17.21")] }, null));
    unmeasured(answer({}, 137));
  });

  test("SC-2830: an advisory with an unknown severity or no range is UNMEASURED, and is not dropped silently", () => {
    unmeasured(answer({ zod: [adv("severe", "<1.0.0")] }));
    unmeasured(answer({ zod: [{ severity: "high" }] }));
    unmeasured(answer({ zod: [null] }));
  });

  test("SC-2830: a project with no bun.lock, or a runner that throws, is UNMEASURED", () => {
    unmeasured(answer({}, 0), null);
    unmeasured(() => {
      throw new Error("spawn bun ENOENT");
    });
  });

  test("SC-2830: the banner bun prints before the JSON does not make the answer unreadable", () => {
    const r = readBunAudit({
      projectRoot: project(),
      run: answer(`bun audit v1.3.14 (abc)\n${JSON.stringify({ lodash: [adv("high", "<4.17.21")] })}\n`),
    });
    expect(r.reading).toBe("MEASURED");
    expect(r.advisories).toHaveLength(1);
  });

  test("SC-2830: a multi-line banner before the JSON is read too", () => {
    const r = readBunAudit({
      projectRoot: project(),
      run: answer(`bun audit v1\nchecking...\n${JSON.stringify({ lodash: [adv("high", "<4.17.21")] })}`),
    });
    expect(r.reading).toBe("MEASURED");
  });
});

describe("SC-2830: the source is registered as bun-audit", () => {
  test("SC-2830: refuses with no bun.lock, and reads through the context's runner when there is one", () => {
    const source = INTAKE_SOURCES.find((s) => s.id === "bun-audit");
    expect(source).toBeDefined();
    const none = { projectRoot: project(null), workStore: "/nonexistent" };
    expect(source!.precondition(none)).toContain("bun.lock");

    const ctx = {
      projectRoot: project(),
      workStore: "/nonexistent",
      bunAudit: answer({ lodash: [adv("high", "<4.17.21")] }),
    };
    expect(source!.precondition(ctx)).toBeNull();
    const reading = source!.read(ctx);
    expect(reading.reading).toBe("MEASURED");
    expect(bunAuditDetail(reading)?.advisories).toHaveLength(1);
  });
});
