/**
 * feature-proof.ts — each feature's proof chain and ADR links, derived, with
 * the row every link came from and the class it carries (ADR-028, decisions 2
 * and 3; SC-2814; #2890).
 *
 * The chain runs claims → criteria → tests → mutation records. A feature's
 * files come from `featureFiles` (its manifest's entry files and their
 * imports); everything else is read from what the project already writes.
 *
 * ## Two ways a criterion belongs to a feature
 *
 * ADR-028's "cases" finding needed two links told apart, so they are two link
 * kinds and each keeps its own row:
 *
 * - **adr-row**: an ADR criteria table (`| Criterion | Outcome | Files |`) has
 *   a row for the criterion whose Files cell lists a file of the feature. The
 *   row is the source. This is what the criterion WILL change.
 * - **test-claim**: a test that loads a file of the feature (it reaches one
 *   through the imports that run) declares the criterion, in a declaring
 *   position (`lib/sc-claim-forms.ts` decides what that is, through
 *   `coverageClaimSites`; a bare mention in prose is not a claim). The claim's
 *   line is the source. This is what is tested.
 *
 * A criterion with an adr-row and no test-claim is the gap the card exists to
 * show, so the two are never merged into one count.
 *
 * ## Tests, and where a claim comes from
 *
 * A test belongs to a feature when its own import closure reaches one of the
 * feature's files other than itself. The first such file, and the import that
 * reached it, are kept. A claim the criterion's spec serves reaches a SUCCESS.md
 * claim through the spec's `serves:` line (SC-2623), and only a number
 * SUCCESS.md states is a claim.
 *
 * ## Mutation records
 *
 * Rungate has no convention of its own, so it adopts the pilot consumer's:
 * one markdown file per record under a directory the caller names (default
 * `reference/mutations`), naming the test that guards it on a
 * `**Guard:** <test path>` line. A record belongs to a feature when its guard
 * is one of the feature's tests. A directory that is not there is NOT
 * MEASURED, never zero records (SUCCESS.md claim 4), and a record naming no
 * guard is listed as unmeasured, not dropped.
 *
 * ## The class of a link
 *
 * The class of a link is the class of the file its row lives in:
 *
 * - an ADR, spec or mutation record: `documentClass` from
 *   `lib/hand-typed-scan.ts`, the one decider. `generated-checked` stays;
 *   `generated-only` (nothing checks it) and `hand` are both `typed-by-hand`,
 *   since only a checked document cannot disagree with the code unseen;
 * - a test's declaring-position claim: `declared-in-code`;
 * - an import edge: `generated-checked`. It is computed when this runs and
 *   nothing is stored, so there is no copy to go stale. A test link names the
 *   import that reached the feature in `via` ({file, reachedBy: {from,
 *   specifier}}), not a source row: an edge is not a row in a document.
 *
 * `mock-up-guess` and `live` are never produced here: nothing in this chain
 * is a guess, and a live link needs a status endpoint a manifest names.
 *
 * ## What is not resolved here
 *
 * A test's claims attach to every feature whose files its import closure
 * reaches, so a helper two features share carries a test's criteria to both.
 * That is ADR-028's definition ("tests that load the feature's files"); a card
 * reads the adr-row kind beside it to tell a criterion the feature owns from
 * one it only shares a dependency with.
 *
 * A criterion id several specs declare (`SC-1`) links to every spec that
 * declares it, and a test's claim of it is not told apart by spec: the claim
 * scanner's qualification rule is not applied. Anything a reader could not
 * follow is in `unmeasured`, never dropped.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join, posix } from "path";

import { coverageClaimSites } from "../scripts/sync-sc-status";
import { featureFiles, type FeatureFile } from "./feature-files";
import { documentClass } from "./hand-typed-scan";
import { hasDecompositionTable, parseDecompositionPlan } from "./issue-decomposition";
import { readSpecRequirements } from "./spec-requirements";
import { parseScDeclarations } from "./sc-ids";
import { stripJsComments } from "./strip-js-comments";
import { successClaimNumbers } from "./success-doc";
import { walkTestFiles } from "./walk-test-files";

/** ADR-028's five provenance classes. */
export type ProvenanceClass = "generated-checked" | "declared-in-code" | "typed-by-hand" | "mock-up-guess" | "live";

/** The row a link came from. `line` is 1-indexed; `text` is the line as written. */
export interface LinkSource {
  path: string;
  line: number;
  text: string;
}

export interface Link {
  source: LinkSource;
  class: ProvenanceClass;
}

