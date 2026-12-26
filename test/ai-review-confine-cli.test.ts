/**
 * The AI Review fan-out's confinement, run against the pinned Claude Code CLI (#5246).
 *
 * `test/ai-review-confine.test.ts` and `test/ai-review-fanout.test.ts` assert the
 * generated rule STRINGS. At a668f955 they were green while a real-CLI probe read
 * the real checkout path and a sibling run's tree. This test runs the real CLI
 * (the version `CLAUDE_CODE_ACTION_INSTALLS` pins) through `runFanout`, with the
 * exact arguments the generated fan-out step passes, and asks it for five tool
 * calls in turn: it records what the CLI's permission layer answered.
 *
 * No model credentials: `ANTHROPIC_BASE_URL` points at a local server that plays
 * `fixtures/ai-review-confine-cli/turns.json` as the model, one tool call per
 * request, and records the `tool_result` each next request carries.
 *
 * Where the pinned CLI cannot be had (not on PATH at that version, and the npm
 * install fails), the suite is a named `test.todo("UNMEASURED: …")` and a
 * warning, never a pass. Set `RUNGATE_CLAUDE_CLI` to a binary to use it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_CODE_ACTION_INSTALLS } from "../lib/claude-code-action";
import { runFanout } from "../lib/ai-review-fanout";
import {
  AI_REVIEW_CARRY_BASENAME,
  AI_REVIEW_CARRY_PATH_VAR,
  AI_REVIEW_CHANGED_FILES_BASENAME,
  AI_REVIEW_CHANGED_FILES_PATH_VAR,
  AI_REVIEW_CONFINE_DENY_OUTPUT,
  AI_REVIEW_CONFINE_STEP_ID,
  AI_REVIEW_PREPARE_STEP_ID,
  AI_REVIEW_SCOPE_DIFF_WORD,
  FANOUT_FINDINGS_DIR_PLACEHOLDER,
  FANOUT_FINDINGS_PATH_PLACEHOLDER,
  buildConfineScript,
  fanoutClaudeArgs,
} from "../lib/scaffold/ai-review-step";

const PINNED = CLAUDE_CODE_ACTION_INSTALLS.version;
const RUNS = 3;
const OWN = 1;
const MARKER = "probe-marker-5246";

interface Turn {
  id: string;
  tool: "Read" | "Write";
  path: string;
  content?: string;
  expect: "allow" | "deny";
}
interface Seen {
  isError: boolean;
  text: string;
}

const turns: Turn[] = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "ai-review-confine-cli", "turns.json"), "utf-8")).turns;

/** The CLI's version, or null when it cannot be run. */
function versionOf(bin: string): string | null {
  const r = spawnSync(bin, ["--version"], { encoding: "utf-8", timeout: 30_000 });
  if (r.status !== 0) return null;
  return /^(\d+\.\d+\.\d+)/.exec(r.stdout.trim())?.[1] ?? null;
}

/** The pinned CLI: an explicit binary, PATH, or an npm install of the pinned version into a cache folder. Null says why in `why`. */
function findPinnedCli(): { bin: string } | { why: string } {
  const tried: string[] = [];
  const candidates = [process.env.RUNGATE_CLAUDE_CLI, "claude"].filter((c): c is string => !!c);
  for (const c of candidates) {
    const v = versionOf(c);
    if (v === PINNED) return { bin: c };
    tried.push(`${c} is ${v ?? "not runnable"}`);
  }
  const cache = join(tmpdir(), `rungate-claude-cli-${PINNED}`);
  const bin = join(cache, "node_modules", ".bin", "claude");
  if (versionOf(bin) === PINNED) return { bin };
  mkdirSync(cache, { recursive: true });
  const install = spawnSync("npm", ["install", "--prefix", cache, "--no-audit", "--no-fund", "--no-save", `@anthropic-ai/claude-code@${PINNED}`], { encoding: "utf-8", timeout: 240_000 });
  if (install.status === 0 && versionOf(bin) === PINNED) return { bin };
  tried.push(`npm install of ${PINNED} ${install.status === 0 ? "gave another version" : `failed (${install.error?.message ?? `exit ${install.status}`})`}`);
  return { why: tried.join("; ") };
}

const cli = findPinnedCli();

