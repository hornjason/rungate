#!/usr/bin/env bun
/**
 * close-wrap.ts — the run-time half of IssueCloseGuard: `hooks/gh-wrap/gh` execs this on a close verb (#5425, A of #5405).
 *
 * The hook reads the TEXT of a Bash command before the shell has expanded it (#144: a speed bump). This reads the argv that
 * reaches `gh`, after every expansion, written file, pipe and `xargs`, so there is no second shell grammar to keep right.
 * `issue close` argv is rebuilt as one quoted `gh ...` line and handed to the same literal reader the hook uses
 * (`parseCloseTarget`); the `gh api` forms (REST PATCH, `--input`, the GraphQL close mutation) are read from argv directly.
 *
 * The ship-gate decision (`shipGateDecision`) lives here and the hook calls it: one decider, not two.
 *
 * Fails closed: no workflow state, no salt, a ship PASS carrying no hash, or a target it cannot read is a refusal that names
 * the target. It sets nothing that would make a later check pass by itself.
 *
 * Honest limit: it sees only a `gh` found through PATH. `/usr/bin/gh` by its full path, `curl` to the REST API, a `gh`
 * alias (`gh done 5` runs `issue close` inside gh) and the web UI never reach it.
 * It reads HARNESS_ROOT, RUNGATE_WORK_DIR and the cwd from the environment of the command it judges, so a caller that sets them
 * names its own gate state: a speed bump against a mistake, never a boundary against a caller who means it (#144).
 */
import { createHmac } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { spawnSync } from "child_process";
import { findWorkflowState, parseCloseTarget, redactSecrets, HARNESS_ROOT } from "../hooks/lib/utils";
import { useCloseAccount } from "../hooks/lib/close-account";
import { createGitHubClient, getIssue } from "./github";
import { gateSaltPath } from "./paths";

/** The exit code of every refusal this reader makes (hooks/gh-wrap/gh refuses with 127 before it runs: depth, no real gh, no bun). */
export const CLOSE_WRAP_REFUSE_EXIT = 1;

/** What the ship gate says: `block` is a refusal's reason; `stdout`/`stderr` are lines the caller prints on an allow. */
export interface ShipDecision { block?: string; stdout?: string; stderr?: string }

function hmacRefusal(wf: any, slug: string, issueNum: string, strict: boolean): string | null {
  const gateHash = wf.gates?.ship?.hash;
  const saltPath = gateSaltPath(undefined, true); // the root the gates resolve, found inside lib/paths.ts, never the utils default (#5269)
  if (!gateHash) return strict ? `Cannot close #${issueNum} — the ship PASS carries no HMAC to check, and a close fails closed.` : null;
  if (!existsSync(saltPath)) return `Cannot close #${issueNum} — the ship PASS carries a hash but there is no gate salt at ${saltPath} to check it against.`;
  const salt = readFileSync(saltPath, "utf-8").trim();
  const commitSha = wf.gates?.ship?.commitSha || "unknown";
  const expected = createHmac("sha256", salt).update(`${slug}:${wf.issue}:PASS:${commitSha}`).digest("hex").substring(0, 16);
  return gateHash !== expected ? `Cannot close #${issueNum} — gate HMAC mismatch. Results may be fabricated.` : null;
}

/** #140: FAILING to read the labels is not the same as reading them and finding nothing, so a failure blocks. */
async function labelDecision(command: string, issueNum: string, repo: string): Promise<ShipDecision> {
  let labelNames: string;
  try {
    useCloseAccount(command); // #3548: read labels as the account the close runs as
    const issueData = await getIssue(createGitHubClient(), repo, parseInt(issueNum, 10));
    labelNames = (issueData.labels || []).map((l: any) => typeof l === "string" ? l : l.name).join("\n");
  } catch (e: any) {
    const detail = redactSecrets(String(e?.message || e)).slice(0, 200); // the message can carry the request URL
    return { block:
      `Cannot close #${issueNum} — no workflow-state.json, and its labels in ${repo} could ` +
      `not be read to check whether it is protected: ${detail}\n` +
      `Fix the GitHub access (GITHUB_TOKEN or GH_TOKEN) and retry, or close it on GitHub ` +
      `directly if you have already confirmed it does not need to ship.` };
  }
  if (labelNames.includes("p1-ship-next") || labelNames.includes("p2-this-week")) {
    return { block: `Cannot close #${issueNum} — has ${labelNames.includes("p1") ? "p1-ship-next" : "p2-this-week"} label but no workflow-state.json. Ship it by a pull request that says \`Fixes #${issueNum}\` and let the merge close it.` };
  }
  return { stdout: `<system-reminder>\nWARNING: Closing #${issueNum} but no workflow-state.json found.\nIf this issue went through ship, gates may not have been run.\n</system-reminder>` };
}

/**
 * The ship-gate decision for closing `issueNum` in `repo`. `strict` (the wrapper) refuses where the hook only warns: no
 * workflow state at all, or a PASS with no hash. On a PASS it records phase=DONE, as the hook always has.
 */
