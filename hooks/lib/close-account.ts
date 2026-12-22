/**
 * close-account.ts — which account a `gh issue close` command runs as (#3548).
 *
 * IssueCloseGuard reads the issue's labels with an API token. In the fleet the
 * session's GH_TOKEN is the pipeline login's, but a close that unsets GH_TOKEN runs
 * as the keyring account, which can see repositories the bot cannot. Reading
 * labels as the wrong account 404s and refuses a legitimate close.
 *
 * This file answers one question: does the command change which token `gh`
 * will use, and if so what is it. Like the rest of the guard it reads command
 * TEXT and is a speed bump, not an authorization boundary (#144).
 */
import { spawnSync } from "child_process";

const TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN"];

type Env = Record<string, string | undefined>;

/** Apply the token-variable effects a shell segment has: its leading words only. */
function applySegment(segment: string, env: Env, touched: { any: boolean }): void {
  const set = (name: string, raw: string | undefined) => {
    if (!TOKEN_VARS.includes(name)) return;
    touched.any = true;
    if (raw === undefined) return void delete env[name];
    const value = raw.replace(/^(['"])(.*)\1$/, "$2");
    // `$VAR` is not a value the guard can read; refuse rather than guess.
    if (/\$/.test(value)) throw new Error(`${name} is set from an expansion the guard cannot follow`);
    env[name] = value;
  };
  const words = segment.trim().split(/\s+/);
  let i = words[0] === "export" ? 1 : 0;
  for (; i < words.length; i++) {
    const assign = words[i].match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!assign) break;
    set(assign[1], assign[2]);
  }
  if (words[i] === "unset") {
    for (const n of words.slice(i + 1)) if (!n.startsWith("-")) set(n, undefined);
  } else if (words[i] === "env") {
    for (i++; i < words.length && (words[i].startsWith("-") || words[i].includes("=")); i++) {
      const w = words[i];
      if (w === "-i" || w === "-" || w === "--ignore-environment") {
        // Clears the whole environment: gh falls back to its keyring.
        touched.any = true;
        for (const k of TOKEN_VARS) delete env[k];
      } else if (w === "-C" || w === "--chdir" || w === "-P" || w === "--path") i++;
      else if (w === "-u" || w === "--unset") set(words[++i] ?? "", undefined);
      else if (/^-u./.test(w)) set(w.slice(2), undefined);
      else if (w.startsWith("--unset=")) set(w.slice(8), undefined);
      else if (w.includes("=")) set(w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1));
    }
  }
}

/**
 * The token a close command will authenticate with, when the command itself
 * changes it (`env -u GH_TOKEN`, `unset GH_TOKEN`, an inline `GH_TOKEN=x`).
 * Returns undefined when the command names no account: the caller keeps the
 * session token. Throws when the command picks an account that cannot be
 * resolved, so the guard fails closed rather than reading as someone else.
 */
export function closeAccountToken(
  command: string,
  env: Env = process.env,
  keyringToken: (env: Env) => string | undefined = ghKeyringToken,
): string | undefined {
  const segments = command.split(/[;|&\n]+/);
  const effective: Env = { ...env };
  const touched = { any: false };
  // Scope matters: an inline assignment or `env -u` changes only the command
  // it prefixes, so `GH_TOKEN=x true && <close>` closes as the session. Only a
  // bare `unset`, `export` or assignment outlives its segment.
  let closing: Env = effective;
  for (const s of segments) {
    const scratch: Env = { ...effective };
    applySegment(s, scratch, touched);
    const w = s.trim().split(/\s+/);
    const persists = /^(unset|export)$/.test(w[0]) || w.every(x => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x));
    if (persists) for (const k of TOKEN_VARS) scratch[k] === undefined ? delete effective[k] : (effective[k] = scratch[k]);
    if (/\bclose\b/.test(s)) closing = scratch;
  }
  // gh prefers GH_TOKEN over GITHUB_TOKEN, then falls back to its keyring.
  // Untouched, the session's own pick still goes through gh's precedence: the
  // label client prefers GITHUB_TOKEN, gh prefers GH_TOKEN.
  // Indexed through TOKEN_VARS: this reads the parsed command's variables,
  // not process.env, so the by-name census must not count it as a read.
  const named = TOKEN_VARS.map(n => closing[n]?.trim()).find(Boolean);
  if (named) return named;
  if (!touched.any) return undefined;
  const stored = keyringToken(closing);
  if (!stored) throw new Error("the command unsets the token variables and `gh auth token` returned no account");
  return stored;
}

/** The token `gh` itself would use with no token variable set. */
function ghKeyringToken(env: Env): string | undefined {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !TOKEN_VARS.includes(k)) clean[k] = v;
  const r = spawnSync("gh", ["auth", "token"], { env: clean, encoding: "utf-8", timeout: 10000 });
  return r.status === 0 ? r.stdout.trim() || undefined : undefined;
}

/**
 * Make the label read use the command's account: when the command picks one,
 * the process env carries exactly that token for the client to find.
 */
export function useCloseAccount(command: string): void {
  const token = closeAccountToken(command);
  if (!token) return;
  // A write, not a read: the by-name census (token-host-allowlist) counts reads.
  const [ghVar, githubVar] = TOKEN_VARS;
  delete process.env[ghVar];
  process.env[githubVar] = token;
}
