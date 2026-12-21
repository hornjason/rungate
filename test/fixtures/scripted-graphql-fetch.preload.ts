/**
 * `bun --preload` fixture for test/gql-transient-retry.test.ts (#5059).
 *
 * Replaces `globalThis.fetch` in a script run as a subprocess, so no request
 * reaches the network. The first N requests to `/graphql` answer the statuses
 * in SCRIPTED_GQL (a JSON array); every later one answers 200 with an empty
 * `data`. Every request is appended to FETCH_LOG as `<METHOD> <path>`, which
 * is what the test counts: an exit code cannot tell a retried 502 from a
 * clean run.
 */
import { appendFileSync } from "fs";

const scripted: number[] = JSON.parse(process.env.SCRIPTED_GQL ?? "[]");
const log = process.env.FETCH_LOG ?? "";

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (log !== "") appendFileSync(log, `${method} ${url.pathname}\n`);
  if (url.pathname === "/graphql") {
    const status = scripted.shift();
    if (status !== undefined && status !== 200) return Response.json({ message: "scripted" }, { status });
    return Response.json({ data: {} });
  }
  if (url.pathname.endsWith("/permission")) return Response.json({ permission: "admin" });
  return Response.json([]);
}) as typeof fetch;
