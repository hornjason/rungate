/**
 * Which AI model ids the tree pins, and what each provider's own list says
 * about each (#3116; SC-2825; ADR-031 decision 6).
 *
 * ## What is read
 *
 * | Provider | List | Credential |
 * |---|---|---|
 * | Gemini | Vertex `GET /v1beta1/publishers/google/models` | `GOOGLE_OAUTH_ACCESS_TOKEN`, or `GOOGLE_APPLICATION_CREDENTIALS` and `gcloud` |
 * | Claude | Anthropic API `GET /v1/models` when `ANTHROPIC_API_KEY` is set, else Vertex `publishers/anthropic` | the same |
 *
 * The Anthropic list carries `lifecycle`, `deprecated_at` and `retires_at`, so
 * only it can say DEPRECATED or RETIRED. A Vertex list says listed or not: a
 * retired model is simply absent there.
 *
 * ## Absence is UNMEASURED, per provider
 *
 * A provider whose credential this run lacks reads UNMEASURED for that
 * provider's ids only. The other provider is still read. The whole reading is
 * MEASURED only when every provider that has a pinned id was read, because a
 * list of "listed" ids completed by the provider that happened to work would
 * be the Silent Default Substitution `.claude/rules/config-access.md` names.
 * A provider with no pinned id is not read and is not UNMEASURED: there is
 * nothing to look up.
 *
 * ## WHAT THIS DOES NOT COVER
 *
 * - **Whether a model is enabled in the project that calls it.** Neither
 *   Vertex list reports that (ADR-031 decision 6).
 * - **"Newer in its family" is derived from the id**: the tier word
 *   (`pro`, `flash`, `sonnet`, ...) and the numeric parts of the name. An id
 *   that does not parse is judged on listing alone, never on family.
 * - **The request shapes are written from the provider references, not
 *   exercised live** (no credential in the run that wrote this). Injected
 *   lists (`ModelPinsInput.lists`) are what the tests use.
 * - **Markdown is not scanned.** A prose mention is not a pin.
 */

import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

export type Provider = "gemini" | "claude";

export interface ModelSite {
  file: string;
  line: number;
}

export interface ModelPin {
  id: string;
  provider: Provider;
  sites: ModelSite[];
}

export interface ListedModel {
  id: string;
  /** Anthropic API only: `active`, `deprecated` or `retired`. */
  lifecycle?: string;
  deprecatedAt?: string;
  retiresAt?: string;
}

export type ProviderList =
  | { reading: "MEASURED"; /** Which list this was, for the report. */ path: string; models: ListedModel[] }
  | { reading: "UNMEASURED"; reason: string };

export type PinStatus = "LISTED" | "NEWER_AVAILABLE" | "DEPRECATED" | "RETIRED" | "NOT_LISTED" | "UNMEASURED";

export interface ReadPin extends ModelPin {
  status: PinStatus;
  detail: string;
  /** Listed models of the same family with a later version. */
  newer: string[];
}

export interface ModelPinsReading {
  reading: "MEASURED" | "UNMEASURED";
  unmeasuredReasons: string[];
  providers: Partial<Record<Provider, { reading: "MEASURED" | "UNMEASURED"; path?: string; reason?: string }>>;
  pins: ReadPin[];
}

export interface ModelPinsInput {
  projectRoot: string;
  /** Defaults to `process.env`. Explicit so a test is not at the mercy of this machine. */
  env?: Record<string, string | undefined>;
  /** Lists already read, per provider. A provider present here is not fetched. */
  lists?: Partial<Record<Provider, ProviderList>>;
}

// ── Finding the ids ──────────────────────────────────────────────────────

const ID_RE = /\b(?:gemini-\d[\w.-]*|claude-(?:haiku|sonnet|opus|\d{1,2}(?:-\d{1,2})?-(?:haiku|sonnet|opus))[\w.-]*)(?:@[\w.-]+)?/g;

function providerOf(id: string): Provider {
  return id.startsWith("gemini-") ? "gemini" : "claude";
}

/** The ids in a text, in order of appearance, each with its 1-based line. */
export function extractModelIds(text: string): Array<{ id: string; line: number }> {
  const out: Array<{ id: string; line: number }> = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(ID_RE)) {
      // A Vertex snapshot suffix is dropped before comparing; so is trailing punctuation.
      // A Vertex `@YYYYMMDD` snapshot is the dated id; any other `@` suffix (`@latest`) is dropped.
      const id = m[0].replace(/@(\d{8})$/, "-$1").replace(/@.*$/, "").replace(/\.(?:[a-z]{1,5})$/i, "").replace(/[-._]+$/, "");
      out.push({ id, line: i + 1 });
    }
  }
  return out;
}

