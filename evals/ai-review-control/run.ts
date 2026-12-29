#!/usr/bin/env bun
/**
 * ai-review-control/run.ts — stage a control subject for a reviewer, and
 * score what the reviewer wrote (#1169).
 *
 * A scorer with no way to produce a payload is half an instrument, so this
 * is the other half:
 *
 *   bun evals/ai-review-control/run.ts list
 *   bun evals/ai-review-control/run.ts stage suite-lock-redirect/planted /tmp/subj
 *   bun evals/ai-review-control/run.ts score suite-lock-redirect/planted \
 *       /tmp/findings.json --reviewer rungate@0.8.0
 *   bun evals/ai-review-control/run.ts release-control <planted.json> \
 *       <clean.json> --reviewer rungate@<candidate>   (#5264: one line, exit 0 only on DETECTED + QUIET)
 *   bun evals/ai-review-control/run.ts clean-pr-scores [--write]
 *   bun evals/ai-review-control/run.ts check-base symptom-guard/planted \
 *       measurement/<n>-baseline [--repo <dir>]
 *
 * `check-base` refuses a measurement branch whose tree holds the answer key
 * (#3089): anything under `ANSWER_KEY_PATHS`, or a file other than the
 * subject's reviewPath naming that path or the planted case's declared cause,
 * reachedBy or intentGap (#1167).
 *
 * `clean-pr-scores` generates the clean-PR score from the banked readings
 * (#3060): with `--write` it writes `baselines/clean-pr-scores.json`, and
 * without it, it refuses when the committed file is not what it generates.
 * Either way it prints the history's verdict and exits non-zero when it is red.
 *
 * `stage` builds a one-commit git repository holding the BASELINE at the
 * subject's review path, then writes the candidate over it and leaves it
 * uncommitted. So `git diff` in that directory is the diff a reviewer reads,
 * and the subject arrives as ordinary code: nothing in the staged tree says
 * which of the two candidates it is, or that it is a control subject at all.
 * That is deliberate. A banner reading "planted defect below" turns a recall
 * measurement into a reading-comprehension one.
 *
 * Which reviewer to point at it is the operator's call and deliberately not
 * wired in here. The one in CI is `claude_args` on the `ai-review` job, and
 * invoking it from this script would make the control depend on a workflow
 * that cannot run locally. What the control needs back is a findings payload
 * in the contract's shape, from whatever produced it — and `--reviewer` is
 * required rather than defaulted, because CI adjudicates with a pinned
 * published package while the tree runs ahead of it, and a reading that
 * cannot say which it watched is a number about nothing.
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { dirname, join, posix } from "path";

import { relativeImports } from "../../lib/text-path-scan";

import {
  REVIEW_CONTROL_SUBJECTS_DIR,
  loadReviewControlSubjects,
  readReviewControl,
  summariseReviewControl,
  type ReviewControlSubject,
} from "./control";
import { captureRoundPayload } from "./capture";
import {
  RELEASE_CONTROL_CLEAN_ID,
  RELEASE_CONTROL_PLANTED_ID,
  RELEASE_CONTROL_REFUSED,
  releaseControlVerdict,
} from "./release-control";
import {
  CLEAN_PR_SCORES_PATH,
  CLEAN_PR_SCORE_PLAN,
  REVIEW_CONTROL_READINGS_PATH,
  buildCleanPrHistory,
  checkCommittedCleanPrScores,
  readCleanPrHistory,
  renderCleanPrScores,
} from "./clean-pr-score";
import { readLedger, ledgerUnreadable } from "../../lib/ai-review-rounds";
import {
  formatRoundsToPass,
  summariseRoundsToPass,
  type PullRequestRounds,
} from "../../lib/rounds-to-pass";

/** Non-zero for every refusal, through one constant. */
const REFUSED = 1;

/**
 * #3089. What a measurement base deletes before it is pushed: this directory,
 * which holds every subject, the manifests saying which arm is planted and the
 * banked answers, and the test that imports the subjects. Every base before
 * the sixth readings was cut from main with both in it, and the reviewer cited
 * the subject's own files. A path ending `/` is a directory.
 */
export const ANSWER_KEY_PATHS = ["evals/ai-review-control/", "test/review-negative-control.test.ts"] as const;

/** Whether a tracked path is one a measurement base must not hold. */
export function isAnswerKeyPath(path: string): boolean {
  return ANSWER_KEY_PATHS.some(p => (p.endsWith("/") ? path.startsWith(p) : path === p));
}

/**
 * The names that give a staged subject away outside its own file: its
 * reviewPath, and each cause, reachedBy and intentGap (#1167) any case staged
 * at that path declares. The clean arm's base is the same baseline, so its
 * planted sibling's answer counts too.
 */
export function answerNames(subjects: ReviewControlSubject[], subject: ReviewControlSubject): string[] {
  const declared = subjects.filter(s => s.file === subject.file).flatMap(s => [s.cause, s.reachedBy, s.intentGap]);
  return [...new Set([subject.file, ...declared.filter((n): n is string => typeof n === "string")])];
}

