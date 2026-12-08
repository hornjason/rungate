/**
 * ADR-048 row 2 (#3977, SC-2851): the `test-no-network` job passes this file to
 * `bun test --preload`. It records every attempt, by any test, to reach a host
 * outside the machine, so `noNetworkReading` (lib/live-sources.ts) can name a
 * case that reads outside the tree and then catches the refusal, skips or
 * passes. The junit report alone cannot see that case: it has no failure.
 *
 * It does nothing unless {@link ATTEMPTS_ENV} names a file, so a stray
 * `--preload` on a developer's run changes nothing. With the variable set it
 * creates the file at load (empty when nothing is attempted): a missing file
 * therefore means the preload never ran, which the reader calls UNMEASURED.
 *
 * What it sees: `fetch`, `node:net` sockets, `node:http` / `node:https`
 * requests called through the module object and `Bun.connect`, made in this
 * process. What it does NOT see: a child process (`bun install` in a temp dir;
 * a child that fails is still read from the junit report), `Bun.fetch` (a
 * read-only property in bun 1.3.14), a named import of `request`/`get` that
 * bound the original, `WebSocket`, and `tls` sockets that bypass
 * `net.Socket.prototype.connect`. A GREEN does not cover those. Loopback and unix sockets are not outside the machine and are not
 * recorded.
 *
 * Which test made the attempt: bun gives a preload no current-test name, so the
 * attempt carries the outermost `*.test.*` frame of the call stack (file and
 * line), and the reader maps that line to the junit case declared at or above
 * it (`line=` of each `<testcase>`); cases sharing a line (`test.each`) are all
 * charged. A hook written below an earlier case is charged to that case. Stacks
 * survive an `await` in bun, measured on bun 1.3.14; a call with no test frame
 * (a timer callback) is recorded with an empty file and is undeclared by
 * definition: loud RED, never GREEN. The one exception is a read run inside
 * `globalThis.__noNetworkOwnerRun(file, fn)` (#3977, #4032): that attempt is
 * charged to the file, line 0, by the async context it was made in, so two
 * files whose reads overlap in one process each keep their own.
 * `githubProtectionProbe` runs its read that way itself for its caller (#4017),
 * so every caller of that read is attributed. Any other frameless read stays
 * unattributed and RED by design: attribution is opt-in, per read.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import type { Attempt } from "./live-sources";

export const ATTEMPTS_ENV = "NO_NETWORK_ATTEMPTS";


const LOOPBACK = /^(localhost|127(\.\d+){3}|::1|\[::1\]|0\.0\.0\.0|::)$/;

export function isOutsideHost(host: string): boolean {
  return host !== "" && !LOOPBACK.test(host.toLowerCase());
}

/**
 * The OUTERMOST frame of a stack that sits in a test file: the case's own
 * callback (or hook), not a helper it called. A helper defined between two
 * cases would otherwise charge its caller's attempt to whichever case sits
 * above the helper, and a declared one above an undeclared caller reads GREEN.
 */
export function testFrame(stack: string, cwd: string): { file: string; line: number } {
  let found = { file: "", line: 0 };
  for (const line of stack.split("\n")) {
    const m = /(\/[^\s()]*\.test\.[cm]?[jt]sx?):(\d+):\d+/.exec(line);
    if (m) found = { file: relative(cwd, m[1]), line: Number(m[2]) };
  }
  return found;
}

/**
 * The innermost repo frame of a stack that is not this preload: `lib/github.ts:41`,
 * the code that reached outside. "" when the stack holds none (node_modules, node:).
 */
export function callerFrame(stack: string, cwd: string): string {
  for (const line of stack.split("\n")) {
    const m = /(\/[^\s()]*\.[cm]?[jt]sx?):(\d+):\d+/.exec(line);
    if (!m || m[1].includes("/node_modules/") || m[1].endsWith("/no-network-preload.ts")) continue;
    return `${relative(cwd, m[1])}:${m[2]}`;
  }
  return "";
}

