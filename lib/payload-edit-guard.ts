/**
 * Whether a Bash command's `gh issue edit` writes a payload issue's board
 * fields, and the refusal if it does (#2713).
 *
 * The payload's board is the plan the pipeline places, and SC-2625 is that no
 * person or agent edits it by hand. `scripts/hand-edits.ts` reads every write
 * on the payload family since `board.pipelineSince` and names each one a
 * person made; the second run (#1722) ended on an agent's body edit where a
 * comment would have done. This refuses that edit before it runs.
 *
 * ## A speed bump, not an authorization boundary
 *
 * The same terms as `IssueCloseGuard`'s close check (#144): deciding from a
 * command's text what it will write means re-implementing shell and gh's
 * flag parser, and `gh api -X PATCH …` names none of what this looks for.
 * The control is `scripts/hand-edits.ts`, which reads the outcome. A bypass
 * found here is not a defect to file.
 *
 * ## Which writes
 *
 * Every flag but an assignee, the repository and help (#2719 review round
 * 6). The flags `hand-edits` counts are body, title, milestone, labels,
 * blocked-by and blocking links, and project adds and removals; gh 2.97 also
 * sets parent and sub-issue links and the issue type (`--parent`,
 * `--add-sub-issue`, `--type` and their removals), which no list here named.
 * A flag this does not know to write nothing is read as a write, so a flag gh
 * adds later is refused, not allowed. An assignee is not a board write, so
 * claiming an issue stays allowed.
 *
 * The command is read by `clauses()` from `lib/issue-create-override.ts`,
 * the reading the filing guard already uses (#2719 review round 2), which is a
 * bash grammar since #2727. Quotes, ANSI-C quoting, backslash escapes, line
 * continuations, comments, substitutions however nested, `case` branches,
 * heredocs and `bash -c` are its job, not a second reader's. A short flag may
 * carry its value attached (`-bTEXT`, `-mTITLE`, `-Rowner/name`), as gh's flag
 * parser allows, and a redirection is not an argument.
 *
 * ## Which issues
 *
 * Those in a `<prefix> Phase N` milestone, where `<prefix>` is the payload
 * spec's `board.prefix`. The payload is the spec the engine spec's `governs:`
 * line names after `Payload:`, read the way `test/board-conformance-job.test.ts`
 * binds the board job's `--prefix`. A tree with no such spec has no payload,
 * and nothing is refused. A payload that is declared and cannot be read, a
 * missing spec or one with no `board.prefix`, refuses every board edit: a
 * broken declaration is not an absent one (#2719 review). So does a second
 * spec declaring a payload: this reads one declaration, and two are a shape
 * it does not know (#2719 review round 6).
 *
 * A milestone set into the family is refused whatever milestone the issue
 * has now, since moving an issue onto the payload board is itself a board
 * write `hand-edits` counts (#2719 review).
 *
 * An issue whose milestone cannot be read is refused. The read goes through
 * `lib/github.ts` with GITHUB_TOKEN, GH_TOKEN or (#3817) the token
 * `gh auth token` prints, whose one `gh` subprocess is the listed SC-893
 * exception; a session with none of the three cannot read it and every board
 * edit in a payload tree is refused until one exists; the refusal says so.
 * The repository is the issue URL's, then the command's own
 * `-R`/`--repo`, then a `GH_REPO=` in its env prefix, then `GH_REPO`, then
 * the session's `origin`.
 *
 * ## Out of scope on purpose, and not a gap to file
 *
 * As in `lib/issue-create-override.ts`, which this reads commands with:
 *
 * - `gh api -X PATCH …` and the GitHub MCP tools, which name none of this.
 * - A `cd` into another repository in an earlier clause; following it needs
 *   directory state across clauses.
 * - Variable indirection (`GH=gh; $GH issue edit …`, `N=2655; … $N`); an
 *   issue it cannot name is refused, but a command built in a variable is
 *   not resolved.
 * - A script that runs `gh issue edit`.
 *
 * Each takes a decision to get around the guard, and `scripts/hand-edits.ts`
 * reads the outcome whatever spelling made it. A spelling of `gh issue edit`
 * an agent types by reflex that this misreads is a defect; one of these is not.
 */
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, join, posix } from "path";
import { answerableIds, criteriaNamedBy, NAMES_NONE, specCriteriaIn } from "./board-mirror";
import { RELEASE_ISSUE_TITLE } from "./closing-reference-audit";
import { createGitHubClient, getIssue } from "./github";
import { clauses, unreadableFiling } from "./issue-create-override";