export async function shipGateDecision(command: string, issueNum: string, repo: string, strict = false): Promise<ShipDecision> {
  const wf = findWorkflowState(issueNum);
  if (!wf) {
    if (strict) return { block: `Cannot close #${issueNum} in ${repo} — no workflow-state.json for it, so no ship PASS to check. Ship it by a pull request that says \`Fixes #${issueNum}\`.` };
    return labelDecision(command, issueNum, repo);
  }
  const state = wf.data;
  if (state.gates?.ship?.result === "PASS") {
    const refusal = hmacRefusal(state, wf.slug, issueNum, strict);
    if (refusal) return { block: refusal };
    if (!state.gates?.ship?.hash) console.error("[close-guard] WARN: Ship PASS without HMAC");
    try {
      state.phase = "DONE";
      state.updatedTs = new Date().toISOString();
      writeFileSync(wf.path, JSON.stringify(state, null, 2) + "\n");
      return { stderr: `[close-guard] Updated phase to DONE for #${issueNum}` };
    } catch (e: any) {
      // Non-fatal (the ship gate passed), but a failed write leaves state reading un-shipped on a closed issue (SC-606).
      return { stderr: `[close-guard] Could not persist phase=DONE for #${issueNum}: ${redactSecrets(String(e?.message || e)).slice(0, 200)}` };
    }
  }
  return { block: `Cannot close #${issueNum} — ship-gate result is "${state.gates?.ship?.result || "not set"}". Run: bun run ${HARNESS_ROOT}/gates/run-gate.ts --gate ship --slug ${wf.slug}` };
}

type Target = { kind: "none" } | { kind: "ambiguous"; reason: string } | { kind: "one"; issue: string; repo?: string };

const PLAIN = /^[A-Za-z0-9_.\/:=@%+,-]+$/;
/** argv as one shell line `gh a b 'c d'`: a word that is plain stays bare so the literal reader sees `issue close 5`. */
export function quoteArgv(argv: string[]): string {
  return ["gh", ...argv].map(w => PLAIN.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`).join(" ");
}

/** The `-f/-F/--field/--raw-field key=value` pairs, with a `-F key=@file` value read from that file. */
/** A body source: a file, or stdin (`-`, `/dev/stdin`) from the text read once up front; a `/dev/fd/N` pipe is never read twice. */
function readSource(p: string, stdinText: string | undefined): string {
  if (p === "-" || p === "/dev/stdin") {
    if (stdinText === undefined) throw new Error("stdin not read");
    return stdinText;
  }
  if (/^\/dev\/fd\//.test(p)) throw new Error("a pipe the wrapper cannot read twice");
  return readFileSync(p, "utf-8");
}

function fieldsOf(argv: string[], stdinText?: string): { key: string; value: string; unreadable?: string }[] {
  const out: { key: string; value: string; unreadable?: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let kv: string | undefined;
    if (/^(-f|-F|--field|--raw-field)$/.test(a)) kv = argv[++i];
    else if (/^--(field|raw-field)=/.test(a)) kv = a.slice(a.indexOf("=") + 1);
    else if (/^-[fF].+/.test(a)) kv = a.slice(2);
    if (kv === undefined) continue;
    const eq = kv.indexOf("=");
    if (eq < 0) continue;
    const key = kv.slice(0, eq);
    let value = kv.slice(eq + 1);
    if (value.startsWith("@")) {
      try { value = readSource(value.slice(1), stdinText); } catch { out.push({ key, value, unreadable: kv.slice(eq + 1) }); continue; }
    }
    out.push({ key, value });
  }
  return out;
}

const CLOSED = /^\s*closed\s*$/i;
const BODY_CLOSES = /"state"\s*:\s*"closed"/i;
const GRAPHQL_CLOSE = /\bclose(Issue|Discussion)\b|\bstate\s*:\s*CLOSED\b/i; // closeIssue, or updateIssue(input: {state: CLOSED})

/** What a `gh api ...` argv closes. `stdinText` is what `--input -` carries; read once by the caller. */
function apiTarget(argv: string[], stdinText: string | undefined): Target {
  const rest = argv.slice(1);
  const valueFlags = /^(-X|--method|-f|-F|--field|--raw-field|-H|--header|--input|--jq|-q|-t|--template|--hostname|--cache|-p|--preview)$/;
  let endpoint = "";
  let input: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--input") input = rest[++i];
    else if (a.startsWith("--input=")) input = a.slice(8);
    else if (valueFlags.test(a)) i++;
    else if (!a.startsWith("-") && !endpoint) endpoint = a;
  }
  const fields = fieldsOf(rest, stdinText);
  let body = "";
  if (input !== undefined) {
    try { body = readSource(input, stdinText); } catch { return { kind: "ambiguous", reason: `\`gh api --input ${input}\` names a body the wrapper cannot read` }; }
  }
  // `graphql`, `/graphql` and a full `https://host/graphql` URL are one endpoint.
  if (endpoint.replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "") === "graphql") {
    // A query read from stdin or a missing file cannot be read here: it might close, so refuse it rather than pass it.
    const hidden = fields.find(f => f.key === "query" && f.unreadable);
    if (hidden) return { kind: "ambiguous", reason: `\`gh api graphql\` takes its query from \`${hidden.unreadable}\`, which the wrapper cannot read, so it cannot tell whether it closes an issue` };
    const queries = [body, ...fields.filter(f => f.key === "query").map(f => f.value)];
    // updateIssue may take its state from a variable (`state: $s`, `-F s=CLOSED`): a CLOSED anywhere beside it is a close.
    const viaVariable = queries.some(q => /\bupdateIssue\b/.test(q)) && (queries.some(q => /state\s*:\s*\$/i.test(q)) || fields.some(f => CLOSED.test(f.value)) || /\bCLOSED\b/.test(body));
    if (!viaVariable && !queries.some(q => GRAPHQL_CLOSE.test(q))) return { kind: "none" };
    const id = queries.map(q => /issueId\s*:\s*"?([^",)\s}]+)/.exec(q)?.[1]).find(Boolean);
    return { kind: "ambiguous", reason: `a GraphQL close mutation names its issue by node id${id ? ` (${id})` : ""}, not by number, so the wrapper cannot vet which issue it closes — close it with \`issue close <number> --repo <owner/name>\` instead` };
  }
  const unreadable = fields.find(f => f.key === "state" && f.unreadable);
  const closes = fields.some(f => f.key === "state" && CLOSED.test(f.value)) || BODY_CLOSES.test(body) || !!unreadable;
  // `repos/o/r/issues` with no number is the list (or create) endpoint: `state=closed` there filters a read, it closes nothing.
  if (!closes || !/issues/.test(endpoint) || /\/issues\/?$/.test(endpoint)) return { kind: "none" };
  const m = /^\/?repos\/([^/{}]+)\/([^/{}]+)\/issues\/(\d+)\/?$/.exec(endpoint);
  if (!m) return { kind: "ambiguous", reason: `\`gh api ${endpoint}\` sets state=closed on an endpoint the wrapper cannot read as repos/<owner>/<name>/issues/<number> (gh's {owner}/{repo} placeholders are not resolved here: pass owner and name literally)` };
  return { kind: "one", issue: m[3], repo: `${m[1]}/${m[2]}` };
}

