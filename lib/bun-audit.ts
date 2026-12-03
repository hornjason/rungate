/**
 * The bun-audit intake source (#3118, SC-2830, ADR-031).
 *
 * Reads `bun audit --json` for the advisories against what `bun.lock` pins,
 * lists each one at `high` or above with its package, severity and the lowest
 * version that fixes it, and counts the rest.
 *
 * **What it cannot read is UNMEASURED, never clean.** A registry that did not
 * answer prints an error on stderr and nothing on stdout; an empty stdout read
 * as `{}` would be "no advisories", the Silent Default Substitution
 * `lib/intake-sources.ts` exists to refuse. So a clean reading needs an
 * object on stdout AND exit 0 (bun exits 1 whenever it found an advisory).
 *
 * `bun audit --json` prints each advisory's `vulnerable_versions` range but no
 * fixed version. The fix is read off the range: the exclusive upper bound
 * (`<X`) of the clause the installed version is in. An inclusive or open range
 * (`<=X`, `>=X`) names no fixed version and reads as `null`, never a guess.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";

export interface AuditRunResult {
  /** Exit status, or null when the process did not exit normally. */
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `bun audit --json` in a project. Injectable so a test calls no registry. */
export type AuditRun = (projectRoot: string) => AuditRunResult;

export const SEVERITIES = ["low", "moderate", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];
const LISTED_FROM = SEVERITIES.indexOf("high");

export interface BunAuditAdvisory {
  package: string;
  severity: Severity;
  title: string;
  url: string;
  vulnerableVersions: string;
  /** The lowest version that fixes it, or null when the range names none. */
  fixedIn: string | null;
}

export interface BunAuditReading {
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  /** `high` and `critical`, most severe first. */
  advisories: BunAuditAdvisory[];
  /** Advisories below `high`: counted, not listed. */
  belowHigh: number;
}

const AUDIT_TIMEOUT_MS = 120_000;

/** The default runner: the real `bun audit --json`, in the project. */
export const runBunAudit: AuditRun = (projectRoot) => {
  const r = Bun.spawnSync(["bun", "audit", "--json"], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
    // A registry that never answers is UNMEASURED, not a hung command.
    timeout: AUDIT_TIMEOUT_MS,
  });
  return {
    status: r.exitCode ?? null,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
};

/** Every `name@version` the lock resolves, by package name. */
function installedVersions(lockText: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const re = /\[\s*"((?:@[^/"]+\/)?[^@"]+)@([^"]+)"/g;
  for (const m of lockText.matchAll(re)) {
    const list = out.get(m[1]) ?? [];
    if (!list.includes(m[2])) list.push(m[2]);
    out.set(m[1], list);
  }
  return out;
}

function upperBound(clause: string): string | null {
  // An inclusive bound anywhere in the clause may be the binding one; naming
  // the exclusive bound beside it would be a guess, so the clause names none.
  if (/<=/.test(clause)) return null;
  const m = clause.match(/(?:^|\s)<\s*(\d[^\s]*)/);
  return m ? m[1] : null;
}

function highest(versions: string[]): string | null {
  let best: string | null = null;
  for (const v of versions) if (best === null || Bun.semver.order(v, best) > 0) best = v;
  return best;
}

/**
 * The lowest version that fixes an advisory with this `vulnerable_versions`
 * range, given the versions of the package the lock holds. When installed
 * copies sit in several clauses, one version must clear all of them, so it is
 * the highest of those clauses' bounds.
 *
 * Only a clause an installed version is in can name the fix. If none is, or
 * the lock lists no version, the fix is unknown (`null`), never the lowest
 * bound of some clause the tree is not in, which can be older than what is
 * installed. If any such clause is inclusive or open (no `<X`), its copy has
 * no named fix, and so neither does the package.
 */
export function fixedVersion(vulnerable: string, installed: readonly string[]): string | null {
  const clauses = vulnerable.split("||").map((c) => c.trim()).filter(Boolean);
  const hit = clauses.filter((c) => installed.some((v) => Bun.semver.satisfies(v, c)));
  if (hit.length === 0) return null;
  const bounds: string[] = [];
  for (const c of hit) {
    const b = upperBound(c);
    if (b === null) return null;
    bounds.push(b);
  }
  // The bound can itself sit inside another vulnerable clause; walk up out of it.
  let v = highest(bounds);
  for (let i = 0; v !== null && i <= clauses.length; i++) {
    const cur: string = v;
    const inside = clauses.find((c) => Bun.semver.satisfies(cur, c));
    if (inside === undefined) return cur;
    v = upperBound(inside);
  }
  return null;
}