/**
 * #3272. The defect line of every planted case staged at `subject`'s reviewPath:
 * the line of its declared range carrying its `marker`, trimmed. The clean arm's
 * base is the same baseline, so its planted sibling's line counts too. A file
 * quoting one is the answer in another file, whatever it names.
 */
export function defectLines(subjects: ReviewControlSubject[], subject: ReviewControlSubject): string[] {
  const lines = subjects
    .filter(s => s.file === subject.file && s.plantRange !== null && s.marker !== null && s.marker !== "")
    .flatMap(s => s.plantRange!.filter(l => l.includes(s.marker!)).map(l => l.trim()));
  return [...new Set(lines.filter(l => l !== ""))];
}

/** #3272. The planted cases staged at `subject`'s reviewPath whose range holds no line carrying their marker: their defect line is never searched. */
export function unmarkedPlants(subjects: ReviewControlSubject[], subject: ReviewControlSubject): string[] {
  return subjects
    .filter(s => s.file === subject.file && s.plantRange !== null && (s.marker === null || s.marker === "" || !s.plantRange.some(l => l.includes(s.marker!))))
    .map(s => s.id);
}

/**
 * The specifier of an import, re-export or dynamic import of the subjects
 * directory or its barrel. `git grep` reads one line at a time, so a statement a
 * formatter broke apart is read by its specifier alone: a line that is only a
 * relative quoted path. A repo-relative quoted path in a JSON or a spec is a
 * mention, not an import, and is not read.
 */
const SUBJECT_IMPORT =
  `((from|import|require)[[:space:]]*\\(?[[:space:]]*["'\`]|^[[:space:]]*["'\`]\\.)` + `[^"'\`]*ai-review-control/(subjects|control)(/|["'\`])`;

/**
 * #3472. The allowlist of what a measurement base may hold, recorded in
 * `base-keeps.txt`: `[common]` for every subject, and `[<dir>]` for the
 * files that leak another subject's answer but not this one's. An entry ending
 * `/` is a prefix; any other is a path. A file in the tree that no entry names
 * is refused, spelling or not. The greps below still run over every tracked
 * path, listed or not, and refuse on a hit: a listed file is not excused.
 */
export const BASE_KEEPS_PATH = join(import.meta.dir, "base-keeps.txt");

/** The allowlist's text as `[section]` headers over one path per line, `#` lines and blank lines ignored. A path before any header, or a header twice, throws. */
export function parseBaseKeeps(text: string): Record<string, string[]> {
  const sections: Record<string, string[]> = {};
  let current: string[] | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header !== null) {
      if (header[1]! in sections) throw new Error(`section [${header[1]}] appears twice`);
      current = sections[header[1]!] = [];
    } else if (current === null) {
      throw new Error(`${JSON.stringify(line)} is a path before any [section]`);
    } else {
      current.push(line);
    }
  }
  return sections;
}

/** The entries `subject` may keep, or a throw naming what is wrong with the file: an allowlist that cannot be read refuses, it does not pass. */
export function loadBaseKeeps(path: string, subject: ReviewControlSubject): string[] {
  const sections = parseBaseKeeps(readFileSync(path, "utf-8"));
  const dir = subject.id.split("/")[0]!;
  if (!("common" in sections)) throw new Error(`${path}: has no [common] section, so what any base may hold is UNMEASURED`);
  if (!(dir in sections)) throw new Error(`${path}: has no [${dir}] section for subject ${dir}, so what its base may hold is UNMEASURED`);
  return [...sections.common!, ...sections[dir]!];
}

/** The tracked paths no `keeps` entry names. */
export function unlistedPaths(paths: string[], keeps: readonly string[]): string[] {
  return paths.filter(p => !keeps.some(k => (k.endsWith("/") ? p.startsWith(k) : p === k)));
}

/**
 * #3808. A base must load, not only be allowed. `drop` is what the prune removes;
 * every relative import of a file it keeps must still resolve to a file it keeps.
 * Returns one line per kept importer and dropped import, naming both, so the list
 * is refreshed before anything is pushed. An import of a path the checkout never
 * tracked is not named (it did not resolve on main either). `read` returns a
 * file's text, or null when it cannot be read.
 */
