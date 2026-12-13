/**
 * #3447: `work-status` spent the issue-dependencies bucket — one unconditional
 * `blocked_by` read per issue per run, by two lanes — and for 20 minutes
 * neither lane could read Ready. Serves SUCCESS.md Claim 4 ("could not
 * measure" never reads as "nothing wrong").
 *
 * The reader takes an injected `send`, so a stub tracker drives it without
 * a network: the same function the script runs, not a copy of its decision.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  RateLimitSpent,
  ETAG_KEEP_DAYS,
  conditionalList,
  coreCallsLine,
  countsAsCoreCall,
  loadEtagCache,
  rateLimitReading,
  saveEtagCache,
} from "../lib/work-status";

const ROOT = join(import.meta.dir, "..");
const BASE = "https://api.github.com/repos/o/r/issues";

/** A stub tracker: each issue has a blocker list and an ETag; honours If-None-Match. */
function stubTracker(opts: { spent?: boolean } = {}) {
  const seen: { url: string; inm: string | null }[] = [];
  const send = async (url: string, headers: Record<string, string>): Promise<Response> => {
    const inm = headers["if-none-match"] ?? null;
    seen.push({ url, inm });
    if (opts.spent) {
      return new Response("{}", {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-resource": "core",
          "x-ratelimit-reset": "1796243760", // 2026-12-02T20:36:00Z
        },
      });
    }
    const etag = `"etag-${url}"`;
    if (inm === etag) return new Response(null, { status: 304, headers: { etag } });
    return new Response(JSON.stringify([{ number: 7, state: "open" }]), { status: 200, headers: { etag } });
  };
  return { send, seen };
}