/** The JSON object in bun's stdout, which may carry a banner line before it. */
function parseAnswer(stdout: string): unknown {
  const text = stdout.trim();
  try {
    return JSON.parse(text);
  } catch {
    // A banner line may precede the object, which may be pretty-printed: try
    // from each line that opens at column 0 with `{`, to the end.
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith("{")) continue;
      try {
        return JSON.parse(lines.slice(i).join("\n"));
      } catch {
        /* try the next opening line */
      }
    }
    throw new Error("no JSON object in the output");
  }
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function unmeasured(reason: string): BunAuditReading {
  return { reading: "UNMEASURED", unmeasuredReasons: [reason], advisories: [], belowHigh: 0 };
}

export function readBunAudit(opts: { projectRoot: string; run?: AuditRun }): BunAuditReading {
  const lockPath = join(opts.projectRoot, "bun.lock");
  if (!existsSync(lockPath)) return unmeasured(`no bun.lock at ${opts.projectRoot}`);

  let installed: Map<string, string[]>;
  try {
    installed = installedVersions(readFileSync(lockPath, "utf8"));
  } catch (e) {
    return unmeasured(`bun.lock could not be read: ${(e as Error).message}`);
  }

  let run: AuditRunResult;
  try {
    run = (opts.run ?? runBunAudit)(opts.projectRoot);
  } catch (e) {
    return unmeasured(`bun audit could not be run: ${(e as Error).message}`);
  }

  let answer: unknown;
  try {
    answer = parseAnswer(run.stdout);
  } catch {
    const said = run.stderr.trim().split("\n").pop() || "nothing on stderr";
    return unmeasured(`bun audit printed no readable JSON (exit ${run.status}; ${said})`);
  }
  if (!isRecord(answer)) return unmeasured("bun audit printed JSON that is not an object of advisories by package");

  const advisories: BunAuditAdvisory[] = [];
  const problems: string[] = [];
  let belowHigh = 0;
  let total = 0;
  for (const [pkg, list] of Object.entries(answer)) {
    if (!Array.isArray(list)) {
      problems.push(`${pkg}: advisories are not a list`);
      continue;
    }
    for (const a of list) {
      total++;
      if (!isRecord(a)) {
        problems.push(`${pkg}: an advisory is not an object`);
        continue;
      }
      const severity = SEVERITIES.find((s) => s === a.severity);
      if (severity === undefined) {
        problems.push(`${pkg}: an advisory has severity ${JSON.stringify(a.severity)}, which is not one of ${SEVERITIES.join("/")}`);
        continue;
      }
      if (typeof a.vulnerable_versions !== "string") {
        problems.push(`${pkg}: an advisory has no vulnerable_versions range`);
        continue;
      }
      if (SEVERITIES.indexOf(severity) < LISTED_FROM) {
        belowHigh++;
        continue;
      }
      const have = installed.get(pkg) ?? [];
      if (have.length === 0) {
        problems.push(`${pkg}: bun.lock lists no installed version, so the fix cannot be read`);
        continue;
      }
      advisories.push({
        package: pkg,
        severity,
        title: typeof a.title === "string" ? a.title : "",
        url: typeof a.url === "string" ? a.url : "",
        vulnerableVersions: a.vulnerable_versions,
        fixedIn: fixedVersion(a.vulnerable_versions, have),
      });
    }
  }

  // bun exits 0 when clean and 1 when it found advisories. Any other status
  // (a signal, a timeout kill, a crash) means the answer may be partial.
  if (run.status !== 0 && run.status !== 1) {
    return unmeasured(`bun audit exited ${run.status}, not 0 (clean) or 1 (advisories found)`);
  }

  // A clean audit exits 0. An empty object with any other status is a run that
  // failed in a way that happened to print `{}`.
  if (total === 0 && problems.length === 0 && run.status !== 0) {
    problems.push(`bun audit printed no advisories but exited ${run.status}`);
  }

  advisories.sort(
    (a, b) =>
      SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) || a.package.localeCompare(b.package),
  );
  return {
    reading: problems.length > 0 ? "UNMEASURED" : "MEASURED",
    unmeasuredReasons: problems,
    advisories,
    belowHigh,
  };
}

/** The lines the CLI prints under a bun-audit reading. */
export function formatBunAudit(r: BunAuditReading): string[] {
  // A partial list or count under UNMEASURED would read like a measurement.
  if (r.reading !== "MEASURED") return [];
  const lines = r.advisories.map(
    (a) =>
      `  ${a.severity.padEnd(8)} ${a.package} — ${a.title || a.url} — ` +
      (a.fixedIn !== null ? `fixed in ${a.fixedIn}` : `fixed version not named by the range (${a.vulnerableVersions})`),
  );
  lines.push(`  ${r.belowHigh} advisory(ies) below high, counted not listed`);
  return lines;
}