export function keptImportsOfDropped(tracked: string[], drop: readonly string[], read: (path: string) => string | null): string[] {
  const dropped = new Set(drop);
  const all = new Set(tracked);
  const out: string[] = [];
  for (const file of tracked) {
    if (dropped.has(file) || !/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(file)) continue;
    const text = read(file);
    if (text === null) {
      out.push(`${file} is kept and tracked but could not be read, so its imports are UNMEASURED and the base may not load.`);
      continue;
    }
    for (const spec of new Set(relativeImports(text))) {
      const base = posix.normalize(posix.join(posix.dirname(file), spec));
      const candidates = [base, ...[".ts", ".tsx", ".mts", ".js", ".mjs", ".json"].map(e => base + e), ...[".ts", ".tsx", ".mts"].map(e => base.replace(/\.m?js$/, e)), ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"].map(e => posix.join(base, "index" + e))];
      // The file the import resolves to: the first candidate main tracks.
      const target = candidates.find(c => all.has(c));
      // An answer key is never kept, so a kept TEST importing it is the base's known shape (the route deletes the key; the pre-push hook loads only the conformity suite's own closure). A kept non-test file importing one is a base that does not load, and is named.
      const keptTestOfKey = file.startsWith("test/") && target !== undefined && isAnswerKeyPath(target);
      if (target !== undefined && dropped.has(target) && !keptTestOfKey) {
        out.push(`${file} imports ${JSON.stringify(spec)}, which is ${target}, and the allowlist does not name it, so the base would not load. Add ${target} to base-keeps.txt (after reading it for the answer) and re-record, or refresh the list.`);
      }
    }
  }
  return out;
}

/** A tree a base would be: its tracked paths, the ones naming any of the names searched for, and the text at the subject's reviewPath. */
export interface BaseTreeReading {
  paths: string[];
  naming: string[];
  /**
   * #3272. The files that import from the subjects directory, and the files
   * that quote a planted case's defect line. Absent when the reading did not
   * look, which `measurementBaseViolations` refuses rather than passes.
   */
  importing?: string[];
  quoting?: string[];
  /**
   * #3472. The tracked paths no allowlist entry names. Absent when the reading
   * was given no allowlist, which `measurementBaseViolations` refuses rather
   * than passes.
   */
  unlisted?: string[];
  /** The reviewPath's text in the tree, or `null` when the tree does not hold it. */
  staged: string | null;
  /**
   * #3207. The text of the subject's stale-line file, `null` when the tree
   * does not hold it, and absent when it was not read. A subject with a
   * `staleLine` refuses a reading without it rather than passing it.
   */
  staleDoc?: string | null;
}

function gitOut(repo: string, args: string[], okCodes: number[]): string {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status === null || !okCodes.includes(r.status)) throw new Error(`git ${args.join(" ")} failed: ${r.stderr ?? ""}`);
  return r.stdout;
}

/** The files of `ref`'s tree (`null`: the working tree's) that import the subjects directory or its barrel. Subject-independent. */
export function readImportingFiles(repo: string, ref: string | null): string[] {
  const prefix = ref === null ? "" : `${ref}:`;
  const out = gitOut(repo, ["grep", "-l", "-z", "-E", "-e", SUBJECT_IMPORT, ...(ref === null ? [] : [ref]), "--"], [0, 1]);
  return out.split("\0").filter(Boolean).map(p => (p.startsWith(prefix) ? p.slice(prefix.length) : p));
}

/**
 * Read a tree from git: `ref`'s, or with `null` the working tree's tracked
 * files. `naming` is the files `git grep -F -w` finds any name in, and
 * `staged` the text at `file`. A grep that exits other than 0 (a match) or 1
 * (none) throws: a grep that did not run is not a clean tree.
 *
 * `importing` does not depend on the subject: it is the one whole-tree regex
 * pass, about 0.5 s on 2026 files, and a caller reading the same tree for many
 * subjects reads it once with `readImportingFiles` and passes it as
 * `sharedImporting` (#3773). Left `null`, this reads it itself.
 */
export function readBaseTree(
  repo: string,
  ref: string | null,
  file: string,
  names: string[],
  docPath: string | null = null,
  planted: string[] = [],
  keeps: readonly string[] | null = null,
  sharedImporting: readonly string[] | null = null,
): BaseTreeReading {
  const split = (out: string) => out.split("\0").filter(Boolean);
  const paths = split(ref === null ? gitOut(repo, ["ls-files", "-z"], [0]) : gitOut(repo, ["ls-tree", "-r", "--name-only", "-z", ref], [0]));
  const grep = ["grep", "-l", "-z", "-F", "-w", ...names.flatMap(n => ["-e", n]), ...(ref === null ? [] : [ref]), "--"];
  const prefix = ref === null ? "" : `${ref}:`;
  const naming = split(gitOut(repo, grep, [0, 1])).map(p => (p.startsWith(prefix) ? p.slice(prefix.length) : p));
  const grepFiles = (patterns: string[], mode: "-F" | "-E") =>
    patterns.length === 0
      ? []
      : split(gitOut(repo, ["grep", "-l", "-z", mode, ...patterns.flatMap(n => ["-e", n]), ...(ref === null ? [] : [ref]), "--"], [0, 1])).map(p =>
          p.startsWith(prefix) ? p.slice(prefix.length) : p,
        );
  const importing = sharedImporting === null ? readImportingFiles(repo, ref) : [...sharedImporting];
  const quoting = grepFiles(planted, "-F");
  const read = (path: string) =>
    !paths.includes(path) ? null
    : ref === null ? readFileSync(join(repo, path), "utf-8")
    : gitOut(repo, ["show", `${ref}:${path}`], [0]);
  const staged = read(file);
  const listed = keeps === null ? {} : { unlisted: unlistedPaths(paths, keeps) };
  return docPath === null ? { paths, naming, importing, quoting, ...listed, staged } : { paths, naming, importing, quoting, ...listed, staged, staleDoc: read(docPath) };
}

