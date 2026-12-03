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
