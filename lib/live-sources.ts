/**
 * ADR-048 row 2 (#3942): every case in the required `test` whose verdict reads
 * a source outside the tree is on ONE declared list, and a job with network
 * access refused names the ones the list does not hold.
 *
 * Why a list and a job, not a rule: the shared reds (ADR-048 class 1) were
 * cases whose verdict moved with the live board or the npm registry and not
 * with the pull request's diff. Nothing in the tree said which cases those
 * are, so each new one was found by the next red. The list is the declaration;
 * the job is the check that the declaration is complete, because a case that
 * reads outside the tree and is not listed fails there, by name, with the
 * network gone.
 *
 * What the job reads: the `test-no-network` job of `.github/workflows/ci.yml`
 * runs the suite inside a network namespace that has no route out and writes a
 * junit report. `bun lib/live-sources.ts <junit.xml>` reads it and exits
 * non-zero when
 *  - a case failed and the list does not name it (UNDECLARED), or
 *  - the report holds no case at all (UNMEASURED: a job that read nothing is
 *    not a job that passed).
 * A listed case that failed is the list working, and is not a finding.
 * A case that fails there for a reason that is not the network (a plain bug)
 * is red in the required `test` as well, so it is nothing new here.
 *
 * Where each case runs (the `where` field) is the other half of SC-2851 and is
 * read by the cases themselves: `merge-base` is the live-board items, which a
 * pull request's `test` runs only under SC-2850's merge-base rule
 * (`mergeBaseReadApplies`, lib/live-board-items.ts); `release` is a registry
 * reading, which belongs in `release.yml` or a reading on main. Moving the
 * registry cases there is #3943; until it lands they are listed as `release`
 * with `moved: false`, and the job still names them as declared.
 */
import { readFileSync } from "node:fs";
import { LIVE_BOARD_ITEM_IDS } from "./live-board-items";

/** The two sources outside the tree the required `test` reads (ADR-048). */
export type LiveSource = "github-api" | "npm-registry";

/** Where a declared case is allowed to run once SC-2851 holds. */
export type LiveCaseHome = "merge-base" | "release";

export interface LiveSourceCase {
  /** Repo-relative path of the test file. */
  file: string;
  /** The case's own name, exactly as the junit report prints it (`name=`). */
  name: string;
  source: LiveSource;
  where: LiveCaseHome;
  /** One sentence: what outside the tree its verdict reads. */
  why: string;
}

/**
 * THE declared list. Adding a case here is a reviewed diff: it says the case's
 * verdict can change with no change in the pull request.
 */
export const LIVE_SOURCE_CASES: readonly LiveSourceCase[] = [];

/** One case of one junit report. */
export interface SuiteCase {
  file: string;
  name: string;
  classname: string;
  failed: boolean;
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };

function decode(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|apos);/g, (m) => ENTITIES[m] ?? m).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

/**
 * Every `<testcase>` of a bun junit report, with whether it failed. A case is
 * failed when it holds a `<failure>` or an `<error>` child; `<skipped>` is not
 * a failure and not a pass, and is read as neither.
 */
export function parseJunitCases(xml: string): SuiteCase[] {
  const cases: SuiteCase[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(re)) {
    const attrs = attributes(m[1]);
    const body = m[3] ?? "";
    cases.push({
      file: attrs.file ?? "",
      name: attrs.name ?? "",
      classname: attrs.classname ?? "",
      failed: /<(failure|error)\b/.test(body),
    });
  }
  return cases;
}

export function isDeclared(c: SuiteCase, declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES): boolean {
  return declared.some((d) => d.file === c.file && d.name === c.name);
}

/** The cases that failed with the network refused and that the list does not name. */
export function undeclaredFailures(cases: readonly SuiteCase[], declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES): SuiteCase[] {
  return cases.filter((c) => c.failed && !isDeclared(c, declared));
}

export interface NoNetworkReading {
  /** RED names undeclared cases; UNMEASURED read no case; GREEN is neither. */
  verdict: "GREEN" | "RED" | "UNMEASURED";
  lines: string[];
}

/** The job's whole decision, from the junit text: pure, so a test plants the report. */
export function noNetworkReading(xml: string, declared: readonly LiveSourceCase[] = LIVE_SOURCE_CASES): NoNetworkReading {
  const cases = parseJunitCases(xml);
  if (cases.length === 0) {
    return { verdict: "UNMEASURED", lines: ["UNMEASURED: the junit report holds no case, so nothing was read with the network refused."] };
  }
  const undeclared = undeclaredFailures(cases, declared);
  const declaredFailed = cases.filter((c) => c.failed && isDeclared(c, declared)).length;
  if (undeclared.length === 0) {
    return { verdict: "GREEN", lines: [`${cases.length} cases read with the network refused; ${declaredFailed} failed and every one is on the declared list (lib/live-sources.ts).`] };
  }
  return {
    verdict: "RED",
    lines: [
      `${undeclared.length} case(s) fail with the network refused and are not on the declared list, so their verdict reads a source outside the tree:`,
      ...undeclared.map((c) => `UNDECLARED: ${c.file} :: ${c.classname ? `${c.classname} > ` : ""}${c.name}`),
      "Add each to LIVE_SOURCE_CASES in lib/live-sources.ts, or make the case read nothing outside the tree (ADR-048, row 2).",
    ],
  };
}

/** The live-board plan items, which the stage ladder's own case reads (ADR-042 Decision 1). */
export function liveBoardItemIds(): readonly string[] {
  return LIVE_BOARD_ITEM_IDS;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: bun lib/live-sources.ts <junit.xml>");
    process.exit(2);
  }
  let xml = "";
  try {
    xml = readFileSync(path, "utf8");
  } catch (e) {
    console.error(`UNMEASURED: ${path} could not be read: ${(e as Error).message}`);
    process.exit(1);
  }
  const reading = noNetworkReading(xml);
  for (const line of reading.lines) console.log(line);
  process.exit(reading.verdict === "GREEN" ? 0 : 1);
}