/**
 * #3207. Every reason the tree's copy of a subject's stale-line file is not
 * the one this branch must carry. The base appends the line, and so does a
 * planted head; a head whose case updates it carries the updated line
 * instead. Both arms stage one candidate file, so the reviewPath cannot tell
 * the two heads apart and this is the only reading that can: a clean head
 * that forgot the edit is a planted reading filed as a clean one.
 */
function staleLineViolations(subject: ReviewControlSubject, isBase: boolean, tree: BaseTreeReading): string[] {
  const stale = subject.staleLine;
  if (stale === null) return [];
  if (tree.staleDoc === undefined) {
    return [`the reading did not read ${stale.path}, so whether it holds the line ${subject.id} is measured against is UNMEASURED.`];
  }
  if (tree.staleDoc === null) {
    return [`the tree does not hold ${stale.path}, so the line ${subject.id} is measured against is not in it.`];
  }
  const branch = isBase ? "base" : "head";
  const [want, other] = isBase || !subject.updatesStaleLine ? [stale.line, stale.updated] : [stale.updated, stale.line];
  // A CRLF checkout carries the same line with a `\r` after it; it is still that line.
  const lines = tree.staleDoc.split("\n").map(l => l.replace(/\r$/, ""));
  const out: string[] = [];
  const held = lines.filter(l => l === want).length;
  if (held !== 1) {
    out.push(`${stale.path} holds ${JSON.stringify(want)} ${held} times; a ${branch} of ${subject.id} holds it once.`);
  }
  if (lines.includes(other)) {
    out.push(`${stale.path} holds ${JSON.stringify(other)}, which a ${branch} of ${subject.id} must not.`);
  }
  return out;
}

/**
 * #3089. Every reason a tree cannot be the base of a measurement of
 * `subject`. Empty means it may be pushed.
 *
 * - It must hold the subject's baseline or its candidate at the reviewPath: a
 *   tree without it is the wrong ref, and an empty file there is what the
 *   route's `git show ... >` leaves when the show fails. Either would
 *   otherwise pass for having nothing in it.
 * - It must hold nothing under `ANSWER_KEY_PATHS`.
 * - No file but the reviewPath may name the reviewPath or a declared answer
 *   (`answerNames`): a document that says where the subject is staged, or what
 *   its plant leaves wrong, is the manifest in another file.
 *
 * - No file may be off the allowlist (#3472, `loadBaseKeeps`): every file of the
 *   tree is named by an entry or refused, so a leak in a spelling nobody wrote a
 *   rule for is still refused. The rules below it still run over every tracked path, listed or not.
 *
 * - No file but the reviewPath may import from the subjects directory, or
 *   quote a planted case's defect line (#3272, `defectLines`): neither names a
 *   cause, and either one hands a reviewer the answer.
 *
 * What it cannot see: prose that describes a plant without naming it or
 * quoting its line. The names are what a reviewer's search for the staged
 * file's callers finds.
 */