const SKIP_FILE = /(\.md$|\.lock$|\.lockb$|(^|\/)bun\.lock$|\.(png|jpe?g|gif|ico|pdf|zip|gz|woff2?)$)/i;
const MAX_FILE_BYTES = 1_000_000;

/** Every id a tracked, non-markdown text file pins, with each site. */
export function findModelPins(projectRoot: string, skipped: string[] = []): ModelPin[] {
  const ls = spawnSync("git", ["ls-files", "-z"], { cwd: projectRoot, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  if (ls.status !== 0) throw new Error(`git ls-files failed in ${projectRoot}: ${String(ls.stderr).trim()}`);
  const byId = new Map<string, ModelPin>();
  for (const file of String(ls.stdout).split("\0").filter(Boolean)) {
    if (SKIP_FILE.test(file)) continue;
    let text: string;
    try {
      const buf = readFileSync(join(projectRoot, file));
      if (buf.length > MAX_FILE_BYTES || buf.includes(0)) {
        skipped.push(file);
        continue;
      }
      text = buf.toString("utf-8");
    } catch (e) {
      // A tracked path that is not on disk (deleted, not yet committed) pins nothing;
      // any other failure (a submodule directory, EACCES) is a file we could not read.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") skipped.push(file);
      continue;
    }
    for (const { id, line } of extractModelIds(text)) {
      const pin = byId.get(id) ?? { id, provider: providerOf(id), sites: [] };
      pin.sites.push({ file, line });
      byId.set(id, pin);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ── Comparing against a list ─────────────────────────────────────────────

/** `claude-sonnet-4-5-20250929` and `claude-sonnet-4-5` are one model to a reader. */
function normalise(id: string): string {
  return id.replace(/@.*$/, "").replace(/-\d{8}$/, "");
}

function parseFamily(id: string): { family: string; version: number[] } | null {
  const g = /^gemini-(\d+(?:\.\d+)*)-(flash-lite|flash|pro|ultra|nano)(?:-(?:\d{3}|preview[\w-]*|exp[\w-]*|latest))?$/.exec(id);
  if (g) return { family: `gemini:${g[2]}`, version: g[1].split(".").map(Number) };
  if (!id.startsWith("claude-")) return null;
  const tokens = id.split("-").slice(1);
  const tier = tokens.find((t) => t === "haiku" || t === "sonnet" || t === "opus");
  if (!tier) return null;
  const version = tokens.filter((t) => /^\d{1,2}$/.test(t)).map(Number);
  return { family: `claude:${tier}`, version };
}

function laterThan(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}

/** Of several snapshots of one model, the active one speaks for an undated pin, whatever the list's order. */
function preferActive(ms: ListedModel[]): ListedModel | undefined {
  // With none active, the newest snapshot (the greatest id) speaks, not the first the provider listed.
  return ms.find((m) => (!m.lifecycle || m.lifecycle === "active") && !m.deprecatedAt) ?? [...ms].sort((a, b) => b.id.localeCompare(a.id))[0];
}

function classify(pin: ModelPin, list: Extract<ProviderList, { reading: "MEASURED" }>): ReadPin {
  const norm = normalise(pin.id);
  // A pinned alias matches a listed `-001` style version of itself.
  // A dated pin is that snapshot only; an undated one may stand for any snapshot or `-001` version.
  const dated = /-\d{8}$/.test(pin.id);
  const bare = (id: string) => id.replace(/@(\d{8})$/, "-$1").replace(/@.*$/, "");
  const aliasOf = (id: string) => id.startsWith(`${norm}-`) && /^\d{3}$/.test(id.slice(norm.length + 1));
  const found =
    list.models.find((m) => bare(m.id) === pin.id) ??
    (dated ? undefined : preferActive(list.models.filter((m) => normalise(m.id) === norm))) ??
    (dated ? undefined : preferActive(list.models.filter((m) => aliasOf(normalise(m.id)))));
  if (!found) return { ...pin, status: "NOT_LISTED", detail: `not in ${list.path}`, newer: [] };
  const mine = parseFamily(norm);
  const newer = mine
    ? [...new Set(list.models.filter((m) => !m.lifecycle || m.lifecycle === "active").filter((m) => !m.deprecatedAt).map((m) => normalise(m.id)))].filter((id) => {
        const f = parseFamily(id);
        return f !== null && f.family === mine.family && laterThan(f.version, mine.version);
      })
    : [];
  const beside = newer.length > 0 ? `; newer in its family: ${newer.join(", ")}` : "";
  if (found.lifecycle === "retired") {
    return { ...pin, status: "RETIRED", detail: `retired${found.retiresAt ? ` ${found.retiresAt}` : ""}${beside} (${list.path})`, newer };
  }
  if (found.lifecycle === "deprecated" || found.deprecatedAt) {
    const when = found.retiresAt ? `, retires ${found.retiresAt}` : "";
    return { ...pin, status: "DEPRECATED", detail: `deprecated${when}${beside} (${list.path})`, newer };
  }
  return newer.length > 0
    ? { ...pin, status: "NEWER_AVAILABLE", detail: `listed; newer in its family: ${newer.join(", ")} (${list.path})`, newer }
    : { ...pin, status: "LISTED", detail: `listed (${list.path})`, newer: [] };
}

// ── Reading the lists ────────────────────────────────────────────────────

type Env = Record<string, string | undefined>;

function httpGetJson(url: string, headers: string[]): { ok: true; json: any } | { ok: false; reason: string } {
  // Headers go in on stdin (`-H @-`) so a token is never on a command line `ps` can read.
  const r = spawnSync("curl", ["-sS", "--max-time", "30", "-w", "\n%{http_code}", "-H", "@-", url], {
    input: headers.join("\n") + "\n",
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) return { ok: false, reason: `curl exited ${r.status}: ${String(r.stderr).trim().slice(0, 200)}` };
  const out = String(r.stdout);
  const cut = out.lastIndexOf("\n");
  const code = out.slice(cut + 1).trim();
  if (code !== "200") return { ok: false, reason: `HTTP ${code} from ${url.split("?")[0]}` };
  try {
    const json = JSON.parse(out.slice(0, cut));
    if (json === null || typeof json !== "object") return { ok: false, reason: `non-object JSON from ${url.split("?")[0]}` };
    return { ok: true, json };
  } catch {
    return { ok: false, reason: `unparseable JSON from ${url.split("?")[0]}` };
  }
}

function vertexToken(env: Env): { token: string } | { reason: string } {
  if (env.GOOGLE_OAUTH_ACCESS_TOKEN) return { token: env.GOOGLE_OAUTH_ACCESS_TOKEN };
  if (!env.GOOGLE_APPLICATION_CREDENTIALS) {
    return { reason: "no Vertex credential: GOOGLE_OAUTH_ACCESS_TOKEN and GOOGLE_APPLICATION_CREDENTIALS are both unset" };
  }
  const r = spawnSync("gcloud", ["auth", "application-default", "print-access-token"], { encoding: "utf-8", env: env as NodeJS.ProcessEnv });
  const token = String(r.stdout ?? "").trim();
  return r.status === 0 && token ? { token } : { reason: `gcloud could not mint an access token from GOOGLE_APPLICATION_CREDENTIALS (exit ${r.status})` };
}

function readVertex(publisher: "google" | "anthropic", env: Env): ProviderList {
  const t = vertexToken(env);
  if ("reason" in t) return { reading: "UNMEASURED", reason: t.reason };
  const headers = [`Authorization: Bearer ${t.token}`];
  const project = env.GOOGLE_CLOUD_PROJECT ?? env.GCLOUD_PROJECT;
  if (project) headers.push(`x-goog-user-project: ${project}`);
  const models: ListedModel[] = [];
  let pageToken = "";
  for (let page = 0; page < 50; page++) {
    const q = `pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const r = httpGetJson(`https://aiplatform.googleapis.com/v1beta1/publishers/${publisher}/models?${q}`, headers);
    if (!r.ok) return { reading: "UNMEASURED", reason: r.reason };
    if (!Array.isArray(r.json.publisherModels) && !(models.length > 0 && r.json.publisherModels === undefined)) {
      return { reading: "UNMEASURED", reason: `Vertex publishers/${publisher} answered 200 with no publisherModels array` };
    }
    for (const m of r.json.publisherModels ?? []) {
      if (m === null || typeof m !== "object" || typeof m.name !== "string" || m.name === "") {
        return { reading: "UNMEASURED", reason: `Vertex publishers/${publisher} listed an element with no model name` };
      }
      models.push({ id: m.name.replace(/^publishers\/[^/]+\/models\//, "") });
    }
    pageToken = r.json.nextPageToken ?? "";
    if (!pageToken) {
      return models.length > 0
        ? { reading: "MEASURED", path: `Vertex publishers/${publisher}`, models }
        : { reading: "UNMEASURED", reason: `Vertex publishers/${publisher} listed no models` };
    }
  }
  return { reading: "UNMEASURED", reason: "Vertex list did not end within 50 pages" };
}

type GetJson = typeof httpGetJson;

/** `get` is injectable so a test can answer each page without a network. */
export function readAnthropic(key: string, get: GetJson = httpGetJson): ProviderList {
  const headers = [`x-api-key: ${key}`, "anthropic-version: 2023-06-01"];
  const models: ListedModel[] = [];
  let after = "";
  for (let page = 0; page < 50; page++) {
    const q = `limit=1000&lifecycle=active&lifecycle=deprecated&lifecycle=retired${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
    const r = get(`https://api.anthropic.com/v1/models?${q}`, headers);
    if (!r.ok) return { reading: "UNMEASURED", reason: r.reason };
    if (!Array.isArray(r.json.data)) return { reading: "UNMEASURED", reason: "Anthropic /v1/models answered 200 with no data array" };
    for (const m of r.json.data) {
      if (m === null || typeof m !== "object" || typeof m.id !== "string" || m.id === "") {
        return { reading: "UNMEASURED", reason: "Anthropic /v1/models listed an element with no id" };
      }
      models.push({ id: m.id, lifecycle: m.lifecycle, deprecatedAt: m.deprecated_at ?? undefined, retiresAt: m.retires_at ?? undefined });
    }
    if (typeof r.json.has_more !== "boolean") {
      return { reading: "UNMEASURED", reason: "Anthropic /v1/models answered 200 with no has_more flag, so the end of the list is unknown" };
    }
    if (!r.json.has_more) {
      return models.length > 0
        ? { reading: "MEASURED", path: "Anthropic API /v1/models", models }
        : { reading: "UNMEASURED", reason: "Anthropic /v1/models listed no models" };
    }
    after = String(r.json.last_id ?? "");
    if (!after) break;
  }
  return { reading: "UNMEASURED", reason: "Anthropic list did not end within 50 pages" };
}

function defaultList(provider: Provider, env: Env): ProviderList {
  if (provider === "gemini") return readVertex("google", env);
  if (env.ANTHROPIC_API_KEY) return readAnthropic(env.ANTHROPIC_API_KEY);
  const v = readVertex("anthropic", env);
  return v.reading === "MEASURED"
    ? v
    : { reading: "UNMEASURED", reason: `no Claude list readable: ANTHROPIC_API_KEY is unset, and ${v.reason}` };
}

/** Find the pins, read each provider that has one, and classify every pin. */
export function readModelPins(input: ModelPinsInput): ModelPinsReading {
  const env = input.env ?? process.env;
  let pins: ModelPin[];
  const skipped: string[] = [];
  try {
    pins = findModelPins(input.projectRoot, skipped);
  } catch (e) {
    const reason = `could not list the tree's files: ${(e as Error).message}`;
    return { reading: "UNMEASURED", unmeasuredReasons: [reason], providers: {}, pins: [] };
  }
  const providers: ModelPinsReading["providers"] = {};
  const unmeasuredReasons: string[] = [];
  const out: ReadPin[] = [];
  if (skipped.length > 0) {
    unmeasuredReasons.push(`${skipped.length} tracked file(s) over ${MAX_FILE_BYTES} bytes or binary were not read: ${skipped.slice(0, 5).join(", ")}`);
  }

  for (const provider of ["gemini", "claude"] as const) {
    const mine = pins.filter((p) => p.provider === provider);
    if (mine.length === 0) continue;
    let list: ProviderList;
    try {
      list = input.lists?.[provider] ?? defaultList(provider, env);
    } catch (e) {
      list = { reading: "UNMEASURED", reason: `reading the ${provider} list threw: ${(e as Error).message}` };
    }
    if (list.reading === "UNMEASURED") {
      providers[provider] = { reading: "UNMEASURED", reason: list.reason };
      unmeasuredReasons.push(`${provider}: ${list.reason}`);
      for (const p of mine) out.push({ ...p, status: "UNMEASURED", detail: list.reason, newer: [] });
      continue;
    }
    providers[provider] = { reading: "MEASURED", path: list.path };
    for (const p of mine) out.push(classify(p, list));
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return { reading: unmeasuredReasons.length > 0 ? "UNMEASURED" : "MEASURED", unmeasuredReasons, providers, pins: out };
}

/** The lines the CLI prints: one per id with its status, then its sites. */
export function formatModelPins(r: ModelPinsReading): string[] {
  const lines: string[] = [];
  for (const p of r.pins) {
    lines.push(`  ${p.id}  ${p.status} — ${p.detail}`);
    for (const s of p.sites) lines.push(`      ${s.file}:${s.line}`);
  }
  return lines;
}
