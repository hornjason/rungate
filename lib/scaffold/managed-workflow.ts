/**
 * managed-workflow.ts — deciding what a re-scaffold is allowed to do to a
 * workflow file a consumer has since edited (#216).
 *
 * `createCiWorkflows` ended in two unconditional `writeFileSync` calls, and
 * re-scaffolding is the documented way both to onboard a consumer AND to
 * update one. So every update destroyed whatever the consumer had added to
 * `.github/workflows/ci.yml`. That is the whole of SUCCESS.md claim 5 — the
 * harness works on a repo that is not this one — and it could not be claimed
 * while the first real consumer's build would be deleted by the second run.
 *
 * ## The one hard problem
 *
 * Given a file on disk and a freshly generated one, the harness has to tell
 * three things apart:
 *
 *   a. content the harness wrote and is now regenerating differently
 *      (a config change: a shorter branch list, a different bun version)
 *   b. content the consumer added that the harness can carry over (a job)
 *   c. content the consumer added that the harness CANNOT carry over (a step
 *      inside a job the harness owns, a hand-written file predating rungate)
 *
 * Text comparison alone cannot separate (a) from (c): both look like "a line
 * that was there and is not in the new output". So the harness records what it
 * wrote. Every file it writes carries
 *
 *     # rungate-managed-sha256: <hex>
 *
 * over the harness-authored region with the marker line removed. On the next
 * run that region is reconstructed out of the file on disk and re-hashed. A
 * match proves the harness authored every line of it, so those lines may be
 * replaced freely — that is case (a). No match, or no marker at all, means the
 * harness can prove nothing, and anything it would drop is treated as the
 * consumer's — case (c), which is refused rather than written.
 *
 * Case (b) is the merge: consumer-only jobs and consumer-only top-level keys
 * are carried into the new output verbatim.
 *
 * ## Deliberately fail-closed
 *
 * When the harness cannot prove it wrote something, it refuses. A consumer
 * whose ci.yml predates rungate gets a refusal on first scaffold rather than a
 * replaced build, and `--force` is the only thing that overrides it. A refusal
 * a consumer has to read is cheap; a deleted deploy job is not.
 */
/** A top-level YAML key at column zero. Block scalars are always indented. */
const TOP_LEVEL_KEY = /^([A-Za-z_][A-Za-z0-9_.\-]*):(?:\s|$)/;

interface Section {
  key: string;
  /**
   * The contiguous comment block introducing this key, held apart from the
   * section it precedes so it can travel with the key (#941).
   *
   * Empty for the leading preamble and for any key with nothing above it.
   * `[...intro, ...lines]` is always the section as it appeared in the file.
   */
  intro: string[];
  lines: string[];
}

interface JobBlock {
  name: string;
  lines: string[];
}

// ── reading the shape of a workflow file ───────────────────────────────────

/**
 * Split the comment block introducing the NEXT top-level key off the end of a
 * section (#941).
 *
 * The same rule `parseSubKeys` applies one level down, and deliberately so:
 * a run of comments immediately above a key belongs to that key, because the
 * whole reason to read this structure is to carry a generated key into a
 * consumer's file and a key carried without its reason is a key the next
 * person deletes. Two mechanisms for associating comments with keys would be
 * worse than the bug, so `isIntroLine` is the one place that decides.
 *
 * Column zero only. A top-level key's comment is never indented, and an
 * indented one is commentary inside the mapping above — `permissions:` carries
 * eight lines of it, and moving those onto the next key would be the #482
 * incident with the harness holding the pen.
 *
 * Blank lines leading the block stay behind: they separate it from the section
 * above rather than introducing the key below. A suffix of nothing but blanks
 * is layout, and is left alone.
 */
function splitIntroducingComment(lines: string[]): [string[], string[]] {
  const isIntroLine = (l: string) => l.trim() === "" || l.startsWith("#");
  let at = lines.length;
  while (at > 0 && isIntroLine(lines[at - 1])) at--;
  while (at < lines.length && lines[at].trim() === "") at++;
  if (at >= lines.length || !lines[at].startsWith("#")) return [lines, []];
  return [lines.slice(0, at), lines.slice(at)];
}

function splitTopLevel(text: string): Section[] {
  const out: Section[] = [];
  let cur: Section = { key: "", intro: [], lines: [] };
  for (const line of text.split("\n")) {
    const m = TOP_LEVEL_KEY.exec(line);
    if (m) {
      if (cur.key !== "" || cur.lines.length > 0) out.push(cur);
      cur = { key: m[1], intro: [], lines: [line] };
    } else {
      cur.lines.push(line);
    }
  }
  out.push(cur);

  // Move each introducing comment block onto the key it introduces (#941).
  //
  // The leading preamble is exempt. It is the managed banner — the one part of
  // the file the harness authors outright, replaced whole by the merge — and
  // reading it as an introduction to `name:` would hand the banner to a
  // consumer section and lose it the moment the consumer already had one.
  for (let i = 1; i < out.length; i++) {
    const above = out[i - 1];
    if (above.key === "") continue;
    const [kept, intro] = splitIntroducingComment(above.lines);
    above.lines = kept;
    out[i].intro = intro;
  }
  return out;
}

/**
 * Split a `jobs:` section into its header and one block per job.
 *
 * A job starts at the shallowest indentation in the section, which is how YAML
 * mapping keys work. Each block keeps every line up to the next job — blank
 * lines included — so putting the blocks back together is byte-exact.
 */