/** The `gh issue edit` flags whose write `scripts/hand-edits.ts` counts as a hand edit. */
export const BOARD_WRITE_FLAGS: readonly string[] = [
  "--body", "-b", "--body-file", "-F", "--title", "-t",
  "--milestone", "-m", "--remove-milestone",
  "--add-label", "--remove-label",
  "--add-blocked-by", "--remove-blocked-by", "--add-blocking", "--remove-blocking",
  "--add-project", "--remove-project",
];

/**
 * The `gh issue edit` flags that take a value. Any other flag takes none
 * (#2719 review round 4): a flag this does not know cannot swallow the board
 * flag after it, and a value it did take reads as an issue nobody can name,
 * which is refused. Failing closed on the unknown, instead of listing more
 * spellings.
 */
const VALUE_FLAGS = new Set([
  ...BOARD_WRITE_FLAGS.filter(f => f !== "--remove-milestone"),
  "--parent", "--add-sub-issue", "--remove-sub-issue", "--type",
  "--add-assignee", "--remove-assignee", "-R", "--repo",
]);

/**
 * The `gh issue edit` flags that write nothing `hand-edits` counts. Every
 * other flag is a board write (#2719 review round 6): listing the writes let
 * gh 2.97's `--parent`, `--add-sub-issue` and `--type` through.
 */
const NON_WRITE_FLAGS = new Set(["--add-assignee", "--remove-assignee", "-R", "--repo", "--help", "-h"]);
const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/;

/**
 * The payload spec's `board.prefix`, or null when this tree declares no
 * payload. Throws when a payload is declared and cannot be read: a broken
 * declaration read as an absent one turned the guard off (#2719 review).
 */
export function payloadPrefix(root: string): string | null {
  const dir = join(root, "specs");
  if (!existsSync(dir)) return null;
  let found: { file: string; prefix: string } | null = null;
  for (const file of readdirSync(dir).filter(f => f.endsWith(".md")).sort()) {
    // The `governs:` value, wrapped lines included, is the declaration (#2719
    // review rounds 3 and 4): `Payload:` anywhere else in the frontmatter is
    // not one, and a `Payload:` there it cannot read is broken, not absent.
    const declaring = governsValue(frontmatter(readFileSync(join(dir, file), "utf-8")));
    if (declaring === undefined || !/\bPayload:/.test(declaring)) continue;
    if (found !== null) throw new Error(`specs/${found.file} and specs/${file} both declare a payload ("Payload:"); this reads one`);
    const payload = /\bPayload:\s*(\S+\.md)\b/.exec(declaring)?.[1];
    if (payload === undefined) throw new Error(`specs/${file} declares a payload ("Payload:") and names no spec file this can read`);
    const path = join(dir, payload);
    if (!existsSync(path)) throw new Error(`specs/${file} names Payload: ${payload}, and specs/${payload} does not exist`);
    // Read as YAML, so a quoted prefix is the prefix and not its quotes (#2719
    // review round 2); frontmatter that does not parse is a broken declaration.
    const front = frontmatter(readFileSync(path, "utf-8"));
    let board: unknown;
    try {
      board = front === undefined ? undefined : (Bun.YAML.parse(front) as { board?: unknown } | null)?.board;
    } catch (e) {
      throw new Error(`specs/${payload}, the payload specs/${file} names, has frontmatter that does not parse (${(e as Error).message})`);
    }
    const prefix = (board as { prefix?: unknown } | null | undefined)?.prefix;
    if (typeof prefix !== "string" || prefix === "") {
      throw new Error(`specs/${payload}, the payload specs/${file} names, has no board.prefix`);
    }
    found = { file, prefix };
  }
  return found?.prefix ?? null;
}

/**
 * A spec's frontmatter, with CRLF endings, a byte-order mark and spaces after
 * a `---` fence read as the file they are (#2719 review rounds 4 and 5): a
 * declaration saved on Windows, or by an editor that leaves trailing space,
 * is still a declaration.
 */
function frontmatter(text: string): string | undefined {
  return /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"))?.[1];
}

/** The `governs:` value in a frontmatter, with any indented lines that continue it. */
function governsValue(front: string | undefined): string | undefined {
  return front === undefined ? undefined : /^governs:(.*(?:\n[ \t]+.*)*)/m.exec(front)?.[1];
}

