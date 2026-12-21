/**
 * Retry a request that came back 502, 503 or 504 (#5051, #5059).
 *
 * Lifted out of `scripts/board-ready.ts`, where #5057 first wrote it, so the
 * GraphQL fetch in `board-flow`, `work-status` and `board-walkthrough` reuses
 * the one definition instead of growing a second copy that could drift.
 *
 * **Only a 502, 503 or 504 is retried**, `TRANSIENT_RETRIES` more times with a
 * doubling backoff. A 401 (expired token), a 403 (secondary rate limit) and
 * every other non-2xx come back on the FIRST response: a rate limit is never
 * retried in a loop. A 5xx that outlasts the retries is returned too, so the
 * caller's own `r.ok` refusal still fires with the same message.
 *
 * Use it for a read, or a write whose repeat is idempotent (a GraphQL Status
 * write to the same option). Never for a write that posts something new.
 */
export const TRANSIENT_STATUSES: readonly number[] = [502, 503, 504];
export const TRANSIENT_RETRIES = 3;
export const TRANSIENT_BACKOFF_MS = 250;

export async function retryTransient(send: () => Promise<Response>): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await send();
    if (!TRANSIENT_STATUSES.includes(r.status) || attempt >= TRANSIENT_RETRIES) return r;
    // The retried response's body is never read: release its connection.
    await r.body?.cancel().catch(() => {});
    await new Promise(done => setTimeout(done, TRANSIENT_BACKOFF_MS * 2 ** attempt));
  }
}