describe("#3447: blocker reads are conditional", () => {
  test("the second run over an unchanged tracker sends If-None-Match on every read and counts 304s as unspent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-etag-"));
    try {
      const file = join(dir, "cache.json");
      const t = stubTracker();
      const urls = [1, 2, 3].map(n => `${BASE}/${n}/dependencies/blocked_by`);

      const first = loadEtagCache(file);
      const s1 = { fetched: 0, notModified: 0 };
      for (const u of urls) expect(await conditionalList(u, t.send, first, s1)).toEqual([{ number: 7, state: "open" }]);
      saveEtagCache(file, first);
      expect(s1).toEqual({ fetched: 3, notModified: 0 });
      expect(t.seen.every(r => r.inm === null), "a cold cache must not send a validator").toBe(true);

      t.seen.length = 0;
      const second = loadEtagCache(file); // a NEW process reads the disk, not memory
      const s2 = { fetched: 0, notModified: 0 };
      for (const u of urls) expect(await conditionalList(u, t.send, second, s2)).toEqual([{ number: 7, state: "open" }]);
      expect(t.seen.length).toBe(3);
      expect(t.seen.every(r => r.inm === `"etag-${r.url}"`), `missing If-None-Match: ${JSON.stringify(t.seen)}`).toBe(true);
      expect(s2).toEqual({ fetched: 0, notModified: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a changed issue is re-fetched and its new body replaces the cached one", async () => {
    const cache = loadEtagCache(null);
    const stats = { fetched: 0, notModified: 0 };
    const url = `${BASE}/9/dependencies/blocked_by`;
    cache.set(url, { etag: '"stale"', body: [{ number: 1, state: "open" }] });
    const t = stubTracker();
    const got = await conditionalList(url, t.send, cache, stats);
    expect(got).toEqual([{ number: 7, state: "open" }]);
    expect(stats.fetched).toBe(1);
    expect(cache.get(url)!.etag).toBe(`"etag-${url}"`);
  });

  test("a planted 403 with X-RateLimit-Remaining: 0 names the bucket, the endpoint and the reset time", async () => {
    const t = stubTracker({ spent: true });
    const url = `${BASE}/4/dependencies/blocked_by`;
    let err: unknown;
    try {
      await conditionalList(url, t.send, loadEtagCache(null), { fetched: 0, notModified: 0 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RateLimitSpent);
    const msg = (err as Error).message;
    expect(msg).toContain("core");
    expect(msg).toContain("/issues/4/dependencies/blocked_by");
    expect(msg).toContain("2026-12-02T20:36:00.000Z");
  });

  test("a 403 that is not a spent bucket is not called one", () => {
    expect(rateLimitReading(403, new Headers({ "x-ratelimit-remaining": "4000" }))).toBeNull();
    expect(rateLimitReading(403, new Headers())).toBeNull();
    expect(rateLimitReading(200, new Headers({ "x-ratelimit-remaining": "0" }))).toBeNull();
  });

  test("pages are followed, each page is conditional, and a 304 that carries a new Link is followed", async () => {
    const p1 = `${BASE}/5/dependencies/blocked_by?per_page=100`;
    const p2 = `${BASE}/5/dependencies/blocked_by?per_page=100&page=2`;
    const seen: { url: string; inm: string | null }[] = [];
    let grown = false;
    const send = async (url: string, headers: Record<string, string>): Promise<Response> => {
      const inm = headers["if-none-match"] ?? null;
      seen.push({ url, inm });
      if (url === p1) {
        if (inm === '"p1"') {
          return new Response(null, { status: 304, headers: grown ? { link: `<${p2}>; rel="next"` } : {} });
        }
        return new Response(JSON.stringify([{ number: 1, state: "open" }]), { status: 200, headers: { etag: '"p1"' } });
      }
      return new Response(JSON.stringify([{ number: 2, state: "open" }]), { status: 200, headers: { etag: '"p2"' } });
    };
    const cache = loadEtagCache(null);
    const stats = { fetched: 0, notModified: 0 };
    // Run 1: one page, no successor.
    expect((await conditionalList(p1, send, cache, stats)).map((b: any) => b.number)).toEqual([1]);
    // The first page grows a successor but its own body, and so its ETag, is unchanged.
    grown = true;
    expect((await conditionalList(p1, send, cache, stats)).map((b: any) => b.number)).toEqual([1, 2]);
    expect(stats).toEqual({ fetched: 2, notModified: 1 });
    expect(seen.map(r => r.inm)).toEqual([null, '"p1"', null]);
    // Run 3: both pages conditional, the cached next link followed.
    seen.length = 0;
    const again = await conditionalList(p1, send, cache, stats, (n, from) => (from === p1 ? n : "unreachable"));
    expect(again.map((b: any) => b.number)).toEqual([1, 2]);
    expect(seen.map(r => r.inm)).toEqual(['"p1"', '"p2"']);
  });

  test("a 304 with no Link on a full page that cached no successor is re-read unconditionally", async () => {
    const p1 = `${BASE}/6/comments?per_page=100`;
    const p2 = `${BASE}/6/comments?per_page=100&page=2`;
    const full = Array.from({ length: 100 }, (_, i) => ({ number: i + 1 }));
    let grown = false;
    const send = async (url: string, headers: Record<string, string>): Promise<Response> => {
      if (url === p2) return new Response(JSON.stringify([{ number: 101 }]), { status: 200, headers: { etag: '"p2"' } });
      if (headers["if-none-match"] === '"p1"') return new Response(null, { status: 304 }); // no Link, grown or not
      return new Response(JSON.stringify(full), {
        status: 200,
        headers: { etag: '"p1"', ...(grown ? { link: `<${p2}>; rel="next"` } : {}) },
      });
    };
    const cache = loadEtagCache(null);
    const stats = { fetched: 0, notModified: 0 };
    expect((await conditionalList(p1, send, cache, stats)).length).toBe(100);
    grown = true;
    expect((await conditionalList(p1, send, cache, stats)).length).toBe(101);
  });

  test("a successor seen on a 304 is written back, so a later 304 with no Link still reaches it", async () => {
    const p1 = `${BASE}/6/dependencies/blocked_by?per_page=100`;
    const p2 = `${p1}&page=2`;
    let link: string | null = null;
    const send = async (url: string, headers: Record<string, string>): Promise<Response> => {
      if (url === p2) return new Response(JSON.stringify([{ number: 2 }]), { status: 200, headers: { etag: '"p2"' } });
      if (headers["if-none-match"] === '"p1"') {
        return new Response(null, { status: 304, headers: link ? { link: `<${p2}>; rel="next"` } : {} });
      }
      return new Response(JSON.stringify([{ number: 1 }]), { status: 200, headers: { etag: '"p1"' } });
    };
    const cache = loadEtagCache(null);
    const stats = { fetched: 0, notModified: 0 };
    await conditionalList(p1, send, cache, stats);
    link = "yes";
    await conditionalList(p1, send, cache, stats);
    link = null; // a 304 need not repeat the Link
    expect((await conditionalList(p1, send, cache, stats)).map((b: any) => b.number)).toEqual([1, 2]);
  });

  test("a cache entry whose next is not a string or null is dropped, not trusted", () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-etag-"));
    try {
      const file = join(dir, "cache.json");
      writeFileSync(
        file,
        JSON.stringify({ a: { etag: '"x"', body: [], next: 0 }, b: { etag: '"y"', body: [], next: null } }),
      );
      expect([...loadEtagCache(file).keys()]).toEqual(["b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable cache file is an empty cache, never a crash or a stale answer", () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-etag-"));
    try {
      const file = join(dir, "cache.json");
      writeFileSync(file, "{not json");
      expect(readFileSync(file, "utf-8")).toBe("{not json");
      expect(loadEtagCache(file).size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the script reads blockers through conditionalList and lets a 304 through send()", () => {
    // scripts/work-status.ts runs network calls at module scope, so it cannot
    // be imported: a source assertion, stated as one.
    const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    expect(src).toMatch(/conditionalList\(\s*`https:\/\/api\.github\.com\/repos\/\$\{REPO\}\/issues\/\$\{i\.number\}\/dependencies\/blocked_by/);
    expect(src, "a 304 sits in the 3xx range send() treats as a redirect").toMatch(/status === 304/);
  });
});

/**
 * #3547: one run spent 544 core REST calls. The list reads (every issue, the
 * open PRs, a comment page per Ready issue) were unconditional, so a repeat
 * run over an unchanged tracker paid for them again. They now go through the
 * same conditional reader as the blockers, and the run's last line says how
 * many core calls it spent.
 */
describe("#3547: a repeat run spends almost no core calls, and says so", () => {
  test("only a non-304 answer from a REST endpoint counts as a core call", () => {
    const rest = "https://api.github.com/repos/o/r/issues?per_page=100";
    expect(countsAsCoreCall(rest, 200)).toBe(true);
    expect(countsAsCoreCall(rest, 404)).toBe(true);
    expect(countsAsCoreCall(rest, 304), "a 304 is uncounted by GitHub").toBe(false);
    expect(countsAsCoreCall("https://api.github.com/graphql", 200), "GraphQL has its own bucket").toBe(false);
  });

  test("the last line names the count in a fixed shape", () => {
    expect(coreCallsLine(0)).toBe("Core REST calls spent: 0");
    expect(coreCallsLine(57)).toBe("Core REST calls spent: 57");
  });

  test("40 pages read twice: the second pass counts 0 core calls", async () => {
    const etags = (u: string) => `"e-${u}"`;
    let spent = 0;
    const send = async (url: string, headers: Record<string, string>): Promise<Response> => {
      if (headers["if-none-match"] === etags(url)) return new Response(null, { status: 304 });
      if (countsAsCoreCall(url, 200)) spent++;
      const n = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? "1");
      const link = n < 40 ? `<${BASE}?per_page=100&page=${n + 1}>; rel="next"` : "";
      return new Response(JSON.stringify([{ number: n }]), { status: 200, headers: { etag: etags(url), ...(link ? { link } : {}) } });
    };
    const cache = loadEtagCache(null);
    const first = { fetched: 0, notModified: 0 };
    expect(await conditionalList(`${BASE}?per_page=100`, send, cache, first)).toHaveLength(40);
    expect(spent).toBe(40);
    spent = 0;
    const second = { fetched: 0, notModified: 0 };
    expect(await conditionalList(`${BASE}?per_page=100`, send, cache, second)).toHaveLength(40);
    expect(spent).toBe(0);
    expect(second).toEqual({ fetched: 0, notModified: 40 });
  });

  test("the script reads every list through conditionalList, counts in send(), and prints the line last", () => {
    const src = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");
    // restAll is the one list reader for issues, pulls and comments.
    const restAll = /async function restAll[\s\S]*?\n}\n/.exec(src)?.[0] ?? "";
    expect(restAll, "restAll must delegate to conditionalList").toMatch(/conditionalList\(/);
    expect(restAll, "restAll must not fetch unconditionally any more").not.toMatch(/await send\(url\)/);
    expect(src, "send() counts each response, and only there").toMatch(/countsAsCoreCall\(target, r\.status\)\) coreCalls\+\+/);
    expect(src, "blockers are read for open issues only").toMatch(/for \(const i of allIssues\.filter\(\(x: any\) => x\.state === "open"\)\)/);
    expect(src).toMatch(/coreCallsLine\(/);
    expect(src, "the line is printed from the exit handler so every exit ends on it").toMatch(/process\.on\("exit"/);
  });
});

// #4518: the cache keeps only pages a run reads, the every-issue list is read
// oldest first so a new issue moves one page, and a failed save is printed.
describe("#4518: the ETag cache stays small and a failed save is visible", () => {
  const SCRIPT = readFileSync(join(ROOT, "scripts", "work-status.ts"), "utf-8");

  /** The script's own every-issue statement, run against a fake restAll that records the path it was given. */
  async function runAllIssuesStatement(rows: any[]): Promise<{ path: string; issues: any[] }> {
    const stmt = /const allIssues = [\s\S]*?;\n/.exec(SCRIPT)?.[0] ?? "";
    expect(stmt, "the every-issue statement must be found in the script").toMatch(/restAll\(/);
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(stmt);
    let path = "";
    const restAll = async (p: string) => {
      path = p;
      return rows;
    };
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const issues = await new AsyncFunction("restAll", "REPO", `${js}\nreturn allIssues;`)(restAll, "o/r");
    return { path, issues };
  }

  /** A tracker that pages by `after=<last row of the previous page>`, as GitHub does, with a content ETag. */
  function cursorTracker(numbers: number[], perPage: number) {
    const sent: { url: string; status: number }[] = [];
    const send = async (url: string, headers: Record<string, string>): Promise<Response> => {
      const u = new URL(url);
      const asc = u.searchParams.get("direction") === "asc";
      const order = [...numbers].sort((a, b) => (asc ? a - b : b - a));
      const after = u.searchParams.get("after");
      const start = after === null ? 0 : order.indexOf(Number(after)) + 1;
      const page = order.slice(start, start + perPage);
      const etag = `"${page.join(",")}"`;
      const more = start + perPage < order.length;
      const link = more ? `<${u.origin}${u.pathname}?${[...u.searchParams].filter(([k]) => k !== "after").map(([k, v]) => `${k}=${v}`).join("&")}&after=${page[page.length - 1]}>; rel="next"` : "";
      const notModified = headers["if-none-match"] === etag;
      sent.push({ url, status: notModified ? 304 : 200 });
      if (notModified) return new Response(null, { status: 304, headers: { etag, ...(link ? { link } : {}) } });
      return new Response(JSON.stringify(page.map(number => ({ number }))), {
        status: 200,
        headers: { etag, ...(link ? { link } : {}) },
      });
    };
    return { send, sent, numbers };
  }

  async function readTwice(path: string) {
    const first = Array.from({ length: 9 }, (_, i) => i + 1);
    const tracker = cursorTracker(first, 2);
    const cache = loadEtagCache(null);
    const url = `https://api.github.com/${path}${path.includes("?") ? "&" : "?"}per_page=2`;
    await conditionalList(url, tracker.send, cache, { fetched: 0, notModified: 0 });
    const keysBefore = new Set(cache.keys());
    tracker.numbers.push(10); // one new issue
    tracker.sent.length = 0;
    const stats = { fetched: 0, notModified: 0 };
    await conditionalList(url, tracker.send, cache, stats);
    const newKeys = [...cache.keys()].filter(k => !keysBefore.has(k));
    return { stats, newKeys };
  }

  test("the script's every-issue path re-reads 1 page and gets 4 x 304 across one new issue, with no new cache key", async () => {
    const { path } = await runAllIssuesStatement([]);
    const { stats, newKeys } = await readTwice(path);
    expect(stats).toEqual({ fetched: 1, notModified: 4 });
    expect(newKeys).toEqual([]);
  });

  test("control: read newest first, the same new issue gives 5 fetched, 0 x 304 and 4 new keys", async () => {
    const { stats, newKeys } = await readTwice("repos/o/r/issues?state=all");
    expect(stats).toEqual({ fetched: 5, notModified: 0 });
    expect(newKeys).toHaveLength(4);
  });

  test("the rows are sorted back newest first, pull requests dropped", async () => {
    const { issues } = await runAllIssuesStatement([
      { number: 1 },
      { number: 2, pull_request: {} },
      { number: 3 },
      { number: 9 },
    ]);
    expect(issues.map((i: any) => i.number)).toEqual([9, 3, 1]);
  });

  test("every read stamps seen, and a save leaves out unstamped and expired entries", async () => {
    const T = `${BASE}/1/dependencies/blocked_by`;
    const t = stubTracker();
    const cache = loadEtagCache(null);
    const stats = { fetched: 0, notModified: 0 };
    const before = Date.now();
    await conditionalList(T, t.send, cache, stats); // a 200
    expect(cache.get(T)!.seen).toBeGreaterThanOrEqual(before);
    cache.get(T)!.seen = 1;
    await conditionalList(T, t.send, cache, stats); // a 304
    expect(stats.notModified).toBe(1);
    expect(cache.get(T)!.seen).toBeGreaterThanOrEqual(before);

    const now = Date.now();
    const day = 86_400_000;
    const body = [{ number: 7 }];
    const mk = (seen?: number) => ({ etag: '"x"', body, ...(seen === undefined ? {} : { seen }) });
    const big = loadEtagCache(null);
    big.set("fresh", mk(now));
    big.set("edge", mk(now - ETAG_KEEP_DAYS * day + 1000));
    big.set("expired", mk(now - ETAG_KEEP_DAYS * day - 1000));
    big.set("unstamped", mk());
    const dir = mkdtempSync(join(tmpdir(), "ws-etag-seen-"));
    try {
      const file = join(dir, "cache.json");
      expect(saveEtagCache(file, big, now)).toBeNull();
      expect(Object.keys(JSON.parse(readFileSync(file, "utf-8"))).sort()).toEqual(["edge", "fresh"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unwritable path returns a reason, and both save sites print it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-etag-bad-"));
    try {
      const blocker = join(dir, "a-file");
      writeFileSync(blocker, "x");
      const cache = loadEtagCache(null);
      cache.set("k", { etag: '"x"', body: [], seen: Date.now() });
      const reason = saveEtagCache(join(blocker, "sub", "cache.json"), cache);
      expect(typeof reason).toBe("string");
      expect(reason!.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The script's own helper, run: a reason is printed on stderr, a null one prints nothing,
    // and a run that fetched nothing neither saves nor prints.
    const fn = /function saveCache\(\): void \{[\s\S]*?\n\}\n/.exec(SCRIPT)?.[0] ?? "";
    expect(fn, "saveCache must be found in the script").not.toBe("");
    const run = (saved: string | null, fetched: number) => {
      const written: [number, string][] = [];
      let saves = 0;
      new Function(
        "listReads", "blockerReads", "saveEtagCache", "etagFile", "etagCache", "writeSync",
        `${new Bun.Transpiler({ loader: "ts" }).transformSync(fn)}\nsaveCache();`,
      )(
        { fetched, notModified: 0 }, { fetched: 0, notModified: 0 },
        () => { saves++; return saved; }, "f", new Map(), (fd: number, s: string) => written.push([fd, s]),
      );
      return { written, saves };
    };
    expect(run("Out of memory", 3)).toEqual({
      written: [[2, "ETag cache not written, so the next run reads in full: Out of memory\n"]],
      saves: 1,
    });
    expect(run(null, 3)).toEqual({ written: [], saves: 1 });
    expect(run("Out of memory", 0)).toEqual({ written: [], saves: 0 });
    // One helper prints it; the exit handler and the blocker-read `finally` both call it.
    expect(SCRIPT.match(/saveEtagCache\(/g)?.length, "saveEtagCache is called from one place").toBe(1);
    expect(SCRIPT.match(/(?<!function )\bsaveCache\(\)/g)?.length, "the exit handler and the finally both go through saveCache()").toBe(2);
    expect(SCRIPT).toMatch(/ETag cache not written, so the next run reads in full: \$\{/);
    const exitBody = /process\.on\("exit"[\s\S]*?\n\}\);/.exec(SCRIPT)?.[0] ?? "";
    expect(exitBody.indexOf("saveCache()"), "saved in the exit handler").toBeGreaterThan(-1);
    expect(exitBody.indexOf("saveCache()"), "before the core-calls line, which stays last").toBeLessThan(exitBody.indexOf("coreCallsLine("));
    const finallyBody = /\} finally \{[\s\S]*?\n\}\n/.exec(SCRIPT.slice(SCRIPT.indexOf("const blockersByIssue")))?.[0] ?? "";
    expect(finallyBody).toMatch(/saveCache\(\)/);
  });
});