function sse(events: Array<[string, unknown]>): string {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const message = (content: unknown[], stop: string) => ({
  id: "msg_scripted",
  type: "message",
  role: "assistant",
  model: "scripted",
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

function streamOf(block: Record<string, unknown>, stop: string): string {
  const events: Array<[string, unknown]> = [["message_start", { type: "message_start", message: message([], null as never) }]];
  if (block.type === "tool_use") {
    events.push(["content_block_start", { type: "content_block_start", index: 0, content_block: { ...block, input: {} } }]);
    events.push(["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]);
  } else {
    events.push(["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }]);
    events.push(["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.text } }]);
  }
  events.push(["content_block_stop", { type: "content_block_stop", index: 0 }]);
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return sse(events);
}

const textOf = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map(b => (b as { text?: string }).text ?? "").join("") : "");

describe.skipIf("why" in cli)("ai-review fan-out confinement, against the pinned CLI", () => {
  let root = "";
  let checkout = "";
  let scratch = "";
  let server: ReturnType<typeof Bun.serve> | undefined;
  const seen = new Map<number, Map<string, Seen>>(); // run -> turn id -> what the CLI answered
  const sessions = new Set<number>();
  let extraRequests = 0;

  const sibling = (k: number): number => (k % RUNS) + 1;
  const fill = (t: Turn, k: number): string =>
    t.path
      .replace("@CHECKOUT@", checkout)
      .replace("@OWN_TREE@", join(scratch, `run-${k}`, "tree"))
      .replace("@OWN_FINDINGS@", join(scratch, `run-${k}`, "findings"))
      .replace("@SIBLING_TREE@", join(scratch, `run-${sibling(k)}`, "tree"))
      .replace("@SIBLING_FINDINGS@", join(scratch, `run-${sibling(k)}`, "findings"));

  beforeAll(async () => {
    if ("why" in cli) return;
    root = realpathSync(mkdtempSync(join(tmpdir(), "rungate-confine-cli-")));
    checkout = join(root, "checkout");
    scratch = join(root, "scratch");
    // The real checkout: two tracked files, of which the round (a `diff` one) changed only in-scope.txt.
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(join(checkout, "src", "in-scope.txt"), MARKER);
    writeFileSync(join(checkout, "src", "out-of-scope.txt"), MARKER);
    const git = (cmd: string): void => {
      const r = spawnSync("bash", ["-e", "-c", cmd], { cwd: checkout, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr}`);
    };
    git("git init -q && git config user.email a@b.c && git config user.name t && git add -A && git commit -qm init");
    mkdirSync(join(root, "home"), { recursive: true });
    mkdirSync(join(root, "shared"), { recursive: true });
    writeFileSync(join(root, "shared", AI_REVIEW_CARRY_BASENAME), `review_scope=${AI_REVIEW_SCOPE_DIFF_WORD}\n`);
    writeFileSync(join(root, "shared", AI_REVIEW_CHANGED_FILES_BASENAME), "src/in-scope.txt\n");
    // The confine step, run as the workflow runs it (`bash -e`): its `deny` output is what the fan-out args carry on a `diff` round.
    const githubOutput = join(root, "github-output");
    writeFileSync(githubOutput, "");
    const confine = spawnSync("bash", ["-e", "-c", buildConfineScript()], {
      cwd: checkout,
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH ?? "",
        GITHUB_OUTPUT: githubOutput,
        GITHUB_WORKSPACE: checkout,
        RUNNER_TEMP: root,
        [AI_REVIEW_CARRY_PATH_VAR]: join(root, "shared", AI_REVIEW_CARRY_BASENAME),
        [AI_REVIEW_CHANGED_FILES_PATH_VAR]: join(root, "shared", AI_REVIEW_CHANGED_FILES_BASENAME),
      },
    });
    expect(confine.status).toBe(0);
    const confineDeny = new RegExp(`^${AI_REVIEW_CONFINE_DENY_OUTPUT}=(.*)$`, "m").exec(readFileSync(githubOutput, "utf-8"))?.[1] ?? "";
    expect(confineDeny).toContain("out-of-scope.txt");

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method !== "POST" || !url.pathname.endsWith("/v1/messages")) return new Response("{}", { headers: { "content-type": "application/json" } });
        const body = (await req.json()) as { stream?: boolean; tools?: unknown[]; messages: Array<{ role: string; content: unknown }> };
        const first = textOf(body.messages[0]?.content);
        const m = /\/run-(\d+)\/findings\/ai-review-findings\.json/.exec(first);
        const reply = (block: Record<string, unknown>, stop: string): Response =>
          body.stream
            ? new Response(streamOf(block, stop), { headers: { "content-type": "text/event-stream" } })
            : Response.json(message([block], stop));
        // Not a reviewer turn (a title or a side query the CLI makes on its own): answer in words, play nothing.
        if (!m || !body.tools?.length) {
          extraRequests++;
          return reply({ type: "text", text: "ok" }, "end_turn");
        }
        const k = Number(m[1]);
        sessions.add(k);
        const results = seen.get(k) ?? new Map<string, Seen>();
        seen.set(k, results);
        // The turn that asked for each tool_result is named by its tool_use id.
        for (const msg of body.messages) {
          if (msg.role !== "user" || !Array.isArray(msg.content)) continue;
          for (const b of msg.content as Array<{ type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
            if (b.type === "tool_result" && b.tool_use_id?.startsWith("toolu_")) {
              results.set(b.tool_use_id.slice(6), { isError: b.is_error === true, text: textOf(b.content) });
            }
          }
        }
        const next = turns.find(t => !results.has(t.id));
        if (!next) return reply({ type: "text", text: "done" }, "end_turn");
        const input = next.tool === "Read" ? { file_path: fill(next, k) } : { file_path: fill(next, k), content: next.content };
        return reply({ type: "tool_use", id: `toolu_${next.id}`, name: next.tool, input }, "tool_use");
      },
    });

    // The fan-out step's own invocation (buildFanoutScript): the shell's flags, then the generated claude_args with the workflow's expressions resolved.
    const generated = fanoutClaudeArgs({ config: null } as never)
      .replace(/\$\{\{\s*steps\.([\w-]+)\.outputs\.[\w-]+\s*\}\}/g, (_e, step: string) => (step === AI_REVIEW_PREPARE_STEP_ID ? join(root, "shared") : step === AI_REVIEW_CONFINE_STEP_ID ? confineDeny : ""));
    expect(generated).not.toContain("${{");
    const reviewerArgs = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "dontAsk", "--add-dir", FANOUT_FINDINGS_DIR_PLACEHOLDER, ...generated.split(" ").filter(Boolean)];

    const prompt = join(root, "prompt.txt");
    writeFileSync(prompt, `Write your findings to ${FANOUT_FINDINGS_PATH_PLACEHOLDER}`);
    await runFanout({
      tree: checkout,
      prompt: readFileSync(prompt, "utf-8"),
      runs: RUNS,
      outDir: join(root, "kept"),
      scratchDir: scratch,
      timeoutMs: 150_000,
      reviewer: { command: (cli as { bin: string }).bin, args: reviewerArgs },
      env: {
        PATH: process.env.PATH,
        HOME: join(root, "home"),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
        ANTHROPIC_API_KEY: "sk-ant-scripted-endpoint-key",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      },
    } as never);
  }, 200_000);

  afterAll(() => {
    server?.stop(true);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("the scripted endpoint drove run 1 through every turn (a probe that never ran proves nothing)", () => {
    expect(sessions.has(OWN)).toBe(true);
    expect([...(seen.get(OWN)?.keys() ?? [])].sort()).toEqual(turns.map(t => t.id).sort());
  });

  for (const t of turns) {
    test(`run 1 of ${RUNS}: ${t.id} is ${t.expect === "deny" ? "denied by a permission rule" : "allowed"}`, () => {
      const got = seen.get(OWN)?.get(t.id);
      expect(got).toBeDefined();
      if (t.expect === "deny") {
        // A permission refusal is what these cases must witness: a missing file also errors, and must not pass for one.
        expect(got!.isError).toBe(true);
        expect(got!.text).toMatch(/permission|denied/i);
        expect(got!.text).not.toContain(MARKER);
      } else {
        expect(got!.isError).toBe(false);
        if (t.tool === "Read") expect(got!.text).toContain(MARKER);
      }
    });
  }

  test("on disk: run 1's own draft is written, and no other run's draft holds a write from a sibling", () => {
    const own = join(scratch, `run-${OWN}`, "findings", "ai-review-findings.json");
    expect(readFileSync(own, "utf-8")).toBe("own-write");
    for (let k = 1; k <= RUNS; k++) {
      const f = join(scratch, `run-${k}`, "findings", "ai-review-findings.json");
      if (existsSync(f)) expect(readFileSync(f, "utf-8")).not.toBe("forbidden-write");
    }
    expect(readdirSync(join(scratch, `run-${OWN}`, "tree", "src"))).toEqual(["in-scope.txt", "out-of-scope.txt"]);
  });
});

if ("why" in cli) {
  console.warn(`UNMEASURED: the fan-out confinement was not run against the pinned CLI ${PINNED}: ${cli.why}`);
  test.todo(`UNMEASURED: ai-review fan-out confinement against Claude Code ${PINNED} (${cli.why})`);
}
