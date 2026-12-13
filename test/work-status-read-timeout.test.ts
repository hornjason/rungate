// #4459: every work-status request has a read deadline, so a socket that outlived a laptop
// sleep reads UNMEASURED instead of holding the run forever.
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { READ_TIMEOUT_MS, withReadTimeout } from "../lib/work-status";

setDefaultTimeout(30_000);

describe("work-status read timeout (#4459)", () => {
  test("a silent socket rejects with TimeoutError at the deadline", async () => {
    // Accepts the connection and never answers.
    const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    const started = Date.now();
    try {
      let error: unknown;
      try {
        await fetch(`http://127.0.0.1:${server.port}/`, withReadTimeout({}, 300));
      } catch (e) {
        error = e;
      }
      expect((error as Error | undefined)?.name).toBe("TimeoutError");
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      server.stop(true);
    }
  });

  test("a caller's own signal is kept, other options pass through, default is 60 s", () => {
    const own = new AbortController().signal;
    const kept = withReadTimeout({ signal: own, method: "POST", redirect: "manual" });
    expect(kept.signal).toBe(own);
    expect(kept.method).toBe("POST");
    expect(kept.redirect).toBe("manual");
    expect(withReadTimeout({}).signal).toBeInstanceOf(AbortSignal);
    expect(READ_TIMEOUT_MS).toBe(60_000);
  });

  test("the script holds one fetch( and it goes through withReadTimeout", () => {
    const src = readFileSync(join(import.meta.dir, "..", "scripts", "work-status.ts"), "utf8");
    const calls = src.match(/\bfetch\(/g) ?? [];
    expect(calls.length).toBe(1);
    expect(src).toContain(
      'fetch(target, withReadTimeout({ ...init, headers: { ...H, ...(init.headers ?? {}) }, redirect: "manual" }))',
    );
  });
});