interface BoardEdit {
  issues: string[];
  /** `-R` / `--repo`. */
  repo: string | null;
  /** A `GH_REPO=` in the command's own env prefix (#2719 review). */
  envRepo: string | null;
  flags: string[];
  /** The values of `--milestone` / `-m`. */
  milestones: string[];
  /** The last `--body` / `-b` value, `--body-file` / `-F` path and `--title` / `-t` value (#4584); null when absent. */
  body: string | null;
  bodyFile: string | null;
  title: string | null;
}

/**
 * Short flags of `gh issue edit` whose value may be attached: `-b` body, `-F`
 * body file, `-t` title, `-m` milestone, `-R` repository. pflag reads `-bTEXT`
 * as `-b TEXT`, as `lib/issue-create-override.ts` reads `gh issue create`'s.
 */
const VALUE_SHORT_FLAGS = new Set(["b", "F", "t", "m", "R"]);
const ATTACHED_SHORT = /^-([A-Za-z])([\s\S]+)$/;
/** A redirection, with its target attached (`>/dev/null`) or not (`2>`). */
const REDIRECT = /^\d*(?:>>?|<)/;
const BARE_REDIRECT = /^\d*(?:>>?|<)$/;

/** Every `gh issue edit` in the command that carries a board-write flag. */
function boardEdits(command: string): BoardEdit[] {
  const edits: BoardEdit[] = [];
  // `2>&1`-style redirections need no rewrite: the grammar does not split at
  // their `&`, and since #2743 nothing reads the command another way.
  for (const w of clauses(command)) {
    const at = w.findIndex((x, i) => x === "edit" && w[i - 1] === "issue" && basename(w[i - 2] ?? "") === "gh");
    if (at < 0) continue;
    const envRepo = w.slice(0, at - 2).map(x => /^GH_REPO=(.+)$/.exec(x)?.[1]).filter(Boolean).pop() ?? null;
    const edit: BoardEdit = { issues: [], repo: null, envRepo, flags: [], milestones: [], body: null, bodyFile: null, title: null };
    for (let i = at + 1; i < w.length; i++) {
      const word = w[i];
      if (REDIRECT.test(word)) {
        if (BARE_REDIRECT.test(word)) i++; // its target is the next word
        continue;
      }
      if (!word.startsWith("-") || word === "-") {
        edit.issues.push(word);
        continue;
      }
      const attached = ATTACHED_SHORT.exec(word);
      const eq = word.indexOf("=");
      let name: string;
      let value: string | null;
      if (attached !== null && VALUE_SHORT_FLAGS.has(attached[1])) {
        // Any text after the letter is the value, `-b---` included; pflag
        // drops a leading `=` (#2719 review round 3).
        name = `-${attached[1]}`;
        value = attached[2].replace(/^=/, "");
      } else if (eq >= 0) {
        name = word.slice(0, eq);
        value = word.slice(eq + 1);
      } else {
        name = word;
        value = VALUE_FLAGS.has(name) ? (w[++i] ?? null) : null;
      }
      if (name === "-R" || name === "--repo") edit.repo = value;
      if (!NON_WRITE_FLAGS.has(name)) edit.flags.push(name);
      if ((name === "--milestone" || name === "-m") && value !== null) edit.milestones.push(value);
      if ((name === "--body" || name === "-b") && value !== null) edit.body = value;
      if ((name === "--body-file" || name === "-F") && value !== null) edit.bodyFile = value;
      if ((name === "--title" || name === "-t") && value !== null) edit.title = value;
    }
    if (edit.flags.length > 0) edits.push(edit);
  }
  return edits;
}

/** `owner/name` from a GitHub remote URL, or null. */
function remoteRepo(url: string): string | null {
  return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;
}

/** The repository an edit naming none acts on: `GH_REPO`, then this session's `origin`. */
function defaultRepo(): string | null {
  if (process.env.GH_REPO) return process.env.GH_REPO;
  const r = spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf-8", timeout: 5_000 });
  return r.status === 0 ? remoteRepo(r.stdout) : null;
}

/** The milestone title of an issue, through the GitHub API (SC-893). */
async function apiMilestone(issue: string, repo: string | null): Promise<string> {
  const slug = repo ?? defaultRepo();
  if (slug === null) throw new Error("the command names no repository and this session has no GitHub origin to read");
  const data = await getIssue(createGitHubClient(), slug, Number(issue));
  return (data?.milestone?.title as string | undefined) ?? "";
}