/** What this argv closes, read after the shell has expanded it. */
export function closeTarget(argv: string[], env: NodeJS.ProcessEnv, stdinText?: string): Target {
  if (argv[0] === "api") return apiTarget(argv, stdinText);
  if (argv[0] === "issue") {
    // cobra takes a flag between `issue` and its subcommand (`issue -R o/r close 5`): find the subcommand past them.
    let sub = 1;
    while (sub < argv.length && argv[sub].startsWith("-")) sub += /^(-R|--repo)$/.test(argv[sub]) ? 2 : 1;
    if (argv[sub] !== "close") return { kind: "none" };
    return parseCloseTarget(quoteArgv(["issue", "close", ...argv.slice(1, sub), ...argv.slice(sub + 1)]), env) as Target;
  }
  // A flag ahead of the command (`gh --foo issue close 5`) hides the subcommand from this reader: refuse a close word there.
  if (argv[0]?.startsWith("-") && argv.includes("close")) return { kind: "ambiguous", reason: "a flag stands ahead of the command, so the wrapper cannot tell which command is being run" };
  return { kind: "none" };
}

function refuse(message: string): never {
  console.error(`gh-wrap: refused — ${message}`);
  process.exit(CLOSE_WRAP_REFUSE_EXIT);
}

async function main(argv: string[]): Promise<void> {
  const real = process.env.RUNGATE_GH_REAL;
  if (!real) refuse("RUNGATE_GH_REAL names no real gh, so the wrapper has nothing it may run");
  // stdin is read once, here: `--input -`, `--input /dev/stdin`, `-F query=@-`, `-F body=@/dev/stdin`.
  const wantsStdin = argv.some(a => /^(@?-|@?\/dev\/stdin)$/.test(a) || /=@?(-|\/dev\/stdin)$/.test(a));
  const stdinText = wantsStdin ? readFileSync(0, "utf-8") : undefined;
  const t = closeTarget(argv, process.env, stdinText);
  if (t.kind === "ambiguous") refuse(`cannot vet this close — ${t.reason}.`);
  if (t.kind === "one") {
    const repo = t.repo || process.env.GH_REPO;
    if (!repo) refuse(`cannot close #${t.issue} — the command names no repository, so the wrapper cannot tell which issue #${t.issue} is. Re-run it naming one: --repo owner/name.`);
    const d = await shipGateDecision(quoteArgv(argv), t.issue, repo, true);
    if (d.block) refuse(d.block);
    if (d.stderr) console.error(d.stderr);
  }
  const r = spawnSync(real!, argv, { stdio: [stdinText === undefined ? "inherit" : "pipe", "inherit", "inherit"], input: stdinText, env: process.env });
  process.exit(r.status ?? (r.signal ? 128 : 127));
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => refuse(`could not vet this close — ${redactSecrets(String(e?.message || e)).slice(0, 200)}`));
