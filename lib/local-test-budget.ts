/**
 * The per-test budget of a LOCAL run (#3924), in one place (#4093).
 *
 * `scripts/agent-test.ts` passes it to the `bun test` it spawns, and
 * `scripts/census-routing.ts` prints it on the line it hands an agent, so a
 * line run as printed gets the same budget as one run through agent-test.
 * Two literals would drift; the two scripts cannot import each other, because
 * agent-test runs its work at import time.
 *
 * CI's own `bun test` keeps bun's 5,000 ms (`bunfig.toml`), as #3924 decided.
 */
export const LOCAL_TIMEOUT_MS = 60000;