/** An ADR criteria-table row that lists a file of the feature. */
export interface AdrRowLink extends Link {
  criterion: string;
}

/** A criterion's two link kinds, each with its own rows. */
export interface CriterionLinks {
  id: string;
  adrRows: AdrRowLink[];
  testClaims: Array<Link & { test: string }>;
}

/** A test that loads a file of the feature, and the import that got it there. */
export interface TestLink {
  path: string;
  class: ProvenanceClass;
  /** The first of the feature's files the test reaches, by path, and how it got there. */
  via: { file: string; reachedBy: FeatureFile["reachedBy"] };
  /** The criteria the test declares. */
  claims: string[];
}

/** A SUCCESS.md claim the feature serves, through a spec's `serves:` line. */
export interface ClaimLink extends Link {
  claim: number;
  spec: string;
  /** The feature's criteria that spec declares. */
  criteria: string[];
}

/** A mutation record whose guard is one of the feature's tests. */
export interface MutationLink extends Link {
  record: string;
  test: string;
}

export interface FeatureProof {
  feature: string;
  files: string[];
  /** ADRs with a criteria row naming a file of the feature, each with its rows. */
  adrs: Array<{ adr: string; rows: AdrRowLink[] }>;
  criteria: CriterionLinks[];
  tests: TestLink[];
  claims: ClaimLink[];
  mutations: MutationLink[];
}

/** Whether a source was read. An unread source is not an empty one. */
export type SourceReading = { measured: true } | { measured: false; why: string };

export interface FeatureProofReading {
  /** Per source. A feature's list for a source that is not measured is empty because nothing was read. */
  readings: { adrs: SourceReading; specs: SourceReading; tests: SourceReading; claims: SourceReading; mutations: SourceReading };
  features: FeatureProof[];
  /** Anything that could not be followed or read, with where. */
  unmeasured: string[];
}

export interface ProofOptions {
  /** Repository-relative; each default is the layout rungate's own tree has. */
  adrDir?: string;
  specsDir?: string;
  testDir?: string;
  mutationsDir?: string;
  successFile?: string;
}

const DEFAULTS = { adrDir: "docs/adr", specsDir: "specs", testDir: "test", mutationsDir: "reference/mutations", successFile: "SUCCESS.md" };

const reason = (e: unknown) => String((e as NodeJS.ErrnoException).code ?? (e as Error).message ?? e).split("\n")[0];