function parseJobsSection(lines: string[]): { head: string[]; jobs: JobBlock[] } {
  const body = lines.slice(1);
  let base = -1;
  for (const l of body) {
    if (l.trim() === "") continue;
    // Comments do not set the indentation of a YAML mapping, and a consumer's
    // trailing `# note` at column zero lands in this section because it is not
    // a top-level key. Letting it set `base` to 0 made every job fail the
    // `indent === base` test, so the whole mapping was read as section head
    // and the merge dropped every consumer job — caught by the loss count
    // rather than written, but a silent destruction one refusal away.
    if (l.trimStart().startsWith("#")) continue;
    const indent = l.length - l.trimStart().length;
    if (base < 0 || indent < base) base = indent;
  }
  const isJobStart = (l: string) =>
    base >= 0 &&
    l.length - l.trimStart().length === base &&
    /^[A-Za-z0-9_.\-]+:\s*(#.*)?$/.test(l.trim());

  const head = [lines[0]];
  const jobs: JobBlock[] = [];
  for (const l of body) {
    if (isJobStart(l)) {
      jobs.push({ name: l.trim().replace(/:.*$/, ""), lines: [l] });
    } else if (jobs.length === 0) {
      head.push(l);
    } else {
      jobs[jobs.length - 1].lines.push(l);
    }
  }
  return { head, jobs };
}

interface SubBlock {
  key: string;
  lines: string[];
}

/**
 * Split a non-`jobs` top-level section into its key line and one block per
 * sub-key (#839).
 *
 * The same shape `parseJobsSection` reads, with two deliberate differences.
 * A sub-key here may carry a value on its own line (`contents: read`), which a
 * job name never does. And a run of comments immediately above a sub-key
 * belongs to that sub-key rather than to the one before it, because the whole
 * point of reading this structure is to carry a generated sub-key into a
 * consumer's file and the generated `merge_group:` is eleven lines of comment
 * explaining why it has no `branches:` filter. Carrying the key without its
 * reason is how the next person deletes it.
 *
 * That is the opposite of the rule for TOP-LEVEL keys, where a comment stays
 * with the key above it (#482) — top-level sections are never relocated, so
 * nothing there needs to travel.
 */
function parseSubKeys(lines: string[]): { head: string[]; blocks: SubBlock[] } {
  const body = lines.slice(1);
  let base = -1;
  for (const l of body) {
    if (l.trim() === "") continue;
    if (l.trimStart().startsWith("#")) continue;
    const indent = l.length - l.trimStart().length;
    // A column-zero line inside a section is a trailing comment or stray text,
    // never a sub-key. Letting it set `base` to 0 is the bug
    // `parseJobsSection` records for comments; here the guard is structural.
    if (indent === 0) continue;
    if (base < 0 || indent < base) base = indent;
  }
  const isSubKey = (l: string) =>
    base > 0 &&
    l.length - l.trimStart().length === base &&
    /^[A-Za-z0-9_.\-]+:(\s|$)/.test(l.trim());

  const head = [lines[0]];
  const blocks: SubBlock[] = [];
  /** Comments and blanks held back until we know what they introduce. */
  let pending: string[] = [];
  const open = () => (blocks.length === 0 ? head : blocks[blocks.length - 1].lines);
  for (const l of body) {
    if (isSubKey(l)) {
      blocks.push({ key: l.trim().replace(/:.*$/, ""), lines: [...pending, l] });
      pending = [];
      continue;
    }
    if (l.trim() === "" || l.trimStart().startsWith("#")) {
      pending.push(l);
      continue;
    }
    open().push(...pending, l);
    pending = [];
  }
  // Whatever is left introduces nothing; it stays where the consumer put it.
  open().push(...pending);
  return { head, blocks };
}

/**
 * The consumer's section with the generated sub-keys it does not have appended
 * (#839).
 *
 * Only the sub-keys it does NOT have. A sub-key both sides declare is a local
 * knob — a branch list, a runner label, a permission the consumer widened —
 * and the consumer's value stands. What the harness takes back is the
 * STRUCTURE: a trigger or a permission the generator learned since this file
 * was written, which under the previous rule could never reach an already
 * scaffolded repo at all because every non-`jobs` key the consumer had was
 * the consumer's whichever side the merge was walking.
 *
 * Appended rather than interleaved, for the reason the whole of #482 exists:
 * a key that moves away from the comment introducing it reads as a deletion.
 */
/**
 * The consumer's sub-keys that this generator computes and has stopped
 * emitting (#923).
 *
 * Read off the SAME `parseSubKeys` both sides of the merge read, so the thing
 * removed and the thing reported removed cannot be two different readings.
 * The scalar guard is the same one `mergeTopLevelSection` opens with and for
 * the same reason: `permissions: read-all` has no sub-keys to withdraw.
 */
function revokedSubKeys(
  section: string,
  before: Section,
  generated: Section,
  computed: ComputedSubKeys,
): RevokedSubKey[] {
  const owned = computed.get(section);
  if (owned === undefined) return [];
  if (!/^[A-Za-z_][A-Za-z0-9_.\-]*:\s*(#.*)?$/.test(before.lines[0])) return [];
  const emitted = new Set(parseSubKeys(generated.lines).blocks.map(s => s.key));
  return parseSubKeys(before.lines)
    .blocks.filter(s => owned.has(s.key) && !emitted.has(s.key))
    .map(s => ({ section, key: s.key, lines: s.lines, reason: "computed" as const }));
}

/**
 * The sub-key PATHS the generators author outright, dotted (#1148).
 *
 * ## The gap this closes
 *
 * `mergeTopLevelSection` is additive: a sub-key both sides declare keeps the
 * consumer's value. That is right for a local knob and it leaves the harness
 * with no channel for a REMOVAL. #1136 took the `branches:` filter off
 * `on.pull_request` — a filter that silently suppressed CI on every
 * stacked pull request — and no consumer who already had the file could ever
 * receive it, because `pull_request` is a sub-key both sides declare.
 *
 * ## Why this and not the `generated-sha` marker
 *
 * #1148 proposed regenerating a top-level `on:` block whose marker reads
 * VERIFIED, on the reading that a verified marker proves the bytes are the
 * harness's own output. It does not, and `restorableIntro` above already says
 * so: the marker proves the harness WROTE the bytes, not that it AUTHORED
 * them. The merge carries a consumer's value forward and re-stamps, so one
 * re-scaffold launders a hand-edited `on:` into VERIFIED bytes — measured in
 * `test/scaffold-on-trigger-authored.test.ts` AC-5. A fix gated on VERIFIED
 * would delete the customisation #1148's own control demands be kept, and
 * that control could not catch it: a freshly hand-edited fixture reads
 * UNPROVEN, so it never reaches the branch that does the damage.
 *
 * So the discriminator is an explicit claim about the GENERATOR, which the
 * harness can make, rather than an inference from a digest, which it cannot.
 * `HARNESS_COMPUTED_SUBKEYS` is the same move one level up (#923).
 *
 * ## Why a module constant and not a per-file map
 *
 * #923 is keyed by FILE because an unscoped revoker would make
 * `permissions.id-token` withdrawable in a workflow whose generator never
 * emits it under any config — a consumer's own grant removed by a feature
 * that was not reasoning about their file. That risk is handled structurally
 * here instead: `applyAuthoredPaths` touches a leaf only where the
 * generated file still emits the PARENT sub-key, so a generator silent about
 * `pull_request` makes no claim on the consumer's copy of it. The emission
 * gate is the scope, and it is tighter than a filename would be because it
 * tracks what the generator actually did rather than which file it wrote.
 *
 * Narrow on purpose. `on.push.branches` is deliberately absent: a `push`
 * filter asks which branches earn a run on their own, which is a different
 * question, and #1136 left it alone for that reason.
 *
 * ## Both directions (#2292)
 *
 * #1148 built the channel for a REMOVAL and nothing for a CHANGE. #1207 added
 * `types:` to `on.pull_request` in the generated ai-review.yml so the
 * `ai-review-override` label re-runs the check; a consumer scaffolded before
 * it kept a bare `pull_request:` through every re-scaffold, reported
 * `unchanged`, and the waiver could never fire there. So each path now names
 * its claim (`AuthoredClaim`): an asserted leaf the generator emits is
 * written at the generator's value, replacing the consumer's, and the
 * replacement is recorded so the write can name it.
 *
 * ## The issue trigger too (#2532)
 *
 * The same defect one trigger over. criterion-label.yml gained `closed` under
 * `on.issues.types` so a closed issue's owed criterion gets a successor, and
 * a re-scaffold kept every existing copy's `[opened, edited, reopened]`: the
 * step was written and its event never fired. Every generated workflow that
 * listens to `issues` names its activity types because a job runs on exactly
 * those, so the list is the harness's in the same way `pull_request.types`
 * is, and the same emission gate keeps a generator that says nothing about
 * `issues` from touching a consumer's own.
 */
export const HARNESS_AUTHORED_PATHS: ReadonlyMap<string, AuthoredClaim> = new Map([
  ["on.pull_request.branches", "withdrawn-when-absent"],
  ["on.pull_request.types", "asserted-when-emitted"],
  ["on.issues.types", "asserted-when-emitted"],
  // #2842: the merging workflow's name, from `board.mergeWorkflow`. A
  // consumer's copy keeping an old name keeps a trigger that never fires.
  ["on.workflow_run.workflows", "asserted-when-emitted"],
  // #4102: which paths start a push run is the harness's for the workflows
  // that emit one (adr-accepted, specs-placed; rungate-upgrade emits
  // `pull_request.paths`, not this): adr-accepted gained
  // `docs/plans/**`, and a consumer's copy kept the old list, so its plan rows were never filed. A generator that emits no push
  // `paths` (ci.yml, gates.yml) makes no claim on a consumer's own.
  ["on.push.paths", "asserted-when-emitted"],
]);

/**
 * What the harness claims about one authored path. One claim per path, and
 * the two do not combine (#2292).
 *
 * - `withdrawn-when-absent` (#1148): the claim is that the leaf must NOT be
 *   there. Where the generator emits the parent without it, the consumer's
 *   copy goes. Where the generator emits it, the consumer's value stands —
 *   a branch list is the local knob #839 keeps, and asserting it would be
 *   that issue's data loss one level down.
 * - `asserted-when-emitted` (#2292): the claim is the VALUE. Where the
 *   generator emits the leaf, the consumer's copy is written at the
 *   generator's value. Where it does not, the consumer's stands: ci.yml and
 *   gates.yml emit a bare `pull_request:`, and a consumer who added activity
 *   types to their own CI there has made no mistake the harness may undo.
 */
export type AuthoredClaim = "withdrawn-when-absent" | "asserted-when-emitted";

/**
 * A sub-block split into the comments introducing it and the key line onward.
 *
 * `parseSubKeys` emits a block as `[...pending comments, keyLine, ...body]` —
 * the comments it was holding back come FIRST and the key line is not
 * `lines[0]`. Re-applying the parser to such a block without this split reads
 * the first comment as the key line, slices it off, and then finds the key
 * itself at the body's base indent: the leaves come back as the block's own
 * name and the real leaves are invisible.
 *
 * That is not hypothetical. The first draft of `withdrawAuthoredPaths` did
 * exactly this, passed eleven cases, and withdrew NOTHING from the three real
 * generated workflows — every one of which introduces `pull_request:` with a
 * comment block. The unit fixtures had no comment above the trigger, so they
 * measured a shape the generator never emits.
 */
function splitBlockIntro(lines: string[]): [string[], string[]] {
  const at = lines.findIndex(l => l.trim() !== "" && !l.trimStart().startsWith("#"));
  return at <= 0 ? [[], lines] : [lines.slice(0, at), lines.slice(at)];
}

/**
 * The consumer's section with every authored path brought to what the
 * generator says: an asserted leaf it emits written at its value (#2292),
 * and a withdrawn leaf it has stopped emitting taken out (#1148). Returns the
 * record of both.
 *
 * Reads both sides through the same `parseSubKeys` the rest of the merge uses
 * — applied twice, because the binding takes a key line followed by its body
 * and a sub-block is that shape once `splitBlockIntro` has taken the
 * introducing comments off it. One parser, so the thing removed and the thing
 * reported removed cannot be two different readings (#834).
 *
 * A leaf whose VALUE already matches is left as the consumer has it, comments
 * included: the claim is on the value, and rewriting a comment block nobody
 * needs changed is a diff with nothing in it.
 */
function applyAuthoredPaths(
  section: string,
  before: Section,
  generated: Section,
): { section: Section; withdrawn: RevokedSubKey[] } {
  // The same scalar guard `mergeTopLevelSection` opens with: `on: [push]` has
  // no sub-keys to reach and no way to express the change if it did.
  if (!SECTION_KEY_LINE.test(before.lines[0])) {
    return { section: before, withdrawn: [] };
  }
  const parsed = parseSubKeys(before.lines);
  const generatedByKey = new Map(parseSubKeys(generated.lines).blocks.map(s => [s.key, s] as const));
  const withdrawn: RevokedSubKey[] = [];

  const blocks = parsed.blocks.map(block => {
    const gen = generatedByKey.get(block.key);
    // THE EMISSION GATE. A generator that does not emit this trigger is making
    // no statement about the consumer's copy of it.
    if (gen === undefined) return block;
    const [intro, fromKey] = splitBlockIntro(block.lines);
    const genFromKey = splitBlockIntro(gen.lines)[1];
    // The same guard one level down: `pull_request: {}` carries its value on
    // the key line, and a leaf put under it would not parse.
    if (!SUB_KEY_LINE.test(fromKey[0] ?? "") || !SUB_KEY_LINE.test(genFromKey[0] ?? "")) return block;
    const consumerLeaves = parseSubKeys(fromKey);
    const genLeaves = parseSubKeys(genFromKey).blocks;
    const emitted = new Set(genLeaves.map(s => s.key));
    const path = (leaf: string) => `${section}.${block.key}.${leaf}`;

    const gone = consumerLeaves.blocks.filter(
      leaf => HARNESS_AUTHORED_PATHS.get(path(leaf.key)) === "withdrawn-when-absent" && !emitted.has(leaf.key),
    );
    // The generator's leaf, at the consumer's indent for this trigger.
    const shift = indentOf(fromKey[0]) - indentOf(genFromKey[0]);
    const asserted = new Map<string, string[]>();
    for (const g of genLeaves) {
      if (HARNESS_AUTHORED_PATHS.get(path(g.key)) !== "asserted-when-emitted") continue;
      const value = reindent(splitTrailingBlanks(g.lines)[0], shift);
      const mine = consumerLeaves.blocks.find(l => l.key === g.key);
      if (mine !== undefined && sameValue(mine.lines, value)) continue;
      asserted.set(g.key, value);
    }
    if (gone.length === 0 && asserted.size === 0) return block;

    for (const leaf of gone) {
      withdrawn.push({ section: `${section}.${block.key}`, key: leaf.key, lines: leaf.lines, reason: "authored" });
    }
    for (const key of asserted.keys()) {
      const mine = consumerLeaves.blocks.find(l => l.key === key);
      withdrawn.push({ section: `${section}.${block.key}`, key, lines: mine?.lines ?? [], reason: "asserted" });
    }

    const dropped = new Set(gone.map(l => l.key));
    const body = [
      ...consumerLeaves.head,
      ...consumerLeaves.blocks
        .filter(l => !dropped.has(l.key))
        .flatMap(l => {
          const value = asserted.get(l.key);
          return value === undefined ? l.lines : [...value, ...splitTrailingBlanks(l.lines)[1]];
        }),
    ];
    const have = new Set(consumerLeaves.blocks.map(l => l.key));
    const added = [...asserted].filter(([key]) => !have.has(key)).flatMap(([, value]) => value);
    const [kept, trailing] = splitTrailingBlanks(body);
    return { ...block, lines: [...intro, ...kept, ...added, ...trailing] };
  });

  if (withdrawn.length === 0) return { section: before, withdrawn: [] };
  return {
    section: { ...before, lines: [...parsed.head, ...blocks.flatMap(b => b.lines)] },
    withdrawn,
  };
}

/** A top-level key line with nothing after the colon but a comment. */
const SECTION_KEY_LINE = /^[A-Za-z_][A-Za-z0-9_.\-]*:\s*(#.*)?$/;
/** The same, at any indent: a sub-key that opens a mapping rather than holding a value. */
const SUB_KEY_LINE = /^\s*[A-Za-z0-9_.\-]+:\s*(#.*)?$/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Lines moved right (or left) by `shift` columns; blank lines stay blank. */
function reindent(lines: string[], shift: number): string[] {
  if (shift === 0) return lines;
  return lines.map(l =>
    l.trim() === "" ? l : shift > 0 ? " ".repeat(shift) + l : l.slice(Math.min(-shift, indentOf(l))),
  );
}

/** Two leaves hold the same value when their non-comment lines agree. */
function sameValue(a: string[], b: string[]): boolean {
  const value = (lines: string[]) =>
    lines.filter(l => l.trim() !== "" && !l.trimStart().startsWith("#")).map(l => l.trimEnd()).join("\n");
  return value(a) === value(b);
}

/**
 * The consumer's section with the revoked sub-keys taken out (#923).
 *
 * Reassembled from `parseSubKeys` rather than filtered by line value: a
 * revoked block carries the blank line and the comment block that introduce
 * it, and dropping those by value would take every other blank in the section
 * with them. `parseSubKeys` places every body line in exactly one block in
 * file order, so head followed by the surviving blocks IS the section minus
 * what was withdrawn — and with nothing to withdraw it is the section
 * unchanged, which is why the caller still runs the untouched merge after it.
 */
function withoutRevoked(before: Section, revoked: readonly RevokedSubKey[]): Section {
  if (revoked.length === 0) return before;
  const gone = new Set(revoked.map(r => r.key));
  const parsed = parseSubKeys(before.lines);
  return {
    ...before,
    lines: [...parsed.head, ...parsed.blocks.filter(s => !gone.has(s.key)).flatMap(s => s.lines)],
  };
}

/** The group line criterion-label.yml carried before #4941. */
const LEGACY_CRITERION_LABEL_GROUP = "group: criterion-label-${{ github.event.issue.number || 'all' }}";

/** The closing-references group the harness wrote under #4849, before #4997 keyed an edit on its head. */
const LEGACY_CLOSING_REFERENCES_GROUP =
  "group: closing-references-${{ github.event_name == 'pull_request' && github.ref || github.sha }}";

/** The group lines of the top-level `concurrency:` blocks the harness itself wrote before and no longer does. */
const LEGACY_CONCURRENCY_BLOCKS: { group: string; cancel: string }[] = [
  { group: LEGACY_CRITERION_LABEL_GROUP, cancel: "cancel-in-progress: false" }, // #4941
  { group: LEGACY_CLOSING_REFERENCES_GROUP, cancel: "cancel-in-progress: true" }, // #4997
];

/** The comment lines the harness itself wrote above those blocks; any other line in that comment run is the consumer's (#4997). */
const LEGACY_HARNESS_COMMENT_LINES = new Set([
  "# One run per issue at a time; the daily sweep has its own group.",
  "# One run per issue at a time; the daily sweep has its own group. #4941: an edit",
  "# the job's `if:` skips gets a group of its own (its run id), so it cannot cancel",
  "# the pending run of an earlier edit that has work to do.",
  "# A newer push to a pull request cancels the older run: it is about code nobody",
  "# will merge. Every other run (push, merge queue, dispatch) keys on its own",
  "# commit, so nothing else can cancel it (#4849; ci.yml's group, #937 and #952).",
]);

/** A top-level `concurrency:` block that is exactly one the harness wrote (#4941, #4997). */
function legacyConcurrencyGroup(lines: string[]): string | undefined {
  const body = lines.filter(l => l.trim() !== "" && !l.trimStart().startsWith("#")).map(l => l.trim());
  if (body.length !== 3 || body[0] !== "concurrency:") return undefined;
  return LEGACY_CONCURRENCY_BLOCKS.find(b => b.group === body[1] && b.cancel === body[2])?.group;
}

function mergeTopLevelSection(before: Section, generated: Section): string[] {
  // A scalar on the consumer's side (`permissions: read-all`, `on: [push]`)
  // has nowhere to put a sub-key, and appending one produces YAML that does
  // not parse. The consumer's spelling stands.
  //
  // Read off the KEY LINE and not off "the consumer declared no sub-keys":
  // a bare `permissions:` with nothing under it is an empty mapping, not a
  // scalar, and it is exactly the shape an older generator leaves behind when
  // the only sub-key it knew has since been renamed. Treating the two the
  // same is how `permissions.contents` failed to converge — caught by #840's
  // skew loop, which rewinds every sub-key rather than the one that was on
  // somebody's mind.
  if (!/^[A-Za-z_][A-Za-z0-9_.\-]*:\s*(#.*)?$/.test(before.lines[0])) return before.lines;

  const b = parseSubKeys(before.lines);
  const have = new Set(b.blocks.map(s => s.key));
  const extra = parseSubKeys(generated.lines).blocks.filter(s => !have.has(s.key));
  if (extra.length === 0) return before.lines;

  const [kept, trailing] = splitTrailingBlanks(before.lines);
  return [...kept, ...extra.flatMap(s => splitTrailingBlanks(s.lines)[0]), ...trailing];
}

/**
 * The sub-keys one generated workflow COMPUTES, by the top-level key they sit
 * under (#923).
 *
 * Declared by the caller, never here. `HARNESS_COMPUTED_SUBKEYS` in
 * `lib/scaffold/steps.ts` names it per FILE, because the scope is the whole
 * risk: this merge runs over every managed workflow, and a map keyed by
 * section alone makes `permissions.id-token` revocable in files whose
 * generator never emits it under any config. A consumer with a deploy job of
 * their own and `id-token: write` in that workflow's `permissions:` would
 * have it withdrawn by a feature that was not reasoning about their file.
 *
 * Which is #923's own defect wearing the other hat: the issue is about a
 * grant outliving its reason, and an unscoped revoker is a WITHDRAWAL
 * outliving its reason. The symmetry is the argument for scoping it tightly.
 *
 * Empty is the default at every seam, so a caller that declares nothing
 * revokes nothing.
 */
export type ComputedSubKeys = ReadonlyMap<string, ReadonlySet<string>>;

const NO_COMPUTED_SUBKEYS: ComputedSubKeys = new Map();

/** A sub-key the merge withdrew because the generator stopped emitting it (#923). */
export interface RevokedSubKey {
  /**
   * The key it sat under: a top-level key for a `computed` withdrawal, and a
   * dotted path (`on.pull_request`) for an `authored` one, which reaches a
   * level deeper.
   */
  section: string;
  /** The sub-key itself. */
  key: string;
  /** Its lines as they stood in the consumer's file, comment block included. */
  lines: string[];
  /**
   * Which ownership claim took it away (#1148).
   *
   * Carried rather than inferred at the reporting layer, because the two
   * withdrawals have different causes and therefore different advice.
   * `computed` means the project's `ci` config stopped producing a derived
   * grant; `authored` means the GENERATOR stopped emitting a path the harness
   * names as its own. Reporting the second with the first's sentence sends a
   * consumer to a config key that has nothing to do with what was removed —
   * correct-but-misdescribed, which is the expensive kind of accurate.
   *
   * `asserted` is the third (#2292): nothing was withdrawn — the generator's
   * value for an authored path REPLACED the consumer's, or was added where
   * the consumer had none. `lines` holds what it replaced, possibly nothing.
   */
  reason: "computed" | "authored" | "asserted";
}

/**
 * Opening of the line the merge writes where a consumer has declined a
 * generated key (#839).
 *
 * Stable prefix, because it is matched to strip the previous run's copy before
 * the current one is written — the comment has to disappear when the config
 * entry does, or a consumer who opts back in keeps reading that they have not.
 * `resolveManagedWrite` knows this prefix for the same reason it knows the
 * managed banner: a refusal is only useful when it is about somebody else's
 * work, and this line is the harness's.
 */
export const WORKFLOW_OVERRIDE_COMMENT =
  "# rungate: ci.workflowOverrides in .claude/rungate/config.json declares this key the consumer's";

/** The harness's note on a declined key, naming the key and the config path. */
function overrideNotice(key: string, indent: string): string {
  return `${indent}${WORKFLOW_OVERRIDE_COMMENT} — the generated \`${key}:\` is not merged into it.`;
}

/**
 * Top-level workflow keys this consumer has taken back from the generator
 * (#839).
 *
 * The escape hatch that makes the key-wise merge safe to turn on. Structural
 * keys are the harness's by default; a consumer who needs a different CI —
 * self-hosted runners declared in `on:`, a permission model the generator
 * cannot know about — names the key here and the merge leaves it alone and
 * says so in the file.
 *
 * `jobs` is refused rather than honoured. Job ownership already has a
 * mechanism (`HARNESS_OWNED_JOBS` and the job merge), and a second one that
 * silently freezes `test` and `gates` would leave a consumer with a required
 * check nothing regenerates. Read through the same `harness?.ci` binding as
 * `shardCount` and `globalToolInstallStep`; a malformed value yields no
 * overrides, which is the direction that keeps the harness in charge rather
 * than the one that quietly hands everything over.
 *
 * Declared here rather than in `steps.ts`, which re-exports it unchanged, so
 * that `lib/conformity.ts` can ask the same question (#915) without importing
 * the generator.
 */
export function workflowOverrides(ci: unknown): string[] {
  const raw = (ci as { workflowOverrides?: unknown } | null | undefined)?.workflowOverrides;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (k): k is string => typeof k === "string" && k !== "jobs" && OVERRIDE_KEY.test(k),
  );
}

const OVERRIDE_KEY = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;

/** The value of a `group:` line (or an inline `concurrency: name`), unquoted. */
function groupValue(raw: string): string {
  let v = raw.trim();
  const hash = v.search(/[ \t]#/);
  if (hash >= 0) v = v.slice(0, hash).trimEnd();
  const q = v[0];
  if (v.length >= 2 && (q === '"' || q === "'") && v[v.length - 1] === q) v = v.slice(1, -1);
  return v;
}

/**
 * Group names a kept workflow-level `concurrency:` shares with a job-level
 * group in the same file (#5013).
 *
 * GitHub's deadlock check fails a run at once, with no runner, when the
 * workflow and one of its jobs name the same group. #4883 moved `board-ready`'s
 * group from the workflow onto a job; a consumer whose
 * `ci.workflowOverrides` keeps `concurrency` keeps its own `group: board-ready`
 * beside it. Read from the MERGED text, so what is judged is what would land.
 * A job group that is an expression collides when it spells the kept name as a
 * quoted literal (`... || 'board-ready'`). Not gated on
 * `ci.workflowOverrides`: the merge also keeps a top-level block that is not
 * the exact one the harness wrote (a consumer's own group, or one that
 * cancels), with no override named, and that file deadlocks the same way.
 *
 * Reads the block form (`group:` at two spaces under the top-level key, six
 * under a job) and the inline `concurrency: name` form. A flow mapping
 * (`{ group: x }`) or a differently indented block is not read: it is missed,
 * never wrongly refused.
 */
export function keptGroupCollisions(merged: string): string[] {
  const lines = merged.split("\n");
  const top = lines.findIndex(l => /^concurrency:/.test(l));
  if (top < 0) return [];
  let kept = groupValue(lines[top].replace(/^concurrency:/, ""));
  if (kept === "" || kept.startsWith("#")) {
    kept = "";
    for (let i = top + 1; i < lines.length && (lines[i].trim() === "" || /^\s/.test(lines[i])); i++) {
      const m = /^ {2}group:\s*(.*)$/.exec(lines[i]);
      if (m) { kept = groupValue(m[1]); break; }
    }
  }
  if (kept === "") return [];
  const jobGroups: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {4}concurrency:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (groupValue(m[1]) !== "" && !m[1].trim().startsWith("#")) jobGroups.push(groupValue(m[1]));
    for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || /^ {5,}/.test(lines[j])); j++) {
      const g = /^ {6}group:\s*(.*)$/.exec(lines[j]);
      if (g) { jobGroups.push(groupValue(g[1])); break; }
    }
  }
  const collides = jobGroups.some(g => g === kept || g.includes(`'${kept}'`) || g.includes(`"${kept}"`));
  return collides ? [kept] : [];
}

/*
 * There was an `overrideNoticeKeys` parser here (#915), reading the notices
 * back out of a workflow so `workflow-drift.ts` could treat them as a second
 * source of ownership beside `ci.workflowOverrides`. #958 deleted its only
 * caller: a notice is a comment anybody can type, so reading it back let a
 * hand-edited workflow exempt itself from the drift check. The notice is
 * written FOR A HUMAN READING THE FILE — it says why a key they edited was
 * left alone — and it is not evidence of anything on the way back in.
 *
 * `stripOverrideNotices` below still matches on the prefix, because removing
 * last run's notices before re-merging is a different job from believing
 * them.
 */

/**
 * Drop every previous run's override notice, wherever in the file it sits.
 *
 * Over the whole document rather than per section, and before anything is
 * parsed. A notice written at column zero for a key the consumer did not have
 * lands in whatever section follows it on the next read — including `jobs:`,
 * where it would ride along with a preserved consumer job while a fresh copy
 * was appended, one more line every run.
 */
function stripOverrideNotices(text: string): string {
  return text
    .split("\n")
    .filter(l => !l.trim().startsWith(WORKFLOW_OVERRIDE_COMMENT))
    .join("\n");
}

/**
 * What the CALLER was able to prove about the file on disk (#957).
 *
 * `VERIFIED` means the bytes handed in as `before` still hash to the digest a
 * previous harness run stamped on them, so the harness wrote every one of
 * them. `UNPROVEN` is every other reading — no marker, a marker that no longer
 * matches, or a caller that did not look — and they are deliberately one
 * value: a reading nobody took and a reading that came back negative are both
 * "the harness cannot prove this", which is the only distinction the merge
 * acts on.
 *
 * The merge cannot compute this itself. The marker is stripped one layer up,
 * before anything is parsed, because `resolveManagedWrite` treats every line
 * outside a job as the consumer's and the marker line would otherwise refuse
 * its own update (#722/#767). So the proof has to arrive as an argument, which
 * is why #957 was filed rather than bundled into #941.
 */
export type MergeProvenance = "VERIFIED" | "UNPROVEN";

/**
 * The generated comment block to write above a key the consumer ALREADY has,
 * or nothing (#957).
 *
 * #941 made a section the merge ADDS arrive with its introducing comment, and
 * deliberately left a section the consumer already has alone — comments
 * included. That is right, and it leaves a residue: a consumer who took the
 * bare key through the defect holds it for ever, because the key is present
 * from then on and nothing ever puts the reasoning back. **This repository was
 * one of them.**
 *
 * Two conditions, and the second is what makes the first safe to act on.
 *
 * - **The harness can prove it wrote these bytes.** Presence is the wrong
 *   discriminator: "the consumer wrote this section bare" and "the harness
 *   wrote it bare, through the bug" look identical, and repairing on absence
 *   re-imposes a comment on every consumer who deliberately DELETED one, every
 *   run, with no way to opt out short of `ci.workflowOverrides`. A harness that
 *   cannot be disagreed with is the thing the refusal path exists to avoid.
 * - **The consumer has written no commentary of their own.** #917's precedent
 *   one level up: where both sides have said something about the same thing,
 *   the consumer's stands. A comment is the consumer's statement about their
 *   own file and replacing one is the data loss #216 exists to prevent.
 *
 * Idempotent by the same condition that gates it. After one run the key has a
 * block, so `consumerIntro` is non-empty on every run after, and the inverse
 * defect — a copy appended per upgrade, with nothing stripping the last one —
 * cannot arise.
 *
 * **What this does NOT claim**, said here rather than left as an omission. A
 * verified marker proves the harness WROTE the bytes, not that it AUTHORED
 * them: the merge carries a consumer's sub-key values forward and re-stamps,
 * so a consumer who set `cancel-in-progress: true` by hand and re-scaffolded
 * will receive the generator's explanation of why it is an expression. That is
 * the generator explaining its own default above a value the consumer chose —
 * a comment they can delete, after which this never fires again — and it is a
 * better outcome than the file staying silent. Narrowing it further, to a
 * section byte-identical to the generated one, would make the repair
 * unreachable for every consumer the moment the generator changes a value.
 *
 * One exported binding, so there is one thing to mutate. It takes plain data
 * rather than a `Section`, so a case can drive it without constructing the
 * parser's internals.
 */
export function restorableIntro(args: {
  provenance: MergeProvenance;
  consumerIntro: readonly string[];
  generatedIntro: readonly string[];
}): string[] {
  if (args.provenance !== "VERIFIED") return [];
  if (args.consumerIntro.length > 0) return [];
  return [...args.generatedIntro];
}

/** Split trailing blank lines off a block. */
function splitTrailingBlanks(lines: string[]): [string[], string[]] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  return [lines.slice(0, end), lines.slice(end)];
}

function jobsSectionOf(sections: Section[]): Section | undefined {
  return sections.find(s => s.key === "jobs");
}

/**
 * Opening of the banner every harness-generated workflow carries.
 *
 * Deliberately the stable prefix and not the whole sentence: the rest of it
 * names the config path, and that is exactly the part that changed and caused
 * the harness to refuse to update its own file.
 */
export const MANAGED_BANNER_PREFIX = "# Managed by rungate";

/**
 * The part of the leading preamble `mergeManagedWorkflow` replaces (#834).
 *
 * The merge states its own ownership rule at the preamble: *"the consumer's
 * leading preamble is replaced by the generated one, which carries the
 * managed banner — it is the one part of the file the harness does author."*
 * The write's loss set did not agree. It whitelisted only the banner LINE, so
 * the prose underneath it read as the consumer's, and a consumer that added
 * `ci.vertex` had its whole re-scaffold REFUSED over three lines of the
 * harness's own "no credential is configured" paragraph — the paragraph the
 * new header, the one saying a federation now exists, is there to replace.
 *
 * Two deciders about the same bytes, disagreeing, and the merge is the one
 * that was right: it computed the correct file and the write declined to put
 * it on disk. That is what kept `id-token: write` off every already
 * scaffolded consumer, and it is why #839's sub-key merge — which adds a
 * generated sub-key the consumer lacks, `id-token` included — could not reach
 * `ai-review.yml` either. One refusal, two features.
 *
 * It starts AT the banner, not at line one. A comment a consumer wrote above
 * the banner is still theirs, is still dropped by the merge, and must still
 * make the write refuse — widening this to the whole preamble would turn that
 * refusal into a silent deletion.
 */
export function managedPreamble(text: string): string[] {
  const head = splitTopLevel(text).find(s => s.key === "");
  if (!head) return [];
  const start = head.lines.findIndex(l => l.startsWith(MANAGED_BANNER_PREFIX));
  return start < 0 ? [] : head.lines.slice(start);
}

/** One owner's unit of a workflow file: see `managedBlocks`. `start` is its first line, 1-based. */
export interface ManagedBlock {
  id: string;
  start: number;
  lines: string[];
}

/**
 * A workflow file as the blocks the merge above already treats as one owner's
 * (#5253): one job under `jobs:` (the `jobs:` header and its comments are a block
 * of their own, `jobs`), or any other top-level section whole, the leading
 * preamble included (`preamble`). `id` names a block the same way in two files,
 * which is how a consumer's block is paired with the generated one. `null` when
 * the blocks do not tile the text's lines exactly: a reading that cannot be
 * trusted is not a set of blocks.
 */
export function managedBlocks(text: string): ManagedBlock[] | null {
  let at = 1;
  const out: ManagedBlock[] = [];
  for (const s of splitTopLevel(text)) {
    const parts: { id: string; lines: string[] }[] = [];
    if (s.key === "jobs") {
      const { head, jobs } = parseJobsSection(s.lines);
      parts.push({ id: "jobs", lines: [...s.intro, ...head] });
      for (const j of jobs) parts.push({ id: `jobs.${j.name}`, lines: j.lines });
    } else {
      parts.push({ id: s.key === "" ? "preamble" : s.key, lines: [...s.intro, ...s.lines] });
    }
    for (const p of parts) {
      out.push({ id: p.id, start: at, lines: p.lines });
      at += p.lines.length;
    }
  }
  return at - 1 === text.split("\n").length ? out : null;
}

/** The block of `text` that line `line` (1-based) belongs to, or `null` (#5253). */
export function managedBlockAt(text: string, line: number): ManagedBlock | null {
  if (!Number.isInteger(line) || line < 1) return null;
  const blocks = managedBlocks(text);
  return blocks?.find(b => line >= b.start && line < b.start + b.lines.length) ?? null;
}

/** Every top-level key a workflow declares, in file order (#482). */
export function topLevelKeyOrder(text: string): string[] {
  return splitTopLevel(text).map(s => s.key).filter(k => k !== "");
}

/**
 * Top-level keys declared more than once, in first-seen order (#482).
 *
 * YAML forbids duplicate mapping keys and GitHub Actions rejects the file, so
 * this is not a style question — it is a workflow that will not run. It
 * happens when somebody restores a block they believe the merge deleted and
 * the original is still further down, which is the incident this issue is
 * about.
 *
 * The repo has no YAML dependency on purpose — every reader in this file
 * parses the shape by hand — so the property detected is the one that causes
 * the parse error rather than the parser's message.
 */
export function duplicateTopLevelKeys(text: string): string[] {
  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const key of topLevelKeyOrder(text)) {
    if (seen.has(key) && !dupes.includes(key)) dupes.push(key);
    seen.add(key);
  }
  return dupes;
}

export interface MovedKey {
  key: string;
  from: number;
  to: number;
}

/**
 * Top-level keys that changed line position between two versions (#482).
 *
 * **Keys added or removed are excluded, deliberately.** They shift the index
 * of everything after them, so counting those as movement makes the signal
 * fire on the ordinary case — a scaffold adding its own key — and a report
 * that fires every time is a report nobody reads. What is left is the thing
 * worth saying: a key that exists in both and is somewhere else.
 */
export function movedTopLevelKeys(before: string, after: string): MovedKey[] {
  const index = (text: string): Map<string, number> => {
    const out = new Map<string, number>();
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = TOP_LEVEL_KEY.exec(lines[i]);
      if (m && !out.has(m[1])) out.set(m[1], i);
    }
    return out;
  };
  const b = index(before);
  const a = index(after);

  // Movement is a change of RANK among the keys both versions have, not a
  // change of line number. A key inserted above `b` moves `b`'s line and
  // leaves its position in the file's structure exactly where the consumer
  // put it; reporting that would fire on every scaffold that adds a key.
  const common = [...b.keys()].filter(k => a.has(k));
  const rankBefore = new Map(common.slice().sort((x, y) => b.get(x)! - b.get(y)!).map((k, i) => [k, i]));
  const rankAfter = new Map(common.slice().sort((x, y) => a.get(x)! - a.get(y)!).map((k, i) => [k, i]));

  const moved: MovedKey[] = [];
  for (const key of common) {
    if (rankBefore.get(key) === rankAfter.get(key)) continue;
    moved.push({ key, from: b.get(key)!, to: a.get(key)! });
  }
  return moved;
}

/** Every job name in a workflow file, in file order. */
export function jobNames(text: string): string[] {
  const jobs = jobsSectionOf(splitTopLevel(text));
  return jobs ? parseJobsSection(jobs.lines).jobs.map(j => j.name) : [];
}

// ── the merge ──────────────────────────────────────────────────────────────

/**
 * Job names the harness owns whether or not it emitted one this run (#728).
 *
 * `mergeJobsSection` decides ownership by asking whether the GENERATED file
 * contains a job of that name, which is correct for every job the harness
 * always emits and wrong for one it emits conditionally. `test-shard` exists
 * only when `ci.shards > 1`: turn sharding back off and the previous run's
 * matrix is absent from the generated side, so it reads as a consumer job
 * and is carried forward — leaving an orphan that runs the whole suite once
 * per leg, forever, with nothing in the diff explaining where it came from.
 *
 * A name here is removed when it is not regenerated. Add a conditionally
 * emitted job to this set in the same commit that makes it conditional.
 */
const HARNESS_OWNED_JOBS = new Set(["test", "test-shard", "gates", "test-no-network"]);

function mergeJobsSection(before: Section, generated: Section): string[] {
  const g = parseJobsSection(generated.lines);
  const b = parseJobsSection(before.lines);
  const generatedNames = new Set(g.jobs.map(j => j.name));
  const extra = b.jobs.filter(
    j => !generatedNames.has(j.name) && !HARNESS_OWNED_JOBS.has(j.name),
  );
  if (extra.length === 0) return generated.lines;

  const [content, trailing] = splitTrailingBlanks(g.jobs.flatMap(j => j.lines));
  const carried = extra.flatMap(j => splitTrailingBlanks(j.lines)[0]);
  return [...g.head, ...content, ...carried, ...trailing];
}

/**
 * The newly generated file with everything the harness did not author carried
 * across: consumer-only jobs appended to the jobs mapping, consumer-only
 * top-level keys appended to the file.
 *
 * `overrides` names top-level keys the consumer has claimed through
 * `ci.workflowOverrides`. A claimed key is left exactly as the consumer wrote
 * it and carries a comment saying so — deviation is explicit, never implicit,
 * which is the half of #839 that makes the other half safe to ship.
 *
 * `provenance` is what the caller could prove about `before` (#957). It
 * defaults to `UNPROVEN`, which is the fail-closed direction and the
 * pre-#957 behaviour exactly: a caller that has not looked changes nothing.
 */
export function mergeManagedWorkflow(
  before: string,
  generated: string,
  overrides: readonly string[] = [],
  provenance: MergeProvenance = "UNPROVEN",
  computed: ComputedSubKeys = NO_COMPUTED_SUBKEYS,
): string {
  return mergeManagedWorkflowRecording(before, generated, overrides, provenance, computed).content;
}

/**
 * `mergeManagedWorkflow`, plus the derived grants it withdrew (#923).
 *
 * The recording form exists because the write has to agree with the merge
 * about the revocation, and the cheap way to make it agree is the wrong one.
 * Withdrawing `id-token: write` puts that line and the comment introducing it
 * into `resolveManagedWrite`'s loss set — outside any job, outside the
 * leading preamble, nothing covering them — and the whole re-scaffold REFUSES
 * over two lines the harness wrote itself. That is #834's failure reached
 * from the other direction.
 *
 * The fix is not a second computation in the write of which lines ought to be
 * revoked. Two deciders about the same bytes is what #834 actually was, and
 * the merge was the one that was right. So the merge reports the lines it
 * removed and the write whitelists THOSE, which is why this returns blocks
 * rather than a count.
 *
 * `mergeManagedWorkflow` is the thin wrapper and not the other way round:
 * there is one merge, and a caller that does not need the record reads
 * `.content`.
 */
export function mergeManagedWorkflowRecording(
  before: string,
  generated: string,
  overrides: readonly string[] = [],
  provenance: MergeProvenance = "UNPROVEN",
  computed: ComputedSubKeys = NO_COMPUTED_SUBKEYS,
): { content: string; revoked: RevokedSubKey[] } {
  const revoked: RevokedSubKey[] = [];
  const b = splitTopLevel(stripOverrideNotices(before));
  const g = splitTopLevel(generated);
  const generatedKeys = new Set(g.map(s => s.key));
  const beforeJobs = jobsSectionOf(b);
  const declined = new Set(overrides);
  const beforeByKey = new Map(b.filter(s => s.key !== "").map(s => [s.key, s] as const));

  // Walk the CONSUMER's sections, not the generated ones (#482).
  //
  // The previous form emitted the generated order and appended the consumer's
  // extra keys at the end. Nothing was lost — `lostLines` is a line set and
  // correctly stayed quiet — but `concurrency:` arrived 460 lines below the
  // comment introducing it, because a comment above a top-level key lives in
  // the section of the key ABOVE it and so does not travel. A reader of the
  // resulting diff concluded the block had been deleted and restored it by
  // hand; the file then declared the key twice and stopped parsing.
  //
  // So the consumer's order is the order. The harness owns the jobs it
  // generates and its own preamble; it does not own where in the file the
  // consumer's keys sit, and moving them manufactures a deletion signal that
  // is more expensive than a deletion.
  const generatedByKey = new Map(g.filter(s => s.key !== "").map(s => [s.key, s] as const));
  const emitted = new Set<string>();
  const sectionFor = (section: Section): string[] => {
    if (section.key === "jobs" && beforeJobs) {
      const generatedJobs = generatedByKey.get("jobs");
      return generatedJobs ? mergeJobsSection(beforeJobs, generatedJobs) : section.lines;
    }
    // Every non-jobs key the consumer already has is merged SUB-KEY BY
    // SUB-KEY (#839).
    //
    // It used to be returned whole, on the reasoning that the generated `on:`
    // is a default for a file that does not exist yet and not a claim on one
    // that does. True of a one-time default, and wrong for a fleet: it made
    // scaffold ORDER decide ownership, so no CI improvement the harness ever
    // made could reach a repo it had already scaffolded. Measured 2026-10-20 —
    // a consumer scaffolded before the generator learned `merge_group:` could
    // not be given it by any number of re-scaffolds, and enabling a merge
    // queue there would hang every entry on a check that never reports.
    //
    // What replaced it keeps the part that was right. The consumer's value for
    // a sub-key both sides declare still wins, and the consumer's top-level
    // order is untouched; only a sub-key the consumer does not have at all is
    // added.
    const consumer = beforeByKey.get(section.key);
    if (section.key === "" || consumer === undefined) return section.lines;
    const gen = generatedByKey.get(section.key);
    // A derived grant the generator has stopped computing is withdrawn before
    // the sub-key merge runs, never after: the merge's job is to carry what
    // the generator newly emits INTO the consumer's section, and running it
    // over a section that still holds a withdrawn key would have it decide
    // ownership of a line that is on its way out (#923).
    //
    // Inside the `!declined` arm, deliberately. A consumer who has named this
    // top-level key in `ci.workflowOverrides` has taken the whole block back,
    // and revoking a sub-key out of a block the harness has just declared not
    // its own is the deletion-without-a-route that #839's escape hatch exists
    // to make impossible.
    let merged: string[];
    if (gen !== undefined && !declined.has(section.key)) {
      // An authored path the generator has stopped emitting goes FIRST, for
      // the reason #923 gives for ordering its own withdrawal before the
      // merge: the sub-key merge's job is to carry what the generator newly
      // emits into the consumer's section, and running it over a section that
      // still holds a withdrawn leaf would have it decide ownership of a line
      // that is on its way out.
      //
      // Inside the `!declined` arm for the reason #923 is: a consumer who has
      // named this top-level key in `ci.workflowOverrides` has taken the whole
      // block back, and reaching into it is the deletion-without-a-route that
      // #839's hatch exists to make impossible.
      const authored = applyAuthoredPaths(section.key, consumer, gen);
      revoked.push(...authored.withdrawn);
      const withdrawn = revokedSubKeys(section.key, authored.section, gen, computed);
      revoked.push(...withdrawn);
      merged = mergeTopLevelSection(withoutRevoked(authored.section, withdrawn), gen);
    } else {
      merged = consumer.lines;
    }
    // The notice is re-made from the current config every run — never carried
    // — so a consumer who opts back in stops being told they have opted out.
    return declined.has(section.key)
      ? [merged[0], overrideNotice(section.key, "  "), ...merged.slice(1)]
      : merged;
  };

  // A group the generator moved from the workflow into its jobs (#4883). The
  // consumer's workflow-level block is the one the harness wrote before the move,
  // and keeping it beside the job's group would put the group in two places: the
  // workflow-level one still takes a pending place for every run, which is what
  // the move removed. Withdrawn only where the generated file puts `concurrency:`
  // in a job and not at the top, and not when the consumer claimed the key.
  const groupMovedIntoJobs =
    !generatedKeys.has("concurrency") &&
    !declined.has("concurrency") &&
    (generatedByKey.get("jobs")?.lines ?? []).some(l => /^ {4}concurrency:\s*(#.*)?$/.test(l));

  const ordered: string[] = [];
  for (const section of b) {
    // Only the block the harness itself wrote: a consumer's own group name or
    // `cancel-in-progress: true` is theirs and stays (it is not ours to revoke).
    if (
      groupMovedIntoJobs &&
      section.key === "concurrency" &&
      section.lines.some(l => l.trim() === "group: board-ready") &&
      section.lines.some(l => l.trim() === "cancel-in-progress: false") &&
      !section.lines.some(l => l.trim() === "cancel-in-progress: true")
    ) {
      revoked.push({
        section: "concurrency",
        key: "group",
        lines: [...section.intro, ...section.lines],
        reason: "authored",
      });
      continue;
    }
    // #4941: the criterion-label group the harness wrote before a skipped edit got a
    // group of its own. Kept, it lets a skipped run take the one pending slot and cancel
    // an earlier pending run that has work. Replaced by the generated block, and only
    // when it is exactly the block the harness wrote (a consumer's own group, or one that
    // cancels, is theirs) and the generator emits a different group at the top.
    const genConcurrency = generatedByKey.get("concurrency");
    if (
      section.key === "concurrency" &&
      genConcurrency !== undefined &&
      !declined.has("concurrency") &&
      legacyConcurrencyGroup(section.lines) !== undefined &&
      !genConcurrency.lines.some(l => l.trim() === legacyConcurrencyGroup(section.lines))
    ) {
      revoked.push({
        section: "concurrency",
        key: "group",
        lines: [...section.intro, ...section.lines],
        reason: "authored",
      });
      // The comment above the old block says what the old block did; the generated one
      // says what the new one does. Only the harness's own comment is replaced.
      const ownComment = section.intro.some(l => l.includes("#4849") || l.includes("#4941"));
      ordered.push(
        ...(ownComment
          ? [...section.intro.filter(l => l.trim() !== "" && !LEGACY_HARNESS_COMMENT_LINES.has(l.trim())), ...genConcurrency.intro]
          : section.intro),
        ...splitTrailingBlanks(genConcurrency.lines)[0], "");
      emitted.add("concurrency");
      continue;
    }
    if (section.key === "") {
      // The consumer's leading preamble is replaced by the generated one,
      // which carries the managed banner. It is the one part of the file the
      // harness does author.
      const genHead = g.find(s => s.key === "");
      if (genHead) ordered.push(...genHead.lines);
      continue;
    }
    // The consumer's own introducing comment, emitted unchanged (#941). A key
    // the consumer already has keeps whatever they wrote above it, and the
    // generator's block for that key is not merged in beside it — the same
    // rule #839 applies to a sub-key both sides declare, one level up.
    //
    // Unless the consumer wrote nothing above it AND the harness can prove it
    // wrote the section itself, in which case the block it dropped through
    // #941 is put back (#957). `restorableIntro` returns nothing whenever
    // `section.intro` is non-empty, so this expression is `section.intro`
    // in every case but that one — including a declined key, whose generated
    // counterpart is not consulted at all.
    const genForIntro = declined.has(section.key) ? undefined : generatedByKey.get(section.key);
    ordered.push(
      ...section.intro,
      ...restorableIntro({
        provenance,
        consumerIntro: section.intro,
        generatedIntro: genForIntro?.intro ?? [],
      }),
      ...sectionFor(section),
    );
    emitted.add(section.key);
  }
  // Generated keys the consumer does not have, appended in generated order.
  // Preserving the consumer's layout must not mean refusing to take anything
  // new.
  //
  // With the comment block that introduces each of them (#941). It used to
  // arrive without one: a comment above a top-level key was read as the tail
  // of the section ABOVE it, so the key travelled and its reasoning stayed
  // behind in a section the consumer already had. What landed on every
  // already-scaffolded consumer was a bare
  // `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` in a file
  // headed "do not edit", with nothing anywhere saying why it is an expression
  // rather than `true` — and simplifying it to `true` is what made one
  // consumer cancel its own main-branch CI on every merge. Only brand-new
  // consumers, who get the generated file verbatim, ever saw the reason.
  const declinedNotices: string[] = [];
  for (const section of g) {
    if (section.key === "" || emitted.has(section.key)) continue;
    if (declined.has(section.key)) {
      // Declining a key the consumer does not have means not writing it. The
      // notice is still written, at column zero after every generated key
      // has been written (held until then, see declinedNotices): an omission
      // nothing records is indistinguishable from a generator that never
      // emitted the key.
      //
      // One blank line above it, however many the section before it ends
      // with (#5038). The previous run's notice is stripped before parsing and
      // the blank line it sat behind stays with the section above — the last
      // job, which is kept as the consumer wrote it — so pushing a blank line
      // here as well added one more on every run, 37 on one consumer's pin
      // bump, and made a file the fixed point of nothing.
      //
      // Held until every key the generator adds has been written, so the
      // notice is last and a key that lands after it on this run is not
      // re-ordered around it on the next (the file is a fixed point, #5038).
      declinedNotices.push(overrideNotice(section.key, ""));
      continue;
    }
    ordered.push(...section.intro, ...splitTrailingBlanks(section.lines)[0]);
    ordered.push("");
  }
  for (const notice of declinedNotices) {
    while (ordered.length > 0 && ordered[ordered.length - 1].trim() === "") ordered.pop();
    ordered.push("", notice, "");
  }
  // A `before` with no top-level key at all — empty, or something that is not
  // a workflow — has no layout to preserve and nothing to carry, so the
  // generated file is the answer. Returned directly rather than walked by a
  // second merge loop: two code paths producing the same bytes for the same
  // input is one decider too many, and the dead one is the one no mutation
  // can reach.
  // A `before` with nothing to merge takes the generated file whole, so
  // nothing of the consumer's was withdrawn and the record has to say so —
  // reporting a revocation for a file that was replaced outright would have
  // the scaffold claim it removed a grant it never read.
  return b.some(s => s.key !== "")
    ? { content: ordered.join("\n"), revoked }
    : { content: generated, revoked: [] };
}