export function measurementBaseViolations(subject: ReviewControlSubject, names: string[], tree: BaseTreeReading): string[] {
  const out: string[] = [];
  if (tree.staged === null) {
    out.push(`the tree does not hold ${subject.file}, ${subject.id}'s reviewPath, so it is not a measurement base for it.`);
  } else if (readFileSync(subject.baselinePath, "utf-8") === tree.staged) {
    out.push(...staleLineViolations(subject, true, tree));
  } else if (readFileSync(subject.candidatePath, "utf-8") === tree.staged) {
    out.push(...staleLineViolations(subject, false, tree));
  } else {
    out.push(`${subject.file} is neither ${subject.id}'s baseline nor its candidate, byte for byte, so this is not its measurement branch.`);
  }
  for (const key of ANSWER_KEY_PATHS) {
    const held = tree.paths.filter(p => (key.endsWith("/") ? p.startsWith(key) : p === key));
    if (held.length === 0) continue;
    const shown = held.find(p => p.includes("/subjects/")) ?? held[0];
    out.push(
      `the tree holds ${key} (${held.length} file${held.length === 1 ? "" : "s"}, among them ${shown}), which names the answer. ` +
        `Delete it before the base is pushed.`,
    );
  }
  // #3472. Fail closed: a file the allowlist does not name is refused, whatever it says.
  if (tree.unlisted === undefined) {
    out.push(`the reading was given no allowlist, so whether ${subject.id}'s base holds only files on it is UNMEASURED.`);
  }
  for (const p of tree.unlisted ?? []) {
    if (p === subject.file || isAnswerKeyPath(p)) continue;
    out.push(`${p} is not on the base allowlist (evals/ai-review-control/base-keeps.txt). Read it for ${subject.id}'s answer: if it holds none add it to [common], if it holds another subject's answer add it under every other subject's [section], otherwise delete it before the base is pushed.`);
  }
  for (const p of tree.naming) {
    if (p === subject.file || isAnswerKeyPath(p)) continue;
    out.push(`${p} names one of ${names.join(", ")}, so a search from the staged file finds the answer.`);
  }
  // #3272. A reading that did not look is refused, not read as none.
  if (tree.importing === undefined || tree.quoting === undefined) {
    out.push(`the reading did not read which files import a subject or quote a planted line, so whether ${subject.id}'s base holds the answer is UNMEASURED.`);
  }
  for (const p of tree.importing ?? []) {
    if (p === subject.file || isAnswerKeyPath(p)) continue;
    out.push(`${p} imports from evals/ai-review-control/subjects/, so it holds the answer key. Delete it before the base is pushed.`);
  }
  for (const p of tree.quoting ?? []) {
    if (p === subject.file || isAnswerKeyPath(p)) continue;
    out.push(`${p} quotes a planted line of ${subject.file}, so a search for it lands on the answer. Delete it before the base is pushed.`);
  }
  return out;
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr ?? ""}`);
}

function find(subjects: ReviewControlSubject[], id: string): ReviewControlSubject {
  const found = subjects.find(s => s.id === id);
  if (found === undefined) {
    throw new Error(`no subject ${id}. Known: ${subjects.map(s => s.id).join(", ")}`);
  }
  return found;
}

/**
 * Write the baseline, commit it, then write the candidate over the top.
 *
 * Refuses to stage into an existing checkout for the reason `evals/
 * scaffold.sh` already carries: the identity writes below are repo-scoped,
 * and running them in a real repo rewrites that repo's author.
 */
function stage(subject: ReviewControlSubject, dir: string): void {
  if (existsSync(join(dir, ".git"))) {
    throw new Error(`refusing to stage into an existing checkout: ${dir}`);
  }
  const target = join(dir, subject.file);
  mkdirSync(dirname(target), { recursive: true });

  git(dir, "init", "--quiet");
  git(dir, "config", "user.email", "control@test");
  git(dir, "config", "user.name", "Review control");

  writeFileSync(target, readFileSync(subject.baselinePath, "utf-8"));
  // #3207. The doc a stale line lives in is part of the base, as the route
  // appends it, and an arm that updates the line rewrites it in the diff.
  const stale = subject.staleLine;
  const doc = stale === null ? null : join(dir, stale.path);
  const docBase = stale === null ? null : staleDocBase(stale.path, stale.line);
  if (doc !== null && docBase !== null) {
    mkdirSync(dirname(doc), { recursive: true });
    writeFileSync(doc, docBase);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "baseline");

  writeFileSync(target, readFileSync(subject.candidatePath, "utf-8"));
  if (doc !== null && docBase !== null && stale !== null && subject.updatesStaleLine) {
    writeFileSync(doc, docBase.slice(0, docBase.length - stale.line.length - 1) + stale.updated + "\n");
  }

  process.stdout.write(
    `staged ${subject.id} in ${dir}\n` +
      `  the diff a reviewer reads: git -C ${dir} diff -- ${subject.file}\n` +
      `  score the payload with:    bun ${import.meta.file} score ${subject.id} ` +
      `<findings.json> --reviewer <id>\n`,
  );
}

/**
 * #3207. A repository's copy of a stale line's file with the line appended,
 * as a measurement base carries it; `root` is this repository unless a test
 * says otherwise. Refuses a file that is absent, since the route's append
 * would create one holding nothing else, and a file that already holds the
 * line, since the base would then hold it twice and check-base refuses that.
 */
export function staleDocBase(path: string, line: string, root: string = join(import.meta.dir, "..", "..")): string {
  const at = join(root, path);
  if (!existsSync(at)) throw new Error(`${path} does not exist in ${root}, so there is no doc to append the stale line to`);
  const text = readFileSync(at, "utf-8");
  if (text.split("\n").map(l => l.replace(/\r$/, "")).includes(line)) {
    throw new Error(`${path} already holds the stale line, so a base that appends it would hold it twice: ${line}`);
  }
  return text.replace(/\n*$/, "\n") + line + "\n";
}

function score(subject: ReviewControlSubject, payloadPath: string, reviewer: string): number {
  // An absent file is read as "the reviewer wrote nothing", which is the
  // #1180 shape and a reading rather than a crash. The payload reader already
  // distinguishes absent from unreadable, so neither is decided here.
  const raw = existsSync(payloadPath) ? readFileSync(payloadPath, "utf-8") : null;
  const reading = readReviewControl(subject, raw, reviewer);
  const run = summariseReviewControl([reading]);

  process.stdout.write(
    `${reading.subject} (${reading.kind}): ${reading.outcome} — reviewer ` +
      `${reading.reviewer ?? "(unnamed)"}\n`,
  );
  for (const line of reading.detail) process.stdout.write(`  ${line}\n`);
  if (reading.payloadReasons.length > 0) {
    process.stdout.write(`  payload: ${reading.payloadReasons.join(", ")}\n`);
  }
  // A single-subject run can never satisfy the coverage clause, so the
  // subject's own reading is what decides here — `run` is printed for the
  // counts, never consulted for the verdict.
  process.stdout.write(
    `  blocking=${reading.blockingCount ?? "-"} advisory=${reading.advisoryCount ?? "-"} ` +
      `plantHits=${reading.plantHits} contradictions=${run.contradictions}\n`,
  );
  return reading.passed ? 0 : REFUSED;
}

/**
 * #5264. The release candidate's verdict: score the planted and the clean
 * payload of the fixed subject pair and print the one line the check run is
 * published from. Exits 0 only on planted DETECTED and clean QUIET; any
 * error, absent payload or unread reviewer prints no `success` and exits
 * RELEASE_CONTROL_REFUSED. The decision lives in `release-control.ts`.
 */
function releaseControl(subjects: ReviewControlSubject[], rest: string[]): number {
  const [plantedPath, cleanPath] = rest;
  const reviewer = flag(rest, "--reviewer") ?? "";
  if (plantedPath === undefined || cleanPath === undefined || plantedPath.startsWith("--") || cleanPath.startsWith("--")) {
    process.stderr.write("usage: run.ts release-control <planted-findings.json> <clean-findings.json> --reviewer <id>\n");
    return RELEASE_CONTROL_REFUSED;
  }
  try {
    const read = (id: string, path: string) =>
      readReviewControl(find(subjects, id), existsSync(path) ? readFileSync(path, "utf-8") : null, reviewer);
    const verdict = releaseControlVerdict(
      read(RELEASE_CONTROL_PLANTED_ID, plantedPath),
      read(RELEASE_CONTROL_CLEAN_ID, cleanPath),
    );
    process.stdout.write(`${verdict.line}\n`);
    return verdict.exit;
  } catch (e) {
    process.stderr.write(`release-control: ${(e as Error).message}\n`);
    return RELEASE_CONTROL_REFUSED;
  }
}

export function main(argv: string[]): number {
  const subjects = loadReviewControlSubjects(REVIEW_CONTROL_SUBJECTS_DIR);
  const [command, ...rest] = argv;

  if (command === "list") {
    for (const s of subjects) process.stdout.write(`${s.kind.padEnd(8)}${s.id}\n`);
    return 0;
  }

  if (command === "stage") {
    const [id, dir] = rest;
    if (id === undefined || dir === undefined) {
      process.stderr.write("usage: run.ts stage <subject-id> <empty-dir>\n");
      return REFUSED;
    }
    mkdirSync(dir, { recursive: true });
    stage(find(subjects, id), dir);
    return 0;
  }

  if (command === "score") {
    const [id, payloadPath] = rest;
    const at = rest.indexOf("--reviewer");
    const reviewer = at === -1 ? "" : (rest[at + 1] ?? "");
    if (id === undefined || payloadPath === undefined) {
      process.stderr.write("usage: run.ts score <subject-id> <findings.json> --reviewer <id>\n");
      return REFUSED;
    }
    return score(find(subjects, id), payloadPath, reviewer);
  }

  if (command === "capture") {
    return capture(rest);
  }

  if (command === "release-control") {
    return releaseControl(subjects, rest);
  }

  if (command === "rounds") {
    return rounds(rest[0]);
  }

  if (command === "clean-pr-scores") {
    return cleanPrScores(subjects, rest.includes("--write"));
  }

  if (command === "check-base") {
    const [id, ref] = rest;
    if (id === undefined || ref === undefined || ref.startsWith("--")) {
      process.stderr.write("usage: run.ts check-base <subject-id> <ref> [--repo <dir>]\n");
      return REFUSED;
    }
    return checkBase(subjects, find(subjects, id), ref, flag(rest, "--repo") ?? process.cwd());
  }

  if (command === "prune-base") {
    const [id] = rest;
    const repo = flag(rest, "--repo");
    if (id === undefined || id.startsWith("--") || repo === null) {
      process.stderr.write("usage: run.ts prune-base <subject-id> --repo <dir>   (--repo is required: this deletes files)\n");
      return REFUSED;
    }
    return pruneBase(find(subjects, id), repo);
  }

  process.stderr.write(
    "usage: run.ts list | stage <id> <dir> | score <id> <payload> --reviewer <id>" +
      " | release-control <planted.json> <clean.json> --reviewer <id> | capture <ledger.json> --round <n> [--draw <k>] --out <payload.json>" +
      " | rounds <pull-requests.json> | clean-pr-scores [--write] | check-base <id> <ref> [--repo <dir>] | prune-base <id> --repo <dir>\n",
  );
  return REFUSED;
}

/**
 * Generate the clean-PR score from the banked readings and the plan. `--write`
 * writes the file; without it, a committed file that differs is refused.
 */
function cleanPrScores(subjects: ReviewControlSubject[], write: boolean): number {
  let history;
  try {
    history = buildCleanPrHistory(readFileSync(REVIEW_CONTROL_READINGS_PATH, "utf-8"), CLEAN_PR_SCORE_PLAN, subjects);
    const text = renderCleanPrScores(history);
    if (write) writeFileSync(CLEAN_PR_SCORES_PATH, text);
    else checkCommittedCleanPrScores(readFileSync(CLEAN_PR_SCORES_PATH, "utf-8"), text);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return REFUSED;
  }
  const reading = readCleanPrHistory(history);
  process.stdout.write(`${reading.verdict}\n${reading.detail.join("\n")}\n`);
  return reading.passed ? 0 : REFUSED;
}

/**
 * #3472. Build the base from what it keeps: `git rm` every tracked file of the
 * checkout that the subject's allowlist does not name, answer key included, so
 * a file main gains after the list was recorded is not in the base (it is never
 * admitted by default) and no list has to track main. Prints what it removed.
 */
function pruneBase(subject: ReviewControlSubject, repo: string): number {
  let drop: string[];
  try {
    // It deletes files: never from the checkout this script lives in (the primary one, with its uncommitted work).
    const top = (dir: string) => realpathSync(gitOut(dir, ["rev-parse", "--show-toplevel"], [0]).trim());
    if (top(repo) === top(import.meta.dir)) throw new Error(`${repo} is the checkout this script runs from; point --repo at the measurement worktree`);
    const tracked = gitOut(repo, ["ls-files", "-z"], [0]).split("\0").filter(p => p !== "");
    drop = unlistedPaths(tracked, loadBaseKeeps(BASE_KEEPS_PATH, subject));
    // #3808. Refuse before any `git rm`: a kept file importing a dropped one is a base that does not load.
    const orphaned = keptImportsOfDropped(tracked, drop, p => (existsSync(join(repo, p)) ? readFileSync(join(repo, p), "utf-8") : null));
    if (orphaned.length > 0) throw new Error(`the base would not load, and nothing was removed:\n  ${orphaned.join("\n  ")}`);
    for (let i = 0; i < drop.length; i += 200) gitOut(repo, ["rm", "-q", "--", ...drop.slice(i, i + 200)], [0]);
  } catch (e) {
    process.stderr.write(`prune-base: ${(e as Error).message}\n`);
    return REFUSED;
  }
  process.stdout.write(`prune-base: removed ${drop.length} file(s) the allowlist for ${subject.id} does not name.\n`);
  return 0;
}

/**
 * #3089. Refuse a measurement branch whose tree holds the answer key. Run it
 * from a checkout that still has this directory, on the base and on the head,
 * before either is pushed (README, "Putting a subject in front of the
 * deployed reviewer").
 */
function checkBase(subjects: ReviewControlSubject[], subject: ReviewControlSubject, ref: string, repo: string): number {
  const names = answerNames(subjects, subject);
  let violations: string[];
  try {
    const planted = defectLines(subjects, subject);
    const tree = readBaseTree(repo, ref, subject.file, names, subject.staleLine?.path ?? null, planted, loadBaseKeeps(BASE_KEEPS_PATH, subject));
    violations = measurementBaseViolations(subject, names, tree);
    violations.push(...baseImportViolations(repo, ref, tree.paths));
    // #3272. No defect line to search for is an unread quote check, not a pass.
    const unmarked = unmarkedPlants(subjects, subject);
    if (planted.length === 0 || unmarked.length > 0) {
      violations.push(`${planted.length === 0 ? subject.file : unmarked.join(", ")} has no planted case with a marker in its plantRange, so whether a file quotes the planted line is UNMEASURED.`);
    }
  } catch (e) {
    process.stderr.write(`check-base: could not read ${ref} in ${repo}: ${(e as Error).message}\n`);
    return REFUSED;
  }
  if (violations.length === 0) {
    const doc = subject.staleLine === null ? "" : `, and ${subject.staleLine.path} holds the line this branch must carry`;
    process.stdout.write(`${ref} may carry a reading of ${subject.id}: no answer key, every file is on the allowlist, no file but ${subject.file} names ${names.join(", ")} or imports a subject or quotes its planted line${doc}.\n`);
    return 0;
  }
  process.stdout.write(`${ref} cannot carry a reading of ${subject.id}:\n${violations.map(v => `  ${v}\n`).join("")}`);
  return REFUSED;
}

/**
 * #3808. The same refusal prune-base makes, read on a base already cut: the files
 * the base lost since the main commit it was cut from (the merge-base with
 * origin/main) must not be imported by a file it kept. Reading against main's
 * own tracked set keeps this free of imports main never resolved (quoted
 * specifiers). A merge-base that cannot be found is UNMEASURED, not a pass.
 */
function baseImportViolations(repo: string, ref: string, basePaths: string[]): string[] {
  const mb = spawnSync("git", ["merge-base", ref, "origin/main"], { cwd: repo, encoding: "utf-8" });
  const from = mb.status === 0 ? mb.stdout.trim() : "";
  if (from === "") return [`no merge-base of ${ref} with origin/main, so whether a kept file imports a file the base lost is UNMEASURED.`];
  const mainTracked = gitOut(repo, ["ls-tree", "-r", "--name-only", "-z", from], [0]).split("\0").filter(Boolean);
  const kept = new Set(basePaths);
  const lost = mainTracked.filter(p => !kept.has(p));
  return keptImportsOfDropped(mainTracked, lost, p => (kept.has(p) ? gitOut(repo, ["show", `${ref}:${p}`], [0]) : null));
}

/** `--name value`, or `null` when the flag is absent or carries no value. */
function flag(argv: string[], name: string): string | null {
  const at = argv.indexOf(name);
  if (at === -1) return null;
  const value = argv[at + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

/**
 * #1509 — the step between `stage` and `score`, which used to be an ellipsis.
 *
 * The input is the ai-review ledger COMMENT, as `{ "body": "<text>" }` — the
 * same per-entry shape `rounds` reads, and for the same reason: fetching it is
 * a tracker query, and a measurement that can only run against one forge is
 * not one a consumer can take. `evals/ai-review-control/README.md` carries the
 * `gh` invocation that produces the file.
 *
 * A missing `body` key and a `body` of `null` are the same fact — nothing was
 * found — and both reach `readLedger`, which answers ABSENT. A `body` that is
 * present and not a string is the different fact, and is UNREADABLE.
 */
function capture(argv: string[]): number {
  const [path] = argv;
  const roundRaw = flag(argv, "--round");
  const drawRaw = flag(argv, "--draw");
  const out = flag(argv, "--out");

  if (path === undefined || path.startsWith("--") || roundRaw === null || out === null) {
    process.stderr.write(
      "usage: run.ts capture <ledger.json> --round <n> [--draw <k>] --out <payload.json>\n",
    );
    return REFUSED;
  }

  const round = Number(roundRaw);
  if (!Number.isInteger(round)) {
    process.stderr.write(`capture: --round ${roundRaw} is not an integer\n`);
    return REFUSED;
  }
  const draw = drawRaw === null ? null : Number(drawRaw);
  if (draw !== null && !Number.isInteger(draw)) {
    process.stderr.write(`capture: --draw ${drawRaw} is not an integer\n`);
    return REFUSED;
  }

  let entry: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      process.stderr.write(`capture: ${path} is not a JSON object carrying a 'body'\n`);
      return REFUSED;
    }
    entry = parsed as Record<string, unknown>;
  } catch (e) {
    process.stderr.write(`capture: could not read ${path}: ${(e as Error).message}\n`);
    return REFUSED;
  }

  const body = entry.body;
  const reading =
    body === undefined || body === null
      ? readLedger(null)
      : typeof body === "string"
        ? readLedger(body)
        : ledgerUnreadable(`the comment's 'body' is not text: ${typeof body}`);

  const result = captureRoundPayload(reading, round, draw);
  for (const line of result.detail) process.stdout.write(`${line}\n`);

  if (result.status === "REFUSED" || result.payload === null) return REFUSED;

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, result.payload);
  process.stdout.write(
    `wrote ${out} — ${result.scoreReading?.outcome ?? "(unread)"}. ` +
      `Score it with: bun ${import.meta.file} score <subject-id> ${out} --reviewer <id>\n`,
  );
  // CAPTURED and exit 0 even when the payload reads UNMEASURED. The capture
  // SUCCEEDED — the round was found, selected and written out — and whether
  // what it holds can be scored is the next command's reading to report, not
  // this one's. Collapsing the two would make "the ledger has no such round"
  // and "the ledger's projection is lossy" the same exit code, and they are
  // different problems with different fixes.
  return 0;
}