/** Markdown files under a directory, repository-relative with `/`, sorted; null when the directory is not there. */
function markdownIn(root: string, dir: string): string[] | null {
  const abs = join(root, dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return null;
  return (readdirSync(abs, { recursive: true }) as string[])
    .map(f => f.split("\\").join("/"))
    .filter(f => f.endsWith(".md"))
    .sort()
    .map(f => posix.join(dir, f));
}

/** The header `parseDecompositionPlan` opens a table on. */
const ADR_TABLE_HEADER = /^ {0,3}\|\s*Criterion\s*\|\s*Outcome\s*\|\s*Files\s*\|/;

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** A test path as a record may spell it: backticked, with a line or a name after it. */
const TEST_PATH = /[\w./@-]+\.(?:test\.)?(?:tsx?|jsx?|mjs|cjs|mts|cts)\b/g;

export function featureProof(
  root: string,
  features: readonly { name: string; entryFiles: readonly string[] }[],
  opts: ProofOptions = {},
): FeatureProofReading {
  const o = { ...DEFAULTS, ...opts };
  const unmeasured: string[] = [];
  const cache = new Map<string, string | null>();
  const read = (rel: string): string | null => {
    if (!cache.has(rel)) {
      try {
        cache.set(rel, readFileSync(join(root, rel), "utf8"));
      } catch (e) {
        unmeasured.push(`${rel}: could not be read (${reason(e)})`);
        cache.set(rel, null);
      }
    }
    return cache.get(rel)!;
  };

  // The tests: every file, its claims in declaring positions, and its code with comments out.
  let testReading: SourceReading = { measured: true };
  const testFiles: string[] = [];
  const testClaims = new Map<string, Array<{ id: string; line: number; text: string }>>();
  const testCode: string[] = [];
  try {
    if (!existsSync(join(root, o.testDir))) throw new Error(`${o.testDir} does not exist`);
    for (const f of walkTestFiles(join(root, o.testDir))) {
      const rel = posix.join(o.testDir, f);
      const text = read(rel);
      if (text === null) continue;
      testFiles.push(rel);
      testCode.push(stripJsComments(text));
      const lines = text.split("\n");
      const seen = new Set<string>();
      const claims: Array<{ id: string; line: number; text: string }> = [];
      for (const site of coverageClaimSites(text)) {
        const declaring = site.kind === "title" || (site.kind === "comment" && site.form !== null);
        if (!declaring || seen.has(site.id)) continue;
        seen.add(site.id);
        const line = lineOf(text, site.at);
        claims.push({ id: site.id, line, text: lines[line - 1].trim() });
      }
      testClaims.set(rel, claims);
    }
  } catch (e) {
    testReading = { measured: false, why: `the test tree could not be read: ${reason(e)}` };
  }

  /** The class of a document: only a checked one is generated-checked; nothing else is checked. */
  const classOf = (rel: string, text: string): ProvenanceClass => (documentClass(rel, text, testCode) === "generated-checked" ? "generated-checked" : "typed-by-hand");

  // The features' files, and each test's own closure.
  const featureFileLists = featureFiles(root, features);
  for (const f of featureFileLists) for (const u of f.unmeasured) unmeasured.push(`${f.feature}: ${u.from}${u.specifier ? ` imports "${u.specifier}"` : ""}: ${u.why}`);
  const testClosures = new Map<string, Map<string, FeatureFile>>();
  if (testReading.measured) {
    for (const t of featureFiles(root, testFiles.map(name => ({ name, entryFiles: [name] })))) {
      testClosures.set(t.feature, new Map(t.files.map(f => [f.path, f])));
      for (const u of t.unmeasured) unmeasured.push(`${t.feature}: ${u.from}${u.specifier ? ` imports "${u.specifier}"` : ""}: ${u.why}`);
    }
  }

  // ADR criteria rows.
  let adrReading: SourceReading = { measured: true };
  const adrRows: Array<{ adr: string; row: AdrRowLink; files: string[] }> = [];
  const adrs = markdownIn(root, o.adrDir);
  if (adrs === null) adrReading = { measured: false, why: `${o.adrDir} does not exist` };
  else {
    for (const adr of adrs) {
      const text = read(adr);
      if (text === null || !hasDecompositionTable(text)) continue;
      const plan = parseDecompositionPlan(text);
      // The parser reads the first table only; a second is said, never dropped.
      const tables = text.split("\n").filter(l => ADR_TABLE_HEADER.test(l)).length;
      if (tables > 1) unmeasured.push(`${adr}: has ${tables} criteria tables and only the first was read`);
      for (const why of plan.unmeasuredReasons) unmeasured.push(`${adr}: ${why}`);
      const lines = text.split("\n");
      const cls = classOf(adr, text);
      for (const r of plan.rows) {
        adrRows.push({ adr, files: r.files, row: { criterion: r.criterion, source: { path: adr, line: r.line, text: (lines[r.line - 1] ?? "").trim() }, class: cls } });
      }
    }
  }

  // Specs: which spec declares each criterion, and what it serves.
  let specReading: SourceReading = { measured: true };
  let claimReading: SourceReading = { measured: true };
  const declaredIn = new Map<string, string[]>();
  const serves = new Map<string, { numbers: number[]; line: number; text: string; cls: ProvenanceClass }>();
  const specs = markdownIn(root, o.specsDir);
  if (specs === null) specReading = { measured: false, why: `${o.specsDir} does not exist` };
  else {
    for (const spec of specs) {
      const text = read(spec);
      if (text === null) continue;
      for (const d of parseScDeclarations(text, spec)) declaredIn.set(d.id, [...new Set([...(declaredIn.get(d.id) ?? []), spec])]);
      const value = readSpecRequirements(join(root, o.specsDir), posix.relative(o.specsDir, spec)).serves;
      if (value === null) continue;
      const lines = text.split("\n");
      const at = lines.findIndex(l => /^serves:/.test(l));
      const parts = value.split(",").map(p => p.trim());
      const unread = parts.filter(p => !/^\d+$/.test(p));
      if (unread.length) unmeasured.push(`${spec}: serves ${unread.map(p => `"${p}"`).join(", ")}, which is not a claim number, so it is linked to no claim`);
      const numbers = parts.filter(p => /^\d+$/.test(p)).map(Number);
      if (numbers.length) serves.set(spec, { numbers, line: at + 1, text: (lines[at] ?? "").trim(), cls: classOf(spec, text) });
    }
  }
  let stated: number[] = [];
  const success = read(o.successFile);
  if (success === null) claimReading = { measured: false, why: `${o.successFile} could not be read, so no number is known to be a claim` };
  else stated = successClaimNumbers(success);
  if (claimReading.measured) {
    for (const [spec, s] of serves) {
      const unknown = s.numbers.filter(n => !stated.includes(n));
      if (unknown.length) unmeasured.push(`${spec}: serves ${unknown.join(", ")}, which ${o.successFile} does not state as a claim, so it is linked to no claim`);
    }
  }
  if (!specReading.measured && claimReading.measured) claimReading = { measured: false, why: `no spec was read: ${(specReading as { why: string }).why}` };

  // Mutation records.
  let mutationReading: SourceReading = { measured: true };
  const records: Array<{ path: string; guards: Set<string>; line: number; text: string; cls: ProvenanceClass }> = [];
  const recordPaths = markdownIn(root, o.mutationsDir);
  if (!testReading.measured) mutationReading = { measured: false, why: `the test tree was not read, so no record's guard could be matched to a test` };
  else if (recordPaths === null) mutationReading = { measured: false, why: `${o.mutationsDir} does not exist, so no mutation record was read` };
  else {
    for (const path of recordPaths) {
      const text = read(path);
      if (text === null) continue;
      const lines = text.split("\n");
      const at = lines.findIndex(l => /^\s*\*\*Guard:\*\*/.test(l));
      if (at < 0) {
        unmeasured.push(`${path}: names no **Guard:** line, so it is linked to no test`);
        continue;
      }
      const guards = new Set(lines.filter(l => /^\s*\*\*Guard:\*\*/.test(l)).flatMap(l => l.match(TEST_PATH) ?? []).map(g => g.replace(/^\.\//, "")));
      if (guards.size === 0) {
        unmeasured.push(`${path}: its **Guard:** line names no test path, so it is linked to no test`);
        continue;
      }
      for (const g of guards) if (testReading.measured && !testFiles.includes(g)) unmeasured.push(`${path}: its guard ${g} is not a test in ${o.testDir}`);
      records.push({ path, guards, line: at + 1, text: lines[at].trim(), cls: classOf(path, text) });
    }
  }

  const out: FeatureProof[] = featureFileLists.map(f => {
    const files = f.files.map(x => x.path);
    const own = new Set(files);

    const tests: TestLink[] = [];
    for (const t of testFiles) {
      const closure = testClosures.get(t);
      const hit = closure ? [...closure.values()].find(c => c.path !== t && own.has(c.path)) : undefined;
      if (!hit) continue;
      tests.push({ path: t, class: "generated-checked", via: { file: hit.path, reachedBy: hit.reachedBy }, claims: (testClaims.get(t) ?? []).map(c => c.id) });
    }
    const testSet = new Set(tests.map(t => t.path));

    const byCriterion = new Map<string, CriterionLinks>();
    const criterion = (id: string) => {
      if (!byCriterion.has(id)) byCriterion.set(id, { id, adrRows: [], testClaims: [] });
      return byCriterion.get(id)!;
    };
    const adrLinks = new Map<string, AdrRowLink[]>();
    for (const r of adrRows) {
      if (!r.files.some(x => own.has(posix.normalize(x)))) continue;
      criterion(r.row.criterion).adrRows.push(r.row);
      adrLinks.set(r.adr, [...(adrLinks.get(r.adr) ?? []), r.row]);
    }
    for (const t of tests) {
      for (const c of testClaims.get(t.path) ?? []) criterion(c.id).testClaims.push({ test: t.path, source: { path: t.path, line: c.line, text: c.text }, class: "declared-in-code" });
    }
    const criteria = [...byCriterion.values()].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));

    const claims: ClaimLink[] = [];
    if (claimReading.measured) {
      for (const [spec, s] of serves) {
        const mine = criteria.filter(c => (declaredIn.get(c.id) ?? []).includes(spec)).map(c => c.id);
        if (!mine.length) continue;
        for (const n of s.numbers.filter(n => stated.includes(n))) claims.push({ claim: n, spec, criteria: mine, source: { path: spec, line: s.line, text: s.text }, class: s.cls });
      }
    }

    const mutations: MutationLink[] = [];
    for (const r of records) {
      for (const g of [...r.guards].sort()) {
        if (testSet.has(g)) mutations.push({ record: r.path, test: g, source: { path: r.path, line: r.line, text: r.text }, class: r.cls });
      }
    }

    return {
      feature: f.feature,
      files,
      adrs: [...adrLinks].map(([adr, rows]) => ({ adr, rows })).sort((a, b) => a.adr.localeCompare(b.adr)),
      criteria,
      tests,
      claims,
      mutations,
    };
  });

  return { readings: { adrs: adrReading, specs: specReading, tests: testReading, claims: claimReading, mutations: mutationReading }, features: out, unmeasured };
}
