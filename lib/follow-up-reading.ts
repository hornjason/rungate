/**
 * Review follow-ups and rounds per merged pull request, over a 7-day window
 * (#4877). Serves no criterion: it is the baseline measurement for lane goal 2
 * ("PRs merge in 1 or 2 review rounds"). It reuses CRC-M11's ledger reading
 * (`lib/crc-reading.ts` `ledgerBodyOf`, `lib/rounds-to-pass.ts`
 * `distinctRoundsTaken`) and changes no criterion text.
 *
 * Two readings, kept apart so one failing never prints the other's number:
 *
 * - **closes by kind**: every issue closed in the window, bucketed by a port of
 *   fleetglass's `open-close.ts` `classify()`, then M1 (review follow-ups as a
 *   share of closes) and M2 (release-process fixes, release cuts left out).
 * - **rounds**: for each pull request merged in the window, its distinct
 *   review rounds, and an UNMEASURED line, never a count of one, for one whose
 *   ledger cannot be read.
 *
 * The classifier below `FLEETGLASS_SHA` is a port, verbatim but for two changes. The first
 * (#4888): the `decisions-split` and `ai-review-finding` rules place an issue
 * only when its text names an origin (`namesOrigin`), so a card that merely talks
 * about the split route is no follow-up. fleetglass #1945 makes the same change
 * to the plugin's copy, so both readings of the goal agree. The second (#4898): the
 * `followups` rule and `readOrigin` also read the body's `Cannot be a comment:` line, as
 * a whole, for four shapes (`PR #N's Follow-ups`, `its` or `the PR's Follow-ups`,
 * `under Follow-ups`, `as a follow-up`), so a runway card that states its origin there
 * is counted. `rulesVersion()` prints the hash fleetglass calls `RULES_V`, so a
 * reading taken after either copy changes shows a different one.
 */

import { readLedger, type GraphqlComment } from "./ai-review-rounds";
import { ledgerBodyOf } from "./crc-reading";
import { distinctRoundsTaken } from "./rounds-to-pass";

/** The fleetglass commit the classifier was copied from. */
export const FLEETGLASS_SHA = "d896989c";
/** `RULES_V` at that commit. This copy differs since #4888: `decisions-split` and `ai-review-finding` read the origin, so `RULES_V` no longer equals it, and since #4898 `followups` and `readOrigin` also read the origin line. */
export const FLEETGLASS_RULES_V = "25c79c11";

/** The goal's two targets. */
export const M1_TARGET_PCT = 5;
export const M2_TARGET = 5;

const DAY_MS = 86_400_000;

// ───────────────────────────── the window ─────────────────────────────

export interface Window {
  readonly since: Date;
  readonly until: Date;
}