export interface PayloadEditOptions {
  /** The payload's milestone prefix; defaults to this tree's payload spec. `null` means no payload. */
  prefix?: string | null;
  /** The tree whose payload spec decides; defaults to this module's own tree. */
  root?: string;
  /** The milestone title of an issue; defaults to the GitHub API. Throws when it cannot read it. */
  milestoneOf?: (issue: string, repo: string | null) => string | Promise<string>;
  /** The title and body of an issue (#4584); defaults to the GitHub API. Throws when it cannot read it. */
  issueOf?: (issue: string, repo: string | null) => IssueText | Promise<IssueText>;
  /** The criterion ids a body can name (#4584); defaults to this tree's spec sweep. Throws when it cannot read them. */
  criterionIds?: readonly string[];
}

interface IssueText {
  title: string;
  body: string;
}

/** The title and body of an issue, through the GitHub API (SC-893). */
async function apiIssueText(issue: string, repo: string | null): Promise<IssueText> {
  const slug = repo ?? defaultRepo();
  if (slug === null) throw new Error("the command names no repository and this session has no GitHub origin to read");
  const data = await getIssue(createGitHubClient(), slug, Number(issue));
  return { title: (data?.title as string | undefined) ?? "", body: (data?.body as string | null | undefined) ?? "" };
}

/**
 * #4622: text the shell resolves after this hook reads the command: `$(...)`,
 * `$[...]`, `${...}`, a `$name`, backticks, process substitution (`<(...)`) and
 * brace expansion (`{a,b}`, `{1..3}`). The grammar keeps the word's text, not
 * what the shell will hand gh, and drops its quoting, so a single-quoted literal
 * that looks like one is read as one too: a release edit may use --body-file.
 */