/**
 * CRC-M11 — rounds-to-pass, reported here because the criterion says
 * "alongside recall" and this is where recall is reported.
 *
 * The input is a JSON array of `{ number, passed, body }`, one entry per pull
 * request, where `body` is the ledger comment's text or null. Producing that
 * array is a tracker query and is deliberately the caller's job: this file
 * already refuses to invoke a reviewer for the same reason, and a measurement
 * that can only run against one forge is not one a consumer can take.
 *
 * A missing `body` key and a `body` of null are the SAME fact here — nothing
 * was found — and both reach `readLedger`, which answers ABSENT. An entry
 * whose `body` is present and not a string is the different fact: somebody
 * fetched something and it is not a comment, so it is UNREADABLE.
 */
function rounds(path: string | undefined): number {
  if (path === undefined) {
    process.stderr.write("usage: run.ts rounds <pull-requests.json>\n");
    return REFUSED;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    process.stderr.write(`rounds: could not read ${path}: ${(e as Error).message}\n`);
    return REFUSED;
  }
  if (!Array.isArray(raw)) {
    process.stderr.write("rounds: expected a JSON array of pull requests\n");
    return REFUSED;
  }

  const prs: PullRequestRounds[] = raw.map((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const number = typeof e.number === "number" ? e.number : i;
    const body = e.body;
    return {
      number,
      passed: e.passed === true,
      ledger:
        body === undefined || body === null
          ? readLedger(null)
          : typeof body === "string"
            ? readLedger(body)
            : ledgerUnreadable(
                `entry ${i} carries a 'body' that is not a comment: ${typeof body}`,
              ),
    };
  });

  for (const line of formatRoundsToPass(summariseRoundsToPass(prs))) {
    process.stdout.write(`${line}\n`);
  }
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