const DAY_EDGE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_EDGE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** `YYYY-MM-DD` is that day's 00:00 UTC; an ISO instant must carry its zone. Anything else is null. */
export function parseEdge(s: string): Date | null {
  if (!DAY_EDGE.test(s) && !INSTANT_EDGE.test(s)) return null;
  const d = new Date(DAY_EDGE.test(s) ? `${s}T00:00:00Z` : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The window (since, until]. With neither edge it is the 7 days to `now`; with
 * one, the other is 7 days away from it (`until` defaults to `now`).
 */
export function resolveWindow(
  since: string | null,
  until: string | null,
  now: Date,
): Window | { error: string } {
  let s: Date | null = null;
  let u: Date | null = null;
  if (since !== null) {
    s = parseEdge(since);
    if (s === null) return { error: `--since ${JSON.stringify(since)} is not YYYY-MM-DD or an ISO instant with a zone` };
  }
  if (until !== null) {
    u = parseEdge(until);
    if (u === null) return { error: `--until ${JSON.stringify(until)} is not YYYY-MM-DD or an ISO instant with a zone` };
  }
  const end = u ?? now;
  const start = s ?? new Date(end.getTime() - 7 * DAY_MS);
  if (start.getTime() > end.getTime()) {
    return { error: `--since ${start.toISOString()} is after --until ${end.toISOString()}` };
  }
  return { since: start, until: end };
}

/** (since, until]: a time exactly at `since` is out, one exactly at `until` is in. */
export function inWindow(iso: string | null | undefined, w: Window): boolean {
  if (typeof iso !== "string") return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return t > w.since.getTime() && t <= w.until.getTime();
}

export const instant = (d: Date): string => `${d.toISOString().slice(0, 19)}Z`;

/** where-time §2's nine buckets, in its tables' order. RULES's order is §5's precedence. */
export const BUCKETS = [
  "Owner asked", "Goal criterion", "Worker friction / HAND-FIX", "Fix-forward or refile", "Review split / PR follow-up",
  "Release", "Kit twin / plugin twin", "Retro lever", "Other",
] as const;
export type Bucket = typeof BUCKETS[number];
/** One search item, slimmed to what the rules read. Every query carries is:issue, so no pull request is counted (:1181 (ii)). */
export interface Issue { number: number; title: string; body: string; user: string; labels: string[]; created_at: string; closed_at: string | null }

// Kept (#5153): only the `author` rule reads this, and it runs on every repo the board reads, for each issue the owner files: a filing mark here keeps a fleet-filed card out of "Owner asked"; some marks (`helm`, `coord-…`) are ordinary words that can match any repo's text, and the pattern stays a verbatim port so a reading on either copy agrees.
const FLEET_MARK = /🤖|Automated daily retro|Created by `rungate|Filed by `rungate|^\s*\*{0,2}Claim \d|Cannot be a comment|drafted by|coord-[a-z]+-\d+|\bhelm\b|rungate-bot/im; // regex-backtracking-ok: verbatim port of fleetglass open-close.ts at d896989c; the input is one issue title and body, as fleetglass reads it
/** A twin of the kit/plugin pair, not any duplicate ("twin rows" in a contact store do not count). */
// Kept (#5153): this matches any text that says "kit twin", "plugin twin" or a twin of the builder or agent-workbench, in any repo, not only the fleet's; it stays a verbatim port of the classifier this copies so a reading on either copy agrees; some alternatives are the fleet's own wording and others are ordinary words, and none is claimed to match nothing elsewhere.
const TWIN = /\b(kit|plugin)\b[^.\n]{0,30}\btwins?\b|(~\/\.claude|agent-workbench)`? twin|\btwins?\b[^.\n]{0,60}(\b(kit|plugin|builder)\b|agent-workbench|~\/\.claude)/i;
const CRIT_ID = String.raw`(?:SC-\d+|CRC-[A-Z]\d+|G\d+-\d+|AC-\d+)`;

/**
 * The owner as his rules read him: his names as one alternation and his ask label, each with regex characters escaped. The
 * label has ownerTokens' shape (dispatch.ts): the first name, lowercased, then `-ask`. With no names both are `(?!)`, which
 * matches nothing, so the patterns that read his names place nothing (the asked rule's name-free "his ask" and the author
 * login still do).
 */
export interface Owner { who: string; ask: string }
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function ownerOf(owners: readonly string[]): Owner {
  if (!owners.length) return { who: "(?!)", ask: "(?!)" };
  return { who: `(?:${owners.map(escapeRe).join("|")})`, ask: escapeRe(`${owners[0].toLowerCase()}-ask`) };
}
/** A rule's pattern: fixed, or built from the owner at call time. */
type Pat = RegExp | ((o: Owner) => RegExp);
type Rule = { b: Bucket; id: string; t?: Pat; body?: Pat; lead?: Pat; label?: Pat; fn?: (i: Issue) => boolean };
/** First match wins, so the order is the precedence: §5's, with the inferred friction rule after Goal criterion. */
export const RULES: Rule[] = [
  { b: "Retro lever", id: "label", label: /^(retro-lever|follow-through|retro|lever)$/i },
  { b: "Retro lever", id: "marker", fn: i => /^\W*Automated daily retro/i.test(i.body.slice(0, 120)), t: /^(?:Retro lever|Follow-through overdue)/i },
  { b: "Release", id: "title", t: /^Release\b|^RELEASING|^Bump rungate|\bpins? the rungate\b|release fleetglass plugin|\brungate \d+\.\d+\.\d+(-rc\.\d+)? (to|candidate|final)|\b(cut|publish) (the )?(v?\d+\.\d+|release)/i },
  { b: "Release", id: "release-run", t: /\bv?\d+\.\d+\.\d+\b.*\b(release|publish|promot)|release\.yml|release run|release (canary|target|PR|candidate)|make release/i }, // regex-backtracking-ok: verbatim port of fleetglass open-close.ts at d896989c; the input is one issue title and body, as fleetglass reads it
  { b: "Release", id: "body", body: /serves no criterion[:,]?\s*(it is |this is )?(a |the )?(release|consumer version bump|rungate (pin|bump))/i },
  // The owner's four name rules: the kit's patterns, with his names and label spliced in from the deps (#1624).
  { b: "Owner asked", id: "ask-label", body: o => new RegExp(String.raw`\b${o.ask}\b(?!\s*` + "`?" + String.raw`\s*(exemption|filing|waives))`, "i") },
  { b: "Owner asked", id: "title", t: o => new RegExp(String.raw`\(${o.who}[,'’ ]|${o.who}'s\)|\(${o.who}'s pick\)`, "i") },
  { b: "Owner asked", id: "asked", body: o => new RegExp(String.raw`\b${o.who} (asked|requested|wants|wanted|ordered|picked|chose)\b|\b${o.who}'s (ask|pick|request|order)\b|route ${o.who} picked|carries out ${o.who}'s answer|${o.who} named in his answer|\bhis ask\b`, "i") },
  { b: "Owner asked", id: "lead-quote", lead: o => new RegExp(String.raw`\b${o.who},? 20\d\d-\d\d-\d\d[^"“\n]{0,40}:\s*["“]`) },
  // The GitHub login the owner files as, as refile.ts's REFILE_HUMAN. Fleet config carries no login yet (config.ts owner
  // takes only names), so it stays a literal until one does (G3-3).
  { b: "Owner asked", id: "author", fn: i => i.user === "hornjason" && !FLEET_MARK.test(i.body) },
  { b: "Kit twin / plugin twin", id: "twin", fn: i => TWIN.test(i.title) || TWIN.test(i.body.replace(/(has |needs )?no (kit |plugin )?twin( is)?( owed| needed)?|twin is (not )?owed/gi, "")) },
  { b: "Kit twin / plugin twin", id: "port", t: /\bport(ed|s)?\b.*\bkit\b|\bkit\b.*\bport|ported from kit|\(kit [0-9a-f]{7,}|\bas the kit\b|\bkit('s)? (fix|role|brief)/i },
  { b: "Kit twin / plugin twin", id: "port-body", lead: /\bport(ed|s)? (of )?(the |two |both )?kit|kit (fix|commit)e?s? `?[0-9a-f]{7,}|the kit (fix|change|commit) is `?[0-9a-f]{7}|lags? the kit|kit sha|the kit's [^.]{0,60} (has|carries|got|dropped)|missing from the plugin's copy/i },
  { b: "Fix-forward or refile", id: "main-red", t: /main (does not )?go(es)? red|\bmain red\b|reddened main|turns? (a clean )?main red|fix-forward:/i,
    lead: /\b(a clean )?main (went|goes|turned|turns|is|was) red\b|\bturned (fleetglass |rungate |another repo's )?main('s)?( required)?( `?test`?)?( check)? red|reddened main|main's (push run|required `?test`? check) [^.]{0,60}red|red main\b|main red\b(?!-minutes)|a fix-forward (on|for)|opens a fix-forward/i },
  { b: "Fix-forward or refile", id: "refile", lead: /\bduplicate of #\d+|\brefil(ed|ing) (of )?#\d+|\bre-?files? #\d+|\breplacing #\d+|restores [A-Z]+-[A-Z0-9]+'s open issue|\breopen(s|ed)? #\d+/i },
  { b: "Fix-forward or refile", id: "repair-merged", lead: /this repairs #\d+|never print(s)? on a real run|#\d+'s merged reader|merged (code|fix) (that )?(never|does not) (works?|runs?)|a false refusal PR #\d+ introduced|refuses safe commands that|since PR #?\d+:|regression (from|since) #\d+/i },
  { b: "Review split / PR follow-up", id: "decisions-split", fn: i => { if (!namesOrigin(i)) return false; const l = (i.title + "\n" + i.body.slice(0, 900)).replace(/https?:\/\/\S+/g, "URL").replace(/drafted by the Decisions agent for Ops'? \S+ RUNWAY round \d+/gi, ""); return /\b(split|successor|carries the half)\b[^.\n]{0,120}(Decisions|\bruling\b|rule 5)|(Decisions|\bruling\b|rule 5)[^.\n]{0,120}\b(split|successor)\b/i.test(l); } },
  { b: "Review split / PR follow-up", id: "split-from-pr", fn: i => namesOrigin(i) && /split (out )?(of|from) (#\d+ ?\/ ?)?PR #\d+|split by the Decisions|by Decisions'? ruling|per the Decisions ruling|Why it is split out/i.test(i.body.slice(0, 1400)) },
  { b: "Review split / PR follow-up", id: "title-split", t: /\((split|successor) (from|of) #\d+|split from PR #\d+|\bsuccessor of #\d+/i },
  { b: "Review split / PR follow-up", id: "followups", fn: i => /PR #\d+( \(#\d+\))? (lists?|listed|has listed)\b[^.]{0,40}\bunder (its )?(first )?`?#*\s*Follow-ups|PR #\d+'s (first )?Follow-ups? (name|named|ask|say|says|record|carry)|comes from PR #\d+'s (first )?Follow-up|Where it comes from: PR #\d+|PR #\d+ lists (the same gap|this) under/i.test(i.title + "\n" + i.body.slice(0, 1400)) || lineHits(cannotLine(i.body)).length > 0 },
  { b: "Review split / PR follow-up", id: "ai-review-finding", fn: i => namesOrigin(i) && /ai-review raised|ai-review (round|finding)|a finding (that )?ai-review/i.test(i.title + "\n" + i.body.slice(0, 700)) },
  { b: "Worker friction / HAND-FIX", id: "label", label: /friction|hand-?fix/i },
  { b: "Worker friction / HAND-FIX", id: "marker", body: /\bFRICTION\b|HAND-FIX|hand fix\b|worker friction|Friction line|friction (from|on|log|theme)|\bShepherd friction/ },
  { b: "Worker friction / HAND-FIX", id: "marker-i", body: /serves no criterion:? worker friction|a worker (re-ran|reran|typed|had to)|by hand (every|each) (time|run)|every run there carries/i },
  { b: "Goal criterion", id: "successor", body: /Filed by `rungate criterion-successor`/ },
  { b: "Goal criterion", id: "plan-issues", body: /Created by `rungate plan-issues/ },
  { b: "Goal criterion", id: "criteria-serves", body: new RegExp(String.raw`Criteria this serves\s*[-*]?\s*${CRIT_ID}|\b(?:It |This |card |issue )?serves:? (?:\*\*)?${CRIT_ID}|Serves ${CRIT_ID}`, "i") },
  { b: "Goal criterion", id: "title-id", t: new RegExp(String.raw`\b${CRIT_ID}\b`) },
  { b: "Goal criterion", id: "proof", body: new RegExp(String.raw`criteria [A-Za-z ]{0,20}approved|get their proof|restores ${CRIT_ID}`, "i") },
  // Inferred worker friction: no marker, but the lead names a cost a worker, shepherd or lane paid. After Goal criterion (§5 rule 7).
  // Kept (#5153): most of this lead is plain English that any repo's worker-cost sentence can match; only two possessives in its first group are the fleet's own wording (`laptop's` can still appear in any repo's text), so the one pattern stays whole to remain a verbatim port.
  { b: "Worker friction / HAND-FIX", id: "inferred", lead: /\b(a|every|each|the|its|nuc01's|laptop's) (worker|shepherd|coordinator|lane|session)s?('s?)? [^.]{0,90}\b(waits?|re-?ran|re-?runs?|times? out|timed out|reads? (a )?red|by hand|hand step|costs?|spends?|loses?|is refused|stops|explain(s)? away|cannot|can't)\b|\bfalse (red|refusal|alarm|failure|FAIL|ORPHAN|UNMEASURED)|on a (busy|loaded) (runner|machine)|one more review round|goes red (with no|on a)|refuses? (safe|ordinary) commands|refused [^.]{0,40}though|a red that is not its own|wasted run/i },
];

function hits(r: Rule, i: Issue, o: Owner): boolean {
  const lead = i.title + "\n" + i.body.slice(0, 700), re = (p: Pat) => (typeof p === "function" ? p(o) : p);
  if (r.label) { const label = re(r.label); if (i.labels.some(l => label.test(l))) return true; }
  if (r.t && re(r.t).test(i.title)) return true;
  if (r.body && re(r.body).test(i.body)) return true;
  if (r.lead && re(r.lead).test(lead)) return true;
  if (r.fn && r.fn(i)) return true;
  return false;
}

/** A filing's own `Source: <bucket>` line (bold or a list item allowed), read before any rule (:1177). */
const SOURCE_LINE = /^[ \t>*_-]*Source[*_]*[ \t]*:[*_ \t]*([^\n]+)/im; // regex-backtracking-ok: verbatim port of fleetglass open-close.ts at d896989c; the input is one issue title and body, as fleetglass reads it
/**
 * What a Source line may say for each bucket: its name, or a short alias, as a whole word. Only the end, whitespace,
 * `, ; : ( )` or a period before no word character ends one, so "retro.ts line 40" is a file name, not the retro, and the
 * rules decide (coord-ops-110's follow-up (a) on 8e4370e9, PLAN OK :1194).
 */
const SOURCE_ALIASES: [string, Bucket][] = ([
  ...BUCKETS.map(b => [b.toLowerCase(), b] as [string, Bucket]),
  ["retro", "Retro lever"], ["retro-lever", "Retro lever"], ["lever", "Retro lever"], ["follow-through", "Retro lever"],
  ["owner", "Owner asked"],
  ["kit twin", "Kit twin / plugin twin"], ["plugin twin", "Kit twin / plugin twin"], ["twin", "Kit twin / plugin twin"],
  ["fix-forward", "Fix-forward or refile"], ["refile", "Fix-forward or refile"],
  ["review split", "Review split / PR follow-up"], ["pr follow-up", "Review split / PR follow-up"], ["split", "Review split / PR follow-up"],
  ["worker friction", "Worker friction / HAND-FIX"], ["friction", "Worker friction / HAND-FIX"], ["hand-fix", "Worker friction / HAND-FIX"], ["hand fix", "Worker friction / HAND-FIX"],
  ["goal criterion", "Goal criterion"], ["goal", "Goal criterion"], ["criterion", "Goal criterion"],
] as [string, Bucket][]);

/**
 * The owner's own Source words: each of his names and his ask label, lowercased. They come after the static aliases, so a
 * built-in bucket's word wins over an owner who shares it (the helm's OK, 2026-12-16).
 */
const ownerAliases = (owners: readonly string[]): [string, Bucket][] =>
  owners.length ? [...owners.map(n => [n.toLowerCase(), "Owner asked"] as [string, Bucket]), [`${owners[0].toLowerCase()}-ask`, "Owner asked"]] : [];

/**
 * The owner's names as the caller passed them, or a throw: none passed is refused, never read as no names, so a call that
 * forgets them fails where it is made (coord-ops-125's CHANGES on 3f9f41cb). [] is how a caller says none.
 */
function need(owners: readonly string[]): readonly string[] {
  if (!Array.isArray(owners)) throw new Error("REFUSED (owners): pass the owner's names, or [] for none");
  return owners;
}

/** The bucket a body's first Source line names, or null: no line, or a value no bucket or alias starts (the rules decide). */
export function sourceOf(body: string, owners: readonly string[]): Bucket | null {
  need(owners);
  const m = SOURCE_LINE.exec(body);
  if (!m) return null;
  const v = m[1].toLowerCase().replace(/[*_`"“”']/g, "").replace(/\s+/g, " ").trim();
  for (const [name, b] of [...SOURCE_ALIASES, ...ownerAliases(owners)]) if (v === name || (v.startsWith(name) && /^(?:[\s,;:()]|\.(?!\w))/.test(v.slice(name.length)))) return b;
  return null;
}

/**
 * An issue's bucket and the rule that placed it: its Source line first, then the first rule that hits, else Other. The
 * owner's names are the caller's (OpenCloseDeps.owners), required: [] names none, and his name patterns then place nothing.
 */
export function classify(i: Issue, owners: readonly string[]): { bucket: Bucket; rule: string } {
  const s = sourceOf(i.body, owners);
  if (s) return { bucket: s, rule: "source" };
  const o = ownerOf(owners);
  for (const r of RULES) if (hits(r, i, o)) return { bucket: r.b, rule: `${r.b.split(" ")[0]}:${r.id}` };
  return { bucket: "Other", rule: "other" };
}

/**
 * The rules' own text, hashed (FNV-1a), exactly as fleetglass computes `RULES_V`.
 * A function, not only a constant, so a test can change a rule and read it again.
 */
export function rulesVersion(): string {
  const text = JSON.stringify(RULES.map(r => [r.b, r.id, String(r.t), String(r.body), String(r.lead), String(r.label), String(r.fn)]))
    + [FLEET_MARK, TWIN, SOURCE_LINE, hits, ownerOf, ownerAliases, sourceOf, classify, namesOrigin, readOrigin, CANNOT_LINE, cannotLine, lineHits, SPLIT_SHAPES, FOLLOWUPS_SHAPES, LINE_SHAPES].map(String).join("\n") + JSON.stringify(SOURCE_ALIASES);
  let h = 0x811c9dc5;
  for (let k = 0; k < text.length; k++) h = Math.imul(h ^ text.charCodeAt(k), 0x01000193) >>> 0;
  return h.toString(16);
}

// ───────────────────────────── closes by kind ─────────────────────────────

/** An issue as the REST issues list returns it. */
export interface RestIssue {
  number: number;
  title?: string | null;
  body?: string | null;
  user?: { login?: string | null } | null;
  labels?: (string | { name?: string | null })[] | null;
  created_at?: string | null;
  closed_at?: string | null;
  state_reason?: string | null;
  /** Present on a pull request, which the issues list also returns. */
  pull_request?: unknown;
}

export const slimIssue = (i: RestIssue): Issue => ({
  number: i.number,
  title: i.title ?? "",
  body: i.body ?? "",
  user: i.user?.login ?? "",
  labels: (i.labels ?? []).map(l => (typeof l === "string" ? l : l?.name ?? "")),
  created_at: i.created_at ?? "",
  closed_at: i.closed_at ?? null,
});

export const REVIEW_BUCKET: Bucket = "Review split / PR follow-up";
export const RELEASE_BUCKET: Bucket = "Release";

/** A release cut is the release itself, titled `Release X.Y.Z`; the rest of the Release bucket repairs the process. */
export const isReleaseCut = (title: string): boolean => /^Release v?\d+\.\d+\.\d+/i.test(title);

/**
 * Where a review follow-up came from (#4888): `split` (a successor split out of a pull request), `runway` or `own` (a gap
 * a merged pull request's Follow-ups list carries: `runway` when the filing prep, which leaves a `helm-file after:`
 * comment, drafted the card, `own` when none did), `misread` (placed in the review bucket by the classifier, but its
 * `Cannot be a comment:` line and lead name no split and no Follow-ups list) or `unattributed` (no line and no shape).
 */
export type Origin = "split" | "runway" | "own" | "misread" | "unattributed";
export const ORIGINS: readonly Origin[] = ["split", "runway", "own", "misread", "unattributed"];

/** The prep's mark on a card it files (the `helm-file after:` comment). */
export const HELM_FILE_MARK = /helm-file after:/;

/** A shape names a pull request (`pr`) or only an issue-or-pull-request number (`bare`). */
interface ShapeHit { index: number; pr: number | null; bare: number | null }

/** `(?:PR\s*)?#N`: the group before the number says whether it is written as a pull request. */
const NUM = String.raw`(PR\s*)?#(\d+)`;
const SPLIT_SHAPES: readonly RegExp[] = [
  new RegExp(String.raw`\bsplit\s+(?:this\s+)?(?:out\s+)?(?:of|from)\s+(?:#\d+\s*\/\s*)?${NUM}`, "gi"),
  new RegExp(String.raw`\bsuccessors?\s+(?:of|to)\s+(?:#\d+\s*\/\s*)?${NUM}`, "gi"),
  new RegExp(String.raw`\bWhy it is split out:\s*${NUM}`, "gi"),
  new RegExp(String.raw`\bthe split target for [^.\n]{0,80}?(PR\s*)#(\d+)`, "gi"),
  new RegExp(String.raw`\bthe half of #\d+ that (PR\s*)#(\d+) drops`, "gi"),
];
const FOLLOWUPS_SHAPES: readonly RegExp[] = [
  /\b(PR\s*)#(\d+)(?: \(#\d+\))?'s (?:first )?Follow-ups? (?:name|names|named|ask|asks|say|says|record|records|carry|carries)\b/gi,
  /\b(PR\s*)#(\d+)(?: \(#\d+\))? (?:lists?|listed|has listed)\b[^.\n]{0,60}\bunder (?:its |the )?(?:first )?`?#*\s*Follow-ups/gi,
  /\b(PR\s*)#(\d+),[^.\n]{0,80}\bis merged, and its own Follow-ups\b/gi,
  /\bfollow-up of (PR\s*)#(\d+)/gi,
  /\bmerged as (PR\s*)#(\d+)[^.\n]{0,80}\bunder Not in this issue/gi,
  /\bcomes from (PR\s*)#(\d+)'s (?:first )?Follow-up/gi,
  /\bWhere it comes from: (PR\s*)#(\d+)/gi,
];

/** An issue's `Cannot be a comment:` line (read by `cannotLine`). */
const CANNOT_LINE = /^.*Cannot be a comment:.*$/m;

/** `Follow-ups` as the origin line writes it (backticks and `## ` allowed), unless "list other" or "name other" follows (a denial an earlier consumer card wrote). */
const FU_TAIL = String.raw`\b(?!\s+(?:list|lists|name|names)\s+other\b)`;
const LINE_FU = String.raw`\`?#*\s*Follow-ups${FU_TAIL}`;
/**
 * The shapes of a runway card's `Cannot be a comment:` line (#4898), read on that line only and as a whole, never one
 * sentence at a time. The first names its pull request (`PR #N's … Follow-ups`); the rest take the nearest `PR #N` before them.
 */
const LINE_SHAPES: readonly RegExp[] = [
  new RegExp(String.raw`\b(PR\s*)#(\d+)(?: \(#\d+\))?'s (?:(?:own|first) )?\`?#*\s*Follow-ups?${FU_TAIL}`, "gi"),
  new RegExp(String.raw`\b(?:its|(?:the|that) PR's) (?:own )?${LINE_FU}`, "gi"),
  new RegExp(String.raw`\bunder (?:its |the )?(?:(?:own|first) )?${LINE_FU}`, "gi"),
  /\bas a follow-up\b/gi,
];

/** The origin line's shapes as hits: the pull request each names, or the nearest `PR #N` written before it on the line. */
function lineHits(line: string | null): ShapeHit[] {
  if (line === null) return [];
  const out: ShapeHit[] = [];
  LINE_SHAPES.forEach((re, k) => {
    for (const m of line.matchAll(re)) {
      const index = m.index ?? 0;
      if (k === 0) { out.push({ index, pr: Number(m[2]), bare: null }); continue; }
      const before = [...line.slice(0, index).matchAll(/\bPR\s*#(\d+)/gi)].pop();
      if (before) out.push({ index, pr: Number(before[1]), bare: null });
    }
  });
  return out.sort((a, b) => a.index - b.index);
}

/** The hash of this copy of the classifier; read here, after the shapes it hashes are defined. */
export const RULES_V = rulesVersion();

function hitsOf(shapes: readonly RegExp[], text: string): ShapeHit[] {
  const out: ShapeHit[] = [];
  for (const re of shapes) {
    for (const m of text.matchAll(re)) {
      const n = Number(m[2]);
      out.push({ index: m.index ?? 0, pr: m[1] ? n : null, bare: m[1] ? null : n });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** The pull request written beside a bare `#M`: `#M (PR #N)`, `#M / PR #N` or `PR #N (#M)`; null with none. */
function pairedPr(bare: number, text: string): number | null {
  const m = new RegExp(String.raw`#${bare}\b\s*(?:\(\s*|\/\s*)(?:PR\s*)#(\d+)|\bPR\s*#(\d+)\s*\(\s*#${bare}\b`).exec(text);
  return m ? Number(m[1] ?? m[2]) : null;
}

/** The first pull request a stage's hits name, in reading order; else the PR paired with the first bare number; else null. */
function prOf(hits: readonly ShapeHit[], read: string): number | null {
  const first = hits.find(h => h.pr !== null);
  if (first) return first.pr;
  for (const h of hits) {
    const p = h.bare === null ? null : pairedPr(h.bare, read);
    if (p !== null) return p;
  }
  return null;
}

export interface OriginRead {
  /** `followups` is runway or own: the issue's comments say which. */
  readonly kind: "split" | "followups" | "misread" | "unattributed";
  readonly pr: number | null;
}

/** The line's first 2,000 characters, or null: what `readOrigin` and the `followups` rule read. */
function cannotLine(body: string): string | null {
  return CANNOT_LINE.exec(body)?.[0].slice(0, 2000) ?? null;
}

/**
 * The origin of a review follow-up from its text. The `Cannot be a comment:` line is read first; when it holds no shape,
 * the title and the body's first 1,400 characters. In each read split is checked before the Follow-ups shapes: here
 * the filing prep files split successors too, so its mark alone cannot tell a split from a runway card.
 */
export function readOrigin(i: Pick<Issue, "title" | "body">): OriginRead {
  const line = cannotLine(i.body);
  const lead = `${i.title}\n${i.body.slice(0, 1400)}`;
  const read = `${line ?? ""}\n${lead}`;
  for (const stage of line === null ? [lead] : [line, lead]) {
    const split = hitsOf(SPLIT_SHAPES, stage);
    if (split.length > 0) return { kind: "split", pr: prOf(split, read) };
    const fu = stage === line ? [...hitsOf(FOLLOWUPS_SHAPES, stage), ...lineHits(stage)].sort((a, b) => a.index - b.index) : hitsOf(FOLLOWUPS_SHAPES, stage);
    if (fu.length > 0) return { kind: "followups", pr: prOf(fu, read) };
  }
  return { kind: line === null ? "unattributed" : "misread", pr: null };
}

/**
 * Whether a follow-up's text names where it came from: a split shape or a Follow-ups shape. The `decisions-split` and
 * `ai-review-finding` rules read prose that also turns up in cards which merely talk about the split route, so each
 * places an issue only when this holds (#4888, Ops coord-ops-176 on the helm's word): a misread or unattributed card
 * is then no follow-up and leaves M1. A function declaration, so the rules above can call it before it is reached.
 */
function namesOrigin(i: Pick<Issue, "title" | "body">): boolean {
  const k = readOrigin(i).kind;
  return k === "split" || k === "followups";
}

/**
 * The pull request a follow-up says it comes from, by its origin's own shapes (never a bare `#N`, which names an issue
 * unless the text pairs it with a pull request); null when none is named.
 */
export function sourcePr(i: Pick<Issue, "title" | "body">): number | null {
  return readOrigin(i).pr;
}

/**
 * The paths a body's `## Files this will change` section names, each once.
 * `null` when the body has no such section (distinct from a section naming none).
 */
export function filesOf(body: string): string[] | null {
  const head = /^#{2,3}[ \t]*Files this will change[ \t]*$/im.exec(body);
  if (!head) return null;
  const rest = body.slice(head.index + head[0].length);
  const next = /^#{1,6}[ \t]/m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  const out: string[] = [];
  for (const line of section.split("\n")) {
    const m = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!m) continue;
    const p = /^([A-Za-z0-9_@.\-/]+)/.exec(m[1]!.replace(/`/g, ""));
    if (p && /[/.]/.test(p[1]!) && !out.includes(p[1]!)) out.push(p[1]!);
  }
  return out;
}

export interface CloseRow {
  readonly number: number;
  readonly title: string;
  readonly closedAt: string;
  readonly bucket: Bucket;
  readonly rule: string;
  /** The pull request the follow-up's origin names (`readOrigin`); null for an unnamed one and for any other bucket. */
  readonly sourcePr: number | null;
  /** The follow-up's origin; `pending` is runway-or-own, waiting on the comments; null outside the review bucket. */
  readonly origin: Origin | "pending" | null;
  /** `null`: no `## Files this will change` section. */
  readonly files: string[] | null;
  readonly cut: boolean;
  readonly notPlanned: boolean;
}

export interface Tally {
  readonly key: string;
  readonly n: number;
}

export interface CloseReading {
  readonly rows: CloseRow[];
  readonly closed: number;
  readonly notPlanned: number;
  readonly buckets: Record<Bucket, number>;
  readonly review: {
    readonly n: number;
    readonly byRule: Tally[];
    readonly bySourcePr: { pr: number; issues: number[] }[];
    readonly noSourcePr: number;
    /** Each origin's follow-ups, or why they could not be told apart (a comments page was not read). */
    readonly byOrigin: { readonly [O in Origin]: number[] } | { readonly unmeasured: string };
    readonly byFile: Tally[];
    readonly withoutFiles: number;
  };
  readonly release: {
    readonly n: number;
    readonly cuts: number;
    readonly fixes: number;
    readonly fixesByFile: Tally[];
    readonly fixesWithoutFiles: number;
  };
  readonly m1: { readonly n: number; readonly closed: number };
  readonly m2: number;
}

function tally(keys: readonly string[]): Tally[] {
  const m = new Map<string, number>();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m.entries()].map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n || (a.key < b.key ? -1 : 1));
}

/** No origin count from a partial read: one pending follow-up makes the whole line UNMEASURED, naming why. */
function byOriginOf(review: readonly CloseRow[], marks: HelmMarks | undefined): CloseReading["review"]["byOrigin"] {
  const pending = review.filter(r => r.origin === "pending").map(r => `#${r.number}`);
  if (pending.length > 0) {
    return { unmeasured: marks !== undefined && "unmeasured" in marks ? marks.unmeasured : `the comments of ${pending.join(", ")} were not read` };
  }
  const out = Object.fromEntries(ORIGINS.map(o => [o, [] as number[]])) as { [O in Origin]: number[] };
  for (const r of review) out[r.origin as Origin].push(r.number);
  return out;
}

/**
 * Whether each runway-or-own follow-up has the prep's mark in its first comments (`true`: runway), keyed by issue number,
 * or why the comments were not read. The origin's own text is what says a follow-up needs them.
 */
export type HelmMarks = ReadonlyMap<number, boolean> | { readonly unmeasured: string };

/** The review follow-ups of a read that wait on their comments, to tell runway from own (`readCloses` without marks). */
export const needsComments = (r: CloseReading): number[] => r.rows.filter(x => x.origin === "pending").map(x => x.number);

/**
 * Every close in the window (pull requests left out), classified. A follow-up whose text names a merged pull request's
 * Follow-ups is runway or own by its comments: pass `marks` once they are read, else it is pending and the by-origin
 * reading is UNMEASURED.
 */
export function readCloses(
  items: readonly RestIssue[],
  w: Window,
  owners: readonly string[],
  marks?: HelmMarks,
): CloseReading {
  const rows: CloseRow[] = [];
  for (const raw of items) {
    if (raw.pull_request !== undefined && raw.pull_request !== null) continue;
    if (!inWindow(raw.closed_at, w)) continue;
    const issue = slimIssue(raw);
    const { bucket, rule } = classify(issue, owners);
    const o = bucket === REVIEW_BUCKET ? readOrigin(issue) : null;
    const origin: CloseRow["origin"] =
      o === null ? null : o.kind !== "followups" ? o.kind : marks instanceof Map && marks.has(issue.number) ? (marks.get(issue.number) ? "runway" : "own") : "pending";
    rows.push({
      number: issue.number,
      title: issue.title,
      closedAt: issue.closed_at as string,
      bucket,
      rule,
      sourcePr: o?.pr ?? null,
      origin,
      files: filesOf(issue.body),
      cut: bucket === RELEASE_BUCKET && isReleaseCut(issue.title),
      notPlanned: raw.state_reason === "not_planned",
    });
  }
  rows.sort((a, b) => a.number - b.number);

  const buckets = Object.fromEntries(BUCKETS.map(b => [b, 0])) as Record<Bucket, number>;
  for (const r of rows) buckets[r.bucket]++;

  const review = rows.filter(r => r.bucket === REVIEW_BUCKET);
  const bySource = new Map<number, number[]>();
  for (const r of review) if (r.sourcePr !== null) bySource.set(r.sourcePr, [...(bySource.get(r.sourcePr) ?? []), r.number]);

  const release = rows.filter(r => r.bucket === RELEASE_BUCKET);
  const fixes = release.filter(r => !r.cut);

  return {
    rows,
    closed: rows.length,
    notPlanned: rows.filter(r => r.notPlanned).length,
    buckets,
    review: {
      n: review.length,
      byRule: tally(review.map(r => r.rule)),
      bySourcePr: [...bySource.entries()].map(([pr, issues]) => ({ pr, issues })).sort((a, b) => b.issues.length - a.issues.length || a.pr - b.pr),
      noSourcePr: review.filter(r => r.sourcePr === null).length,
      byOrigin: byOriginOf(review, marks),
      byFile: tally(review.flatMap(r => r.files ?? [])),
      withoutFiles: review.filter(r => r.files === null).length,
    },
    release: {
      n: release.length,
      cuts: release.length - fixes.length,
      fixes: fixes.length,
      fixesByFile: tally(fixes.flatMap(r => r.files ?? [])),
      fixesWithoutFiles: fixes.filter(r => r.files === null).length,
    },
    m1: { n: review.length, closed: rows.length },
    m2: fixes.length,
  };
}

const pct = (n: number, of: number): string => (of === 0 ? "n/a" : `${((n / of) * 100).toFixed(1)}%`);

export function renderCloses(r: CloseReading, ownersGiven: boolean): string[] {
  const out: string[] = [];
  out.push(`CLOSES: ${r.closed} closed (${r.notPlanned} as not planned)`);
  if (!ownersGiven) out.push("  no --owner given: the owner rules place nothing");
  for (const b of BUCKETS) out.push(`  ${b}: ${r.buckets[b]}`);
  out.push(`${REVIEW_BUCKET}: ${r.review.n}`);
  out.push(`  by rule: ${r.review.byRule.map(t => `${t.key} ${t.n}`).join(", ") || "none"}`);
  out.push(
    `  by source pull request: ${r.review.bySourcePr.map(s => `#${s.pr} ${s.issues.length} (${s.issues.map(n => `#${n}`).join(", ")})`).join(", ") || "none"}` +
      (r.review.noSourcePr > 0 ? `; ${r.review.noSourcePr} name none` : ""),
  );
  out.push(
    `  by file: ${r.review.byFile.map(t => `${t.key} ${t.n}`).join(", ") || "none"}` +
      (r.review.withoutFiles > 0 ? `; ${r.review.withoutFiles} have no files section` : ""),
  );
  out.push(`${RELEASE_BUCKET}: ${r.release.n} (${r.release.cuts} cuts, ${r.release.fixes} release-process fixes)`);
  out.push(
    `  fixes by file: ${r.release.fixesByFile.map(t => `${t.key} ${t.n}`).join(", ") || "none"}` +
      (r.release.fixesWithoutFiles > 0 ? `; ${r.release.fixesWithoutFiles} have no files section` : ""),
  );
  out.push(`M1 review follow-ups ${r.m1.n}/${r.m1.closed} = ${pct(r.m1.n, r.m1.closed)} (target at most ${M1_TARGET_PCT}%)`);
  const by = r.review.byOrigin;
  if ("unmeasured" in by) out.push(`follow-ups by origin: UNMEASURED: ${by.unmeasured}`);
  else {
    out.push(`follow-ups by origin: ${ORIGINS.map(o => `${o} ${by[o].length}`).join(", ")}`);
    for (const o of ORIGINS) {
      if (by[o].length > 0) out.push(`  ${o} ${by[o].length}/${r.closed} = ${pct(by[o].length, r.closed)} of closed: ${by[o].map(n => `#${n}`).join(" ")}`);
    }
  }
  out.push(`M2 release-process fixes ${r.m2} (target at most ${M2_TARGET}); Release bucket ${r.release.n}, of which ${r.release.cuts} cuts`);
  return out;
}

// ───────────────────────────── rounds ─────────────────────────────

/** A pull request as the GraphQL page returns it. */
export interface PrNode {
  number: number;
  mergedAt?: string | null;
  updatedAt?: string | null;
  comments?: { totalCount: number; nodes: GraphqlComment[] } | null;
}

export type RoundRow =
  | { readonly number: number; readonly rounds: number }
  | { readonly number: number; readonly refusal: string; readonly detail: string };

export const COMMENTS_CUT_SHORT = "COMMENTS_CUT_SHORT";
export const COMMENTS_ABSENT = "COMMENTS_ABSENT";

/**
 * One pull request's distinct rounds, or its refusal. A comment list cut short
 * that shows no ledger is refused, as `premiseViolations` refuses it: there, "no
 * ledger" and "the page did not reach it" are the same bytes. A cut-short list
 * that does show the ledger is read, since the ledger is one upserted comment
 * whose place on the page is fixed by round 1; a split one whose parts did not
 * all arrive refuses through the join.
 */
export function roundsOf(n: PrNode, passed: boolean): RoundRow {
  const c = n.comments;
  if (c === null || c === undefined || !Array.isArray(c.nodes) || typeof c.totalCount !== "number") {
    return { number: n.number, refusal: COMMENTS_ABSENT, detail: "the page carried no comments object for this pull request" };
  }
  const body = ledgerBodyOf(c.nodes);
  if (body === null && c.totalCount > c.nodes.length) {
    return {
      number: n.number,
      refusal: COMMENTS_CUT_SHORT,
      detail: `the page holds ${c.nodes.length} of ${c.totalCount} comments and none is the ledger, so it cannot say whether there is one`,
    };
  }
  const taken = distinctRoundsTaken({ number: n.number, passed, ledger: readLedger(body) });
  return "refusal" in taken ? { number: n.number, refusal: taken.refusal, detail: taken.detail } : { number: n.number, rounds: taken.rounds };
}

export interface RoundsReading {
  readonly merged: number;
  readonly rows: RoundRow[];
  readonly measured: number;
  /** Index 0..4 holds 1, 2, 3, 4 and 5-or-more rounds. */
  readonly counts: [number, number, number, number, number];
  readonly atOneOrTwo: number;
  readonly unmeasured: Extract<RoundRow, { refusal: string }>[];
  readonly slow: { number: number; rounds: number }[];
}

export function summariseRounds(rows: readonly RoundRow[], slowAt = 3): RoundsReading {
  const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  const slow: { number: number; rounds: number }[] = [];
  const unmeasured: Extract<RoundRow, { refusal: string }>[] = [];
  for (const r of rows) {
    if ("refusal" in r) {
      unmeasured.push(r);
      continue;
    }
    counts[Math.min(r.rounds, 5) - 1]!++;
    if (r.rounds >= slowAt) slow.push({ number: r.number, rounds: r.rounds });
  }
  slow.sort((a, b) => b.rounds - a.rounds || a.number - b.number);
  return {
    merged: rows.length,
    rows: [...rows],
    measured: rows.length - unmeasured.length,
    counts,
    atOneOrTwo: counts[0] + counts[1],
    unmeasured,
    slow,
  };
}

/** Merged pull requests of the window, read; `mergedAt` outside (since, until] is left out. */
export function readMergedRounds(nodes: readonly PrNode[], w: Window): RoundsReading {
  return summariseRounds(nodes.filter(n => inWindow(n.mergedAt, w)).map(n => roundsOf(n, true)));
}

/** Open pull requests, read; the slow ones are those a merged-only reading drops. */
export function readOpenRounds(nodes: readonly PrNode[]): RoundsReading {
  return summariseRounds(nodes.map(n => roundsOf(n, false)));
}

/**
 * `followUps` names, for a pull request number, the window's follow-up issues
 * that name it; `null` when the closes were not read.
 */
export function renderRounds(
  merged: RoundsReading,
  open: RoundsReading | { unmeasured: string },
  followUps: ReadonlyMap<number, number[]> | null,
): string[] {
  const out: string[] = [];
  const [c1, c2, c3, c4, c5] = merged.counts;
  out.push(`ROUNDS: ${merged.merged} merged, ${merged.measured} measured (${merged.unmeasured.length} UNMEASURED)`);
  out.push(`  1 round ${c1}, 2 rounds ${c2}, 3 rounds ${c3}, 4 rounds ${c4}, 5 or more ${c5}`);
  out.push(`  at 1 or 2 rounds: ${merged.atOneOrTwo}/${merged.measured} = ${pct(merged.atOneOrTwo, merged.measured)}`);
  for (const u of merged.unmeasured) out.push(`  #${u.number} UNMEASURED ${u.refusal}: ${u.detail}`);
  out.push("  merged at 3 or more rounds:");
  if (merged.slow.length === 0) out.push("    none");
  for (const s of merged.slow) {
    const f = followUps === null ? "UNMEASURED (closes not read)" : (followUps.get(s.number) ?? []).map(n => `#${n}`).join(", ") || "none";
    out.push(`    #${s.number} ${s.rounds} rounds; follow-up issues: ${f}`);
  }
  out.push("  open, newest round 3 or more:");
  if ("unmeasured" in open && typeof open.unmeasured === "string") {
    out.push(`    UNMEASURED: ${open.unmeasured}`);
  } else {
    const o = open as RoundsReading;
    if (o.slow.length === 0) out.push("    none");
    for (const s of o.slow) out.push(`    #${s.number} ${s.rounds} rounds`);
    for (const u of o.unmeasured) out.push(`    #${u.number} UNMEASURED ${u.refusal}: ${u.detail}`);
  }
  return out;
}

/** The window's follow-up issues, by the pull request they name. */
export function followUpsByPr(r: CloseReading): Map<number, number[]> {
  return new Map(r.review.bySourcePr.map(s => [s.pr, s.issues]));
}

export function renderList(closes: CloseReading | null, merged: RoundsReading | null): string[] {
  const out: string[] = [];
  if (closes !== null) {
    out.push("LIST closes:");
    for (const r of closes.rows) {
      const head = `  #${r.number} ${r.bucket} ${r.rule}${r.cut ? " (cut)" : ""}`;
      if (r.origin === null) out.push(`${head} source -`);
      else out.push(`${head} origin ${r.origin === "pending" ? "UNMEASURED" : r.origin} source ${r.sourcePr === null ? "unnamed" : `PR #${r.sourcePr}`}`);
    }
  }
  if (merged !== null) {
    out.push("LIST merged pull requests:");
    for (const r of merged.rows) {
      out.push("refusal" in r ? `  #${r.number} UNMEASURED ${r.refusal}` : `  #${r.number} ${r.rounds} round${r.rounds === 1 ? "" : "s"}`);
    }
  }
  return out;
}