const SHELL_EXPANSION = /\$[(\[{A-Za-z_0-9@*#?!$-]|`|[<>]\(|\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/;

/** A body file gh reads from stdin by any name: `-`, `/dev/stdin`, `/dev/fd/N`, `/proc/<pid>/fd/N`. */
const STDIN_PATH = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/(?:\d+|self|thread-self)\/fd\/\d+)$/;

/** Every prefix of `Release X.Y.Z` that `RELEASE_ISSUE_TITLE` would still accept more text after. */
const RELEASE_TITLE_HEAD = /^r(?:e(?:l(?:e(?:a(?:s(?:e(?:\s+(?:v?(?:\d+(?:\.(?:\d+(?:\.\d*)?)?)?)?)?)?)?)?)?)?)?)?$/i;

/**
 * Whether a title holding a shell expansion may become a release title: the
 * text before its first expansion is empty, or begins a release title.
 */
function mayBecomeRelease(title: string): boolean {
  const at = title.search(SHELL_EXPANSION);
  const head = (at < 0 ? title : title.slice(0, at)).trimStart();
  return head === "" || RELEASE_ISSUE_TITLE.test(head) || RELEASE_TITLE_HEAD.test(head);
}

/**
 * Whether `path` is named in the command more often than the `gh issue edit`
 * words that read it, so something else may write it. Best effort, as the
 * module says: a name the shell assembles from pieces is not found. A relative
 * path in a command that changes directory is read from a directory this hook
 * is not in, so that is counted as written too.
 */
function writtenBySameCommand(path: string, command: string, edits: readonly BoardEdit[]): boolean {
  const name = basename(path);
  if (name === "") return false;
  // Quotes and backslashes are dropped first: `c"d"`, `\cd` and `'cd'` run the same builtin.
  const unquoted = command.replace(/["'\\]/g, "");
  if (!path.startsWith("/") && /\b(?:cd|pushd)\s|\benv\s(?:\S+\s)*?-C|--chdir/.test(unquoted)) return true;
  // `(?<=-F)` lets the attached short form (`-Fbody.md`) count as the use it is.
  const named = new RegExp(`(?:(?<![\\w.-])|(?<=-F))${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "g");
  const uses = (command.match(named) ?? []).length;
  const reads = edits.filter(e => e.bodyFile !== null && basename(e.bodyFile) === name).length;
  return uses > reads;
}

/**
 * #4584: the refusal for an edit that leaves a release issue's text naming a
 * criterion id it did not name before, or null. A release claims no criterion
 * (docs/guides/RELEASING.md step 0): its final PR is refused by
 * `closing-references` while a named id is unticked, and the only remedy is a
 * body edit the payload guard refuses on a phase-milestone issue. The filing
 * gate refuses the same id at `gh issue create` (#4573); this is the edit path.
 *
 * Ids are read by `criteriaNamedBy`, the reader `closing-references` decides with, and it reads
 * the fixed forms of the BODY only (#4902): an id moved into the title is named by nothing, so it is
 * admitted, and a test pins this guard's answer to that reader's (#4915). The title is read for
 * which issue is a release. Only an edit that writes a body or a
 * title is read; one that cannot be read (a missing file,
 * criteria that could not be swept) is refused for a release issue, not allowed.
 */
async function releaseIdRefusal(
  edit: BoardEdit,
  issue: string,
  repo: string | null,
  opts: PayloadEditOptions,
  why: string,
  command: string,
  edits: readonly BoardEdit[],
): Promise<string | null> {
  if (edit.body === null && edit.bodyFile === null && edit.title === null) return null;
  const cannot = (reason: string) =>
    `Cannot check this edit of #${issue} — ${reason}. ${why}`;
  let before: IssueText;
  try {
    before = await (opts.issueOf ?? apiIssueText)(issue, repo);
  } catch (e) {
    return cannot(`its title and body could not be read (${String((e as Error)?.message ?? e)})`);
  }
  // A release by its title before or after the edit: a retitle must not hide the edit, and
  // an edit that makes the issue a release is read against no ids, as it names them all anew.
  const wasRelease = RELEASE_ISSUE_TITLE.test(before.title.trim());
  // #4622: this hook reads the command before the shell runs it, so a title the shell expands
  // is not the title gh receives. Where it is, or may become, a release, that is unreadable.
  if (edit.title !== null && SHELL_EXPANSION.test(edit.title) && (wasRelease || mayBecomeRelease(edit.title))) {
    return cannot(
      `the new title \`${edit.title}\` holds a shell expansion, so the title gh receives could not be read ` +
        `before the shell runs the command, and this issue is, or may become, a release`,
    );
  }
  const title = edit.title ?? before.title;
  if (!wasRelease && !RELEASE_ISSUE_TITLE.test(title.trim())) return null;
  if (edit.body !== null && SHELL_EXPANSION.test(edit.body)) {
    return cannot(
      "the new body holds a shell expansion (a substitution, a variable or a brace expansion), so the body gh " +
        "receives could not be read before the shell runs the command; write it to a file first and pass --body-file",
    );
  }
  if (edit.bodyFile !== null) {
    const path = edit.bodyFile;
    if (STDIN_PATH.test(posix.normalize(path))) {
      return cannot(
        `the new body \`${path}\` could not be read: it is stdin, which this hook cannot see before gh reads it; ` +
          "write the body to a file first and pass --body-file <file>",
      );
    }
    if (SHELL_EXPANSION.test(path)) {
      return cannot(
        `the new body file \`${path}\` holds a shell expansion, so the path gh opens could not be read ` +
          "before the shell runs the command",
      );
    }
    // The shell's directory is not known here, however the command spells a cd, so a relative path is
    // read from a directory that may not be the one gh opens it in: refuse it rather than guess.
    if (!path.startsWith("/")) {
      return cannot(
        `the new body file \`${path}\` is a relative path, which this hook cannot place before the shell runs ` +
          "the command; pass an absolute --body-file path",
      );
    }
    if (writtenBySameCommand(path, command, edits)) {
      return cannot(
        `the new body file \`${path}\` is named elsewhere in the same command, which may write it before gh ` +
          "reads it, so its text could not be read; write it in an earlier command",
      );
    }
  }
  let body = before.body;
  const written = edit.bodyFile ?? edit.body;
  if (written !== null) {
    if (edit.bodyFile !== null) {
      try {
        // Only a regular file: a pipe or device (`/dev/stdin`) is the hook's own stream, not what gh will read.
        if (!statSync(edit.bodyFile).isFile()) throw new Error("it is not a regular file");
        body = readFileSync(edit.bodyFile, "utf-8");
      } catch (e) {
        return cannot(`the new body \`${edit.bodyFile}\` could not be read (${String((e as Error)?.message ?? e)})`);
      }
    } else {
      body = edit.body ?? "";
    }
  }
  let ids: readonly string[];
  if (opts.criterionIds !== undefined) {
    ids = opts.criterionIds;
  } else {
    const sweep = specCriteriaIn(opts.root ?? process.cwd());
    if (sweep.reading === "UNMEASURED") {
      return cannot(`the criterion ids could not be swept (${sweep.unmeasuredReasons.join("; ")})`);
    }
    ids = answerableIds(sweep);
  }
  const had = new Set(wasRelease ? criteriaNamedBy({ ...before, number: Number(issue) }, ids) : []);
  const added = criteriaNamedBy({ title, body, number: Number(issue) }, ids).filter(id => !had.has(id));
  if (added.length === 0) return null;
  return (
    `This edit leaves release issue #${issue} naming ${added.join(", ")}. A release claims no criterion: ` +
    `its final PR is refused by \`closing-references\` while an id it names is unticked, and a body edit to fix that is ` +
    `refused on a phase-milestone issue (docs/guides/RELEASING.md step 0). Drop ` +
    `${added.length === 1 ? "that id" : "those ids"} and keep the line \`This ${NAMES_NONE}: a release.\` ${why}`
  );
}

/** The reason to refuse the command, or null to let it run. */
export async function payloadEditRefusal(command: string, opts: PayloadEditOptions = {}): Promise<string | null> {
  // No text pre-check before the grammar reads the command. The one here took
  // quotes and backslashes out of the text and looked for `gh` and `edit`, and
  // so missed `g$'h'`, `e$"dit"`, `$'\x65dit'` and a backslash-newline inside
  // either word, all of which the grammar decodes (#2735 review). Reading
  // every command costs about 0.1 ms a parse.
  //
  // A command the grammar cannot read, that names gh, is refused rather than
  // read a second way (#2743).
  const unreadable = unreadableFiling(command);
  if (unreadable !== null) return `${unreadable} (#2713: a speed bump; scripts/hand-edits.ts reads the outcome)`;
  const edits = boardEdits(command);
  if (edits.length === 0) return null;
  const why = "(#2713: a speed bump; scripts/hand-edits.ts reads the outcome)";
  let prefix: string | null;
  try {
    prefix = opts.prefix !== undefined ? opts.prefix : payloadPrefix(opts.root ?? join(import.meta.dir, ".."));
  } catch (e) {
    return `Cannot check this gh issue edit — the payload declaration is broken: ${String((e as Error)?.message ?? e)}. ${why}`;
  }
  // No payload: no milestone family to guard, but a release issue is still read (#4584).
  const family = prefix ? new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} Phase \\d+`) : null;
  const milestoneOf = opts.milestoneOf ?? apiMilestone;

  for (const edit of edits) {
    if (edit.issues.length === 0) return `Cannot check this gh issue edit — it names no issue. ${why}`;
    for (const raw of edit.issues) {
      const url = ISSUE_URL.exec(raw);
      const issue = url ? url[2] : /^#?\d+$/.test(raw) ? raw.replace(/^#/, "") : null;
      // An issue URL names its own repository, as gh reads it (#2719 review round 5).
      const repo = (url ? url[1] : null) ?? edit.repo ?? edit.envRepo;
      if (issue === null) return `Cannot check this gh issue edit — "${raw}" does not name an issue it can read. ${why}`;
      const into = edit.milestones.find(m => family?.test(m));
      if (into !== undefined) {
        return (
          `--milestone "${into}" moves #${issue} onto the payload board. A milestone set is a board write, and any ` +
          `board write by a person or an agent ends SC-2625's hand-edit run (#1722). Comment instead: ` +
          `gh issue comment ${issue} --body-file <file>. ${why}`
        );
      }
      let title = "";
      try {
        if (family !== null) title = await milestoneOf(issue, repo);
      } catch (e) {
        return (
          `Cannot check this edit of #${issue} — its milestone could not be read (${String((e as Error)?.message ?? e)}). ` +
          `The read goes through the GitHub API with GITHUB_TOKEN, GH_TOKEN, or else \`gh auth token\`, so set one ` +
          `of the first two in the environment the hook runs in, or log gh in. ${why}`
        );
      }
      if (family?.test(title)) {
        return (
          `#${issue} is in "${title}", a payload issue. ${edit.flags.join(", ")} writes it (any flag but an assignee ` +
          `or the repository is read as a board write), and any board ` +
          `write by a person or an agent ends SC-2625's hand-edit run (#1722). Comment instead: ` +
          `gh issue comment ${issue} --body-file <file>. ${why}`
        );
      }
      // #4584: outside the family, a release issue still may not gain a criterion id.
      const release = await releaseIdRefusal(edit, issue, repo, opts, why, command, edits);
      if (release !== null) return release;
    }
  }
  return null;
}