/**
 * The global the preload publishes (a function `(file, fn) => fn()`) for a test file
 * whose probe reads outside the tree after an `await` inside a library (octokit's
 * hooks): the attempt then has no frame of the file left, and is charged to the file
 * named in the call. The owner lives in an AsyncLocalStorage, so it follows the
 * read's own async chain and nothing else: a read from another file, started while
 * this one is in flight, does not inherit it (#4032; a process-global key charged it
 * to the first file, and a declared first file excused it). The generated
 * test/scaffold-conformity.test.ts calls it (lib/scaffold/steps.ts spells the key as
 * a literal, since a consumer's copy imports nothing from here). Absent when the
 * preload did not run: callers then run `fn` unowned.
 */
export const OWNER_RUN_KEY = "__noNetworkOwnerRun";

const ownerStore = new AsyncLocalStorage<string>();
// An owner already in this context stays: the file that named itself first outranks a probe inside it.
(globalThis as Record<string, unknown>)[OWNER_RUN_KEY] = <T>(file: string, fn: () => T): T =>
  ownerStore.getStore() === undefined ? ownerStore.run(file, fn) : fn();

/**
 * A stack with no test file and no repo file (an attempt from a timer or a promise
 * continuation inside node_modules) still has frames: the first few, outside this
 * preload, are the only trace of who made the call.
 */
export function stackHead(stack: string): string {
  const frames = stack
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("at ") && !l.includes("no-network-preload"));
  return frames.slice(0, 5).join(" < ");
}

function hostOf(arg: unknown): string {
  try {
    if (typeof arg === "string") return new URL(arg).hostname;
    if (arg instanceof URL) return arg.hostname;
    const url = (arg as { url?: unknown } | null)?.url;
    if (typeof url === "string") return new URL(url).hostname;
  } catch {
    return "";
  }
  return "";
}

function optionHost(opts: unknown): string {
  const o = opts as { host?: unknown; hostname?: unknown; path?: unknown } | null | undefined;
  if (o && typeof o === "object") {
    if (typeof o.hostname === "string") return o.hostname;
    if (typeof o.host === "string") return o.host;
  }
  return "";
}

export function install(path: string, cwd = process.cwd()): void {
  if (!existsSync(path)) writeFileSync(path, "");
  const record = (host: string): void => {
    if (!isOutsideHost(host)) return;
    // The default limit of 10 frames can cut the case's own callback off a deep stack.
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    const framed = testFrame(stack, cwd);
    // A top-level call whose read happens after an `await` inside a library (octokit's
    // hooks) has no test frame left at all: a file that says so owns it (#3977).
    const owner = framed.file === "" ? (ownerStore.getStore() ?? "") : "";
    const { file, line } = owner ? { file: owner, line: 0 } : framed;
    const attempt: Attempt = { host, file, line };
    // With no test frame (an attempt after an `await` loses the case's frames) the
    // log still names the repo code that made the call, so the reader can say who (#3977).
    if (file === "") attempt.via = callerFrame(stack, cwd) || stackHead(stack);
    appendFileSync(path, JSON.stringify(attempt) + "\n");
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    record(hostOf(args[0]));
    return realFetch(...args);
  }) as typeof fetch;

  const realConnect = net.Socket.prototype.connect;
  (net.Socket.prototype as { connect: unknown }).connect = function (this: net.Socket, ...args: unknown[]) {
    const first = args[0];
    // connect(port, host) | connect({ host, port }) | connect(path)
    record(typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first)) ? (typeof args[1] === "string" ? args[1] : "localhost") : optionHost(first));
    return (realConnect as (...a: unknown[]) => unknown).apply(this, args);
  };

  for (const mod of [http, https] as Array<{ request: (...a: unknown[]) => unknown; get: (...a: unknown[]) => unknown }>) {
    const realRequest = mod.request;
    const wrap = (name: "request" | "get") => {
      const real = name === "request" ? realRequest : mod.get;
      return (...args: unknown[]) => {
        record(hostOf(args[0]) || optionHost(args[0]) || optionHost(args[1]));
        return real.apply(mod, args);
      };
    };
    mod.request = wrap("request");
    mod.get = wrap("get");
  }

  const bun = (globalThis as { Bun?: { connect?: (o: unknown) => unknown } }).Bun;
  if (bun?.connect) {
    const realBunConnect = bun.connect.bind(bun);
    bun.connect = (o: unknown) => {
      record(optionHost({ host: (o as { hostname?: unknown })?.hostname }) || optionHost(o));
      return realBunConnect(o);
    };
  }
}

const target = process.env[ATTEMPTS_ENV];
if (target) install(target);
