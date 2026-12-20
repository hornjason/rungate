/**
 * #937 / #952 — the CI templates emitted no `concurrency:` key, and the first
 * fix for it did not work.
 *
 * ## What a concurrency group actually decides
 *
 * A run is cancelled only by another run that lands in the SAME group. So
 * there are two ways to stop main-push runs being cancelled: make the flag say
 * no, or make sure a main run is never in a group with anything else. #937
 * took the first and it failed in production. This takes the second.
 *
 *   - A **push** keys on `github.sha`, unique per commit. Every main run is
 *     alone in its group and there is no second occupant to cancel it. That
 *     matters because a main run is the only run that will ever build that
 *     commit: losing it leaves a gap in main's history with no red check
 *     anywhere saying so.
 *
 *   - **Everything else** keys on `github.ref` — unique per pull request
 *     (`refs/pull/<n>/merge`) and per queue entry (`gh-readonly-queue/...`),
 *     but STABLE across pushes to the same pull request. That stability is
 *     load-bearing: it is what lets a PR supersede itself, the one case where
 *     cancelling is the right answer.
 *
 * ## Why not the #937 form
 *
 * `group: ci-${{ github.ref }}` with
 * `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` reads
 * correctly and does not work. Measured on this repository's own `main` after
 * #942 merged at 16:45:10 — three push runs cancelled inside eight minutes
 * with that expression in the file, one of them one second after the next run
 * was created, and every cancelled run had **job count 0**, which is
 * cancellation at queue time. Ruled out at the time: the file (all five
 * commits carried the expression), a second `concurrency:` key (there was
 * exactly one), and the event (`event=push`).
 *
 * The MECHANISM is now named, and it is not the flag. GitHub's workflow-syntax
 * reference: *"any existing `pending` job or workflow in the same concurrency
 * group will be canceled"* — the default, independent of `cancel-in-progress`,
 * which governs only the RUNNING job. The pending slot is governed by `queue`,
 * default `single`: at most one pending per group. So a group holds one
 * running plus one pending and a THIRD arrival evicts the pending one, which
 * is why every cancelled run had job count 0 and why every clean window on
 * that day had fewer than three in the group.
 *
 * Two hypotheses are dead and should not be resurrected. (1) The expression
 * coercing to a truthy `"false"` — disproved by a run that survived 4m22s
 * through a newer arrival. (2) "a transition effect" — disproved because its
 * counter-example had only TWO runs in the group, the case the model predicts
 * is clean.
 *
 * `queue: max` is the other documented lever and **cannot be combined with
 * `cancel-in-progress: true`** (validation error), which pull requests need.
 * So a per-commit group is the form that serves both events.
 *
 * ## The lesson this file is written around
 *
 * #937's suite had 17 passing cases and 7 mutation rows, and every one of them
 * passed on a fix that did not work. They modelled GitHub's documented
 * expression semantics and then asserted against the model. No local test can
 * falsify an assumption about the runner.
 *
 * So the property asserted here is deliberately one that does not depend on
 * runner semantics: **two pushes to main must produce two different group
 * strings.** If that holds, cancellation between them is impossible whatever
 * `cancel-in-progress` coerces to. It is still a model — but a model of string
 * construction, which happens in the generator rather than on the runner.
 *
 * The live control remains outstanding and is named in the PR, and it is
 * THREE main pushes inside one run's duration, all reaching a conclusion —
 * not two. The group holds one running plus one pending, so two in a group is
 * the case the model predicts is clean; reading a clean two-run window as
 * evidence is the mistake that got #952 retracted once and reopened.
 *
 * ## What was broken to prove these fail
 *
 * **Re-measured in full after rebasing onto `41d287c5`**, not carried over —
 * and the rebase is exactly why. #940/#945 added a `workflow_dispatch` trigger
 * to both templates while this branch was open, so what this file READS moved
 * under a file that stayed green. A row measured on a tree nobody can check
 * out is a claim rather than a count
 * (`.claude/rules/parallel-sessions.md`). The earlier table over 17 cases is
 * superseded by this one; nothing from it is carried.
 *
 * Baseline `bun test --isolate test/ci-concurrency.test.ts`: **23 pass /
 * 0 fail**, read before the first row and re-measured after the last. Each row
 * applied by a script that asserts its anchor count before writing and refuses
 * a no-op edit, then reverted from a pristine `cp` and verified by sha256;
 * `lib/scaffold/steps.ts` confirmed byte-identical afterwards.
 *
 * | #  | What I broke | Red | The cases it reddens |
 * |----|--------------|-----|---|
 * | M0 | `CI_CONCURRENCY` gone from both templates — **the tree before #937** | **16 of 23** | every case that reads a group, both AC-1 cases, the cancel-capable floor, and the #917 gains-the-block case |
 * | M4 | the ternary keyed on `'pull_request'` instead of `'push'` — fully inverted | **13 of 23** | both arms at once: main collapses AND the PR gets a per-sha group |
 * | W  | **the fix that shipped and failed**: #937's ref group + event flag | **9 of 23** | two-pushes, three-pushes, unrelated-runs, the dispatch case, #917 |
 * | M2 | the group always `github.ref` | **9 of 23** | the same nine as W |
 * | M3 | the block added to the SHARDED template only | **8 of 23** | every `shards=1` case, AC-1 at `shards=1`, the cancel-capable floor |
 * | M1 | the group always `github.sha` | **7 of 23** | **both halves of the negative control** — `a pull request STILL supersedes itself`, `keeps two pushes to the SAME pull request in ONE group`, the dispatch case, #917 |
 * | M5 | the alternative ternary `pull_request && ref \|\| sha` with `cancel-in-progress: ${{ event == 'pull_request' }}` | **2 of 23** | only `an on-demand re-run does not land in a push's group` |
 *
 * **Row W is not a hypothetical.** It is the exact block that was on `main`
 * and that production falsified, so it is the one row with an outside
 * measurement behind it as well as a count.
 *
 * **W and M2 are red on exactly the same nine cases, and that is the finding,
 * not a redundancy.** W is M2 plus the flag change, and nothing in this file
 * can tell them apart: the difference between `cancel-in-progress: true` and
 * `${{ github.event_name == 'pull_request' }}` is decided on the runner, and
 * the runner is the thing that cannot be modelled here. Keeping both rows
 * records that the flag is NOT what this fix relies on. If W had scored lower
 * than M2, this file would be claiming knowledge about the flag it does not
 * have.
 *
 * **M1 is the row the negative control exists for.** Keying everything on
 * `github.sha` passes every main-push assertion in this file — two groups,
 * three groups, unrelated runs apart — and silently ends pull-request
 * supersession. Without `a pull request STILL supersedes itself` the battery
 * could not tell the right fix from that one. M1 and M2 are the two halves of
 * the ternary and they fail disjoint sets of the group cases.
 *
 * **Row M5 is the one that decided the shape, and it is 2 rather than 0.**
 * `pull_request && github.ref || github.sha` with the event-valued flag was
 * the other candidate on #952, and it is equivalent to the shipped form on
 * every `push`, `pull_request` and `merge_group` input. It differs on
 * `workflow_dispatch`, which #945 added to these templates today: it keys a
 * manual re-run on `github.sha`, which is the SAME group as that commit's push
 * run, with `cancel-in-progress` resolving false — so an on-demand re-run of a
 * commit whose push run is still going sits PENDING rather than running, which
 * is most of what #945 shipped the trigger for. (The stronger claim, that a
 * further arrival then evicts it, follows from the same eviction model but has
 * no measurement here and is not asserted.) The shipped form keys a dispatch
 * on `github.ref`, so it shares a group with no push at all.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createCiWorkflows } from "../lib/scaffold/steps";
import { lineCommentProvenance } from "../lib/scaffold/owned-files";

/** Render ci.yml the way a consumer gets it, for one shard setting. */
function generated(shards: number, seed?: string): string {
  const root = mkdtempSync(join(tmpdir(), "rungate-952-"));
  try {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "rungate", "config.json"),
      JSON.stringify({ ci: { shards } }, null, 2),
    );
    const path = join(root, ".github", "workflows", "ci.yml");
    if (seed !== undefined) writeFileSync(path, seed);
    const actions: string[] = [];
    createCiWorkflows(root, actions);
    expect(actions.join("\n"), `the scaffold refused:\n${actions.join("\n")}`).not.toContain("REFUSED");
    return readFileSync(path, "utf-8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A top-level block, cut structurally: from its column-zero key to the next
 * column-zero key. Not a fixed line count — the comment above `permissions:`
 * is long and grows, and a window that happens to reach far enough today is a
 * window that stops reaching.
 */
function topLevelBlock(text: string, key: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === `${key}:`);
  if (start < 0) throw new Error(`no top-level ${key}: in the rendered workflow`);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[A-Za-z0-9_-]+:/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out;
}

/** The value of one sub-key inside a top-level block. */
function subKey(text: string, key: string, sub: string): string {
  const hit = topLevelBlock(text, key).find((l) => new RegExp(`^\\s+${sub}:`).test(l));
  if (hit === undefined) throw new Error(`no ${key}.${sub} in the rendered workflow`);
  return hit.slice(hit.indexOf(":") + 1).trim();
}

interface Ctx { event_name: string; ref: string; sha: string; pr?: number; head?: string; action?: string; prHead?: string }

function field(name: string, ctx: Ctx): string {
  if (name === "event_name") return ctx.event_name;
  if (name === "ref") return ctx.ref;
  if (name === "sha") return ctx.sha;
  if (name === "event.workflow_run.head_sha") return ctx.head ?? "";
  if (name === "event.pull_request.number") return ctx.pr === undefined ? "" : String(ctx.pr);
  if (name === "event.action") return ctx.action ?? "";
  if (name === "event.pull_request.head.sha") return ctx.prHead ?? "";
  throw new Error(`unmodelled github context field — refusing to guess: github.${name}`);
}

/**
 * Resolve one `${{ ... }}` expression to the string GitHub would substitute.
 *
 * Narrow on purpose, and it THROWS on anything it does not model rather than
 * leaving the text unchanged. An unrecognised expression left as a literal is
 * the same string in every context — including two pushes to main — so the
 * failure mode of guessing is a file that passes on a defect.
 */
function resolveExpr(expr: string, ctx: Ctx): string {
  // GitHub's `||` of `&&` chains: `&&` yields its first falsy term or its last,
  // `||` its first truthy term or its last; "" is the falsy value. A term is
  // `github.<field> == '<literal>'` (a boolean) or `github.<field>` (a value).
  const term = (t: string): string => {
    const cmp = /^github\.([\w.]+) == '([^']*)'$/.exec(t.trim());
    if (cmp) return field(cmp[1], ctx) === cmp[2] ? "true" : "";
    const plain = /^github\.([\w.]+)$/.exec(t.trim());
    if (plain) return field(plain[1], ctx);
    throw new Error(`unmodelled expression — refusing to guess: ${expr}`);
  };
  const chain = (c: string): string => {
    let last = "";
    for (const t of c.split("&&")) {
      last = term(t);
      if (last === "") return "";
    }
    return last;
  };
  let value = "";
  for (const c of expr.split("||")) {
    value = chain(c);
    if (value !== "") return value;
  }
  return value;
}

/** A boolean-valued key, with the same refusal to guess. */
function evalBool(value: string, ctx: Ctx): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  const m = /^\$\{\{\s*(.+?)\s*\}\}$/.exec(value);
  if (!m) throw new Error(`not a boolean literal and not an expression: ${value}`);
  const cmp = /^github\.(\w+)\s*(==|!=)\s*'([^']*)'$/.exec(m[1]);
  if (!cmp) throw new Error(`unmodelled expression — refusing to guess: ${m[1]}`);
  return cmp[2] === "==" ? field(cmp[1], ctx) === cmp[3] : field(cmp[1], ctx) !== cmp[3];
}

const MAIN_PUSH_A: Ctx = { event_name: "push", ref: "refs/heads/main", sha: "aaaa1111" };
const MAIN_PUSH_B: Ctx = { event_name: "push", ref: "refs/heads/main", sha: "bbbb2222" };
const PR5_FIRST: Ctx = { event_name: "pull_request", ref: "refs/pull/5/merge", sha: "cccc3333" };
const PR5_SECOND: Ctx = { event_name: "pull_request", ref: "refs/pull/5/merge", sha: "dddd4444" };
const PR6: Ctx = { event_name: "pull_request", ref: "refs/pull/6/merge", sha: "eeee5555" };
const QUEUE_1: Ctx = {
  event_name: "merge_group",
  ref: "refs/heads/gh-readonly-queue/main/pr-5-aaaa",
  sha: "ffff6666",
};
const QUEUE_2: Ctx = {
  event_name: "merge_group",
  ref: "refs/heads/gh-readonly-queue/main/pr-6-bbbb",
  sha: "99997777",
};
const MAIN_PUSH_C: Ctx = { event_name: "push", ref: "refs/heads/main", sha: "cccc9999" };
// #940/#945 added `workflow_dispatch` to both templates AFTER this file was
// first written. A trigger the battery has no context for is a trigger whose
// group nothing here decides, so it is modelled rather than assumed: a manual
// re-run names a ref and a sha like any other event, and which of the two the
// ternary picks is the whole question.
const DISPATCH_MAIN: Ctx = { event_name: "workflow_dispatch", ref: "refs/heads/main", sha: "aaaa1111" };
const DISPATCH_MAIN_AGAIN: Ctx = { event_name: "workflow_dispatch", ref: "refs/heads/main", sha: "bbbb2222" };

const SHARD_MODES: number[] = [1, 4];

/** The `group:` value with every expression resolved — what GitHub compares. */
function groupFor(text: string, ctx: Ctx): string {
  return subKey(text, "concurrency", "group").replace(
    /\$\{\{\s*(.+?)\s*\}\}/g,
    (_m: string, expr: string) => resolveExpr(expr, ctx),
  );
}

function cancels(text: string, ctx: Ctx): boolean {
  return evalBool(subKey(text, "concurrency", "cancel-in-progress"), ctx);
}

describe("#952 — the render produced a real workflow", () => {
  // Vacuity floor: most cases below read a block out of this text and would
  // throw on an empty render, but the two #917 cases compare two renders to
  // each other and two empty strings agree.
  test.each(SHARD_MODES)("shards=%i renders a CI workflow with triggers and jobs", (shards: number) => {
    const text = generated(shards);
    expect(text).toContain("\nname: CI\n");
    expect(topLevelBlock(text, "on").join("\n")).toContain("pull_request:");
    expect(topLevelBlock(text, "jobs").join("\n")).toContain("runs-on:");
  });

  test("the two shard modes really do render different workflows", () => {
    // Otherwise `test.each` over both is one case run twice and M3 — the block
    // added to one template only — would score 0.
    expect(generated(4)).not.toBe(generated(1));
    expect(generated(4)).toContain("test-shard");
    expect(generated(1)).not.toContain("test-shard");
  });
});

describe("#937 AC-1 — both templates emit a concurrency block", () => {
  test.each(SHARD_MODES)("shards=%i has concurrency.group and cancel-in-progress", (shards: number) => {
    const text = generated(shards);
    expect(subKey(text, "concurrency", "group")).not.toBe("");
    expect(subKey(text, "concurrency", "cancel-in-progress")).not.toBe("");
  });
});

describe("#952 — a main push is alone in its group, so nothing can cancel it", () => {
  test.each(SHARD_MODES)("shards=%i puts two pushes to main in DIFFERENT groups", (shards: number) => {
    // The whole fix. Cancellation between two runs requires one group; two
    // groups makes it impossible regardless of what cancel-in-progress
    // coerces to on the runner, which is the part #937 got wrong.
    const text = generated(shards);
    expect(groupFor(text, MAIN_PUSH_A)).not.toBe(groupFor(text, MAIN_PUSH_B));
  });

  test.each(SHARD_MODES)("shards=%i keeps two pushes to the SAME pull request in ONE group", (shards: number) => {
    // The arm that refuses "key everything on github.sha". That would make
    // main safe and silently end pull-request supersession, so every
    // abandoned commit on a PR would run to completion on the self-hosted
    // pool. Same ref, different sha: the input on which the two halves of the
    // ternary disagree.
    const text = generated(shards);
    expect(groupFor(text, PR5_FIRST)).toBe(groupFor(text, PR5_SECOND));
  });

  test.each(SHARD_MODES)("shards=%i puts THREE main pushes in three groups", (shards: number) => {
    // Two is not the acceptance condition and never was. The group holds one
    // running plus one pending; a THIRD arrival is what evicts the pending
    // one, which is why twenty-five minutes of two-run windows read clean and
    // why the consumer repo looked fixed. The local analogue of the live
    // control is three distinct shas producing three distinct groups.
    const text = generated(shards);
    const groups = [MAIN_PUSH_A, MAIN_PUSH_B, MAIN_PUSH_C].map((c) => groupFor(text, c));
    expect(new Set(groups).size, `three main pushes collapsed into ${new Set(groups).size} group(s)`).toBe(3);
  });

  test.each(SHARD_MODES)("shards=%i — a pull request STILL supersedes itself", (shards: number) => {
    // THE NEGATIVE CONTROL, and it is the case that separates this fix from
    // the wrong one. Every "three main pushes, none cancelled" assertion above
    // passes on a group keyed UNCONDITIONALLY on `github.sha` — and that fix
    // silently ends pull-request supersession, so every abandoned commit on a
    // PR runs to completion. Without this case the battery cannot tell the two
    // apart.
    //
    // Asserted as a CONJUNCTION rather than as two cases in different blocks,
    // because supersession needs both halves and either half alone is green
    // under a mutation of the other. Same group is what makes them collide;
    // cancel-in-progress is what makes the collision supersede rather than
    // queue.
    const text = generated(shards);
    expect(groupFor(text, PR5_FIRST), "two pushes to one PR no longer share a group").toBe(
      groupFor(text, PR5_SECOND),
    );
    expect(cancels(text, PR5_SECOND), "the newer PR run would queue behind the older, not supersede it").toBe(
      true,
    );
  });

  test.each(SHARD_MODES)("shards=%i — an on-demand re-run does not land in a push's group", (shards: number) => {
    // #940/#945 added `workflow_dispatch` AFTER the group was chosen, and a
    // trigger nothing here models is a trigger whose group nothing here
    // decides. Both contexts carry a sha that a main push also carries, which
    // is the input the two candidate ternaries disagree on:
    //
    //   event_name == 'push'         → dispatch keys on REF, push keys on SHA:
    //                                  different groups, so a manual re-run
    //                                  can neither evict nor be evicted by the
    //                                  push run for that commit.
    //   event_name == 'pull_request' → dispatch keys on SHA, the SAME group as
    //                                  that commit's push run, with
    //                                  cancel-in-progress false: the dispatch
    //                                  sits PENDING, and a third arrival
    //                                  evicts it. That is #952 reinstated on
    //                                  the path #945 just shipped.
    const text = generated(shards);
    expect(groupFor(text, DISPATCH_MAIN), "a manual re-run shares a group with the push it re-runs").not.toBe(
      groupFor(text, MAIN_PUSH_A),
    );
    // And the dispatch path is not itself sha-keyed, or the row above would be
    // satisfied by a group that is unique per run and decides nothing.
    expect(groupFor(text, DISPATCH_MAIN)).toBe(groupFor(text, DISPATCH_MAIN_AGAIN));
  });

  test.each(SHARD_MODES)("shards=%i keeps unrelated runs apart", (shards: number) => {
    const text = generated(shards);
    const groups = [MAIN_PUSH_A, MAIN_PUSH_B, PR5_FIRST, PR6, QUEUE_1, QUEUE_2].map((c) => groupFor(text, c));
    expect(new Set(groups).size).toBe(6);
  });

  test("the group really is cancel-capable, or none of the above is a claim", () => {
    // Vacuity floor for the three cases above: with cancel-in-progress false,
    // "they are in different groups" would be protecting nothing and the
    // group could be anything at all.
    for (const shards of SHARD_MODES) {
      expect(cancels(generated(shards), PR5_FIRST)).toBe(true);
    }
  });
});

describe("#952 — the resolver refuses to guess", () => {
  test("an unmodelled expression throws rather than resolving to itself", () => {
    expect(() => resolveExpr("github.run_id", MAIN_PUSH_A)).toThrow(/unmodelled github context field/);
    expect(() => resolveExpr("hashFiles('**')", MAIN_PUSH_A)).toThrow(/unmodelled expression/);
  });

  test("the ternary resolves both ways, asserted on the resolver itself", () => {
    const e = "github.event_name == 'push' && github.sha || github.ref";
    expect(resolveExpr(e, MAIN_PUSH_A)).toBe("aaaa1111");
    expect(resolveExpr(e, PR5_FIRST)).toBe("refs/pull/5/merge");
  });

  test("evalBool can say false, so `cancel-in-progress: true` is a measured true", () => {
    expect(evalBool("false", MAIN_PUSH_A)).toBe(false);
    expect(evalBool("${{ github.event_name == 'pull_request' }}", MAIN_PUSH_A)).toBe(false);
    expect(() => evalBool("maybe", MAIN_PUSH_A)).toThrow(/not a boolean literal/);
  });
});

describe("#937 AC-3 — #917 sub-key semantics decide who gets it", () => {
  const CONSUMER_WITH_BLOCK = `# Managed by rungate — do not edit.
name: CI

on:
  push:
    branches:
      - "main"

concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  deploy:
    runs-on: "ubuntu-latest"
    steps:
      - run: ./deploy.sh
`;

  test("a consumer that already declares the sub-keys keeps its own values", () => {
    // #917 merges sub-key by sub-key and the consumer wins a key both sides
    // declare. Worth pinning rather than assuming: it means a consumer already
    // carrying the broken arrangement is NOT repaired by a re-scaffold, which
    // is a real limitation of landing this upstream and is stated in the PR.
    const text = generated(4, CONSUMER_WITH_BLOCK);
    expect(subKey(text, "concurrency", "group")).toBe("ci-${{ github.ref }}");
    expect(groupFor(text, MAIN_PUSH_A)).toBe(groupFor(text, MAIN_PUSH_B));
    expect(text, "the consumer's own job was overwritten").toContain("./deploy.sh");
  });

  test("a consumer with no concurrency block at all gains the generated one", () => {
    // The arm that stops "the consumer always wins" from being the whole rule:
    // if it were, landing this in the generator would reach nobody.
    const text = generated(4, CONSUMER_WITH_BLOCK.replace(/\nconcurrency:\n(?:  .*\n)+/, "\n"));
    expect(groupFor(text, MAIN_PUSH_A)).not.toBe(groupFor(text, MAIN_PUSH_B));
    expect(groupFor(text, PR5_FIRST)).toBe(groupFor(text, PR5_SECOND));
    expect(text, "the consumer's own job was overwritten").toContain("./deploy.sh");
  });
});

/**
 * #4849 — gates.yml, closing-references.yml, intake.yml and ci-reading.yml
 * carried no `concurrency:` group, so every push to a pull request queued a
 * full new set while the old head's set ran to the end.
 *
 * Same discipline as the ci.yml cases above: assert the group STRINGS two runs
 * produce, never what the runner does with them.
 */
function renderFile(file: string, seed?: string): string {
  const root = mkdtempSync(join(tmpdir(), "rungate-4849-"));
  try {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(join(root, ".claude", "rungate"), { recursive: true });
    writeFileSync(join(root, ".claude", "rungate", "config.json"), JSON.stringify({ ci: { shards: 1 } }, null, 2));
    const path = join(root, ".github", "workflows", file);
    if (seed !== undefined) writeFileSync(path, seed);
    const actions: string[] = [];
    createCiWorkflows(root, actions);
    expect(actions.join("\n"), `the scaffold refused:\n${actions.join("\n")}`).not.toContain("REFUSED");
    return readFileSync(path, "utf-8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Strip the top-level concurrency block and the comment lines directly above it. */
function withoutConcurrency(text: string): string {
  const lines = text.split("\n");
  const at = lines.indexOf("concurrency:");
  if (at < 0) return text;
  let end = at + 1;
  while (end < lines.length && /^[ \t]/.test(lines[end])) end++;
  let start = at;
  while (start > 0 && lines[start - 1].startsWith("#")) start--;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

const PR5_TARGET_FIRST: Ctx = { event_name: "pull_request_target", ref: "refs/heads/main", sha: "1111aaaa", pr: 5 };
const PR5_TARGET_SECOND: Ctx = { event_name: "pull_request_target", ref: "refs/heads/main", sha: "2222bbbb", pr: 5 };
const PR6_TARGET: Ctx = { event_name: "pull_request_target", ref: "refs/heads/main", sha: "3333cccc", pr: 6 };
const SCHEDULE_MAIN: Ctx = { event_name: "schedule", ref: "refs/heads/main", sha: "aaaa1111" };
// Two queue entries that SHARE a ref and differ only in sha: the input on which
// "key every event on github.ref" and "key on github.sha" disagree.
const QUEUE_SAME_REF_A: Ctx = { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-7-x", sha: "7777aaaa" };
const QUEUE_SAME_REF_B: Ctx = { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-7-x", sha: "8888bbbb" };

// Which events each template listens on, and how its PR run is told apart.
const LIGHT: { file: string; pr: Ctx[] | null; others: Ctx[] }[] = [
  { file: "gates.yml", pr: [PR5_FIRST, PR5_SECOND, PR6], others: [MAIN_PUSH_A, MAIN_PUSH_B, QUEUE_1, QUEUE_2, QUEUE_SAME_REF_A, QUEUE_SAME_REF_B, DISPATCH_MAIN, DISPATCH_MAIN_AGAIN] },
  { file: "closing-references.yml", pr: [PR5_FIRST, PR5_SECOND, PR6], others: [QUEUE_1, QUEUE_2, QUEUE_SAME_REF_A, QUEUE_SAME_REF_B] },
  { file: "ci-reading.yml", pr: [PR5_TARGET_FIRST, PR5_TARGET_SECOND, PR6_TARGET], others: [MAIN_PUSH_A, MAIN_PUSH_B] },
  { file: "intake.yml", pr: null, others: [MAIN_PUSH_A, MAIN_PUSH_B, MAIN_PUSH_C, DISPATCH_MAIN, DISPATCH_MAIN_AGAIN] },
];

describe("#4849 — the four light workflows each carry a superseding group", () => {
  test.each(LIGHT)("$file renders a workflow with a cancelling group", ({ file }) => {
    const text = renderFile(file);
    expect(text).toContain("\njobs:\n");
    expect(subKey(text, "concurrency", "group")).not.toBe("");
    expect(subKey(text, "concurrency", "cancel-in-progress")).toBe("true");
  });

  test.each(LIGHT.filter((t) => t.pr !== null))("$file: a newer push to the SAME pull request lands in the SAME group", ({ file, pr }) => {
    const text = renderFile(file);
    const [first, second, other] = pr as Ctx[];
    expect(groupFor(text, first)).toBe(groupFor(text, second));
    expect(groupFor(text, first), "two different pull requests share a group").not.toBe(groupFor(text, other));
  });

  test.each(LIGHT.filter((t) => t.others.length > 0))("$file: a push, queue entry or dispatch is alone in its group", ({ file, others }) => {
    const text = renderFile(file);
    const groups = others.map((c) => groupFor(text, c));
    // Same sha under two events is allowed to share (dispatch A and push A);
    // two different shas never are.
    const bySha = new Map<string, Set<string>>();
    others.forEach((c, i) => bySha.set(c.sha, (bySha.get(c.sha) ?? new Set()).add(groups[i])));
    const shas = [...bySha.keys()];
    const distinct = new Set(shas.map((s) => [...(bySha.get(s) as Set<string>)].join("|")));
    expect(distinct.size, "two commits' runs collapsed into one group").toBe(shas.length);
  });

  test.each(LIGHT.filter((t) => t.pr !== null && t.others.length > 0))("$file: no PR run shares a group with a main-push run", ({ file, pr, others }) => {
    const text = renderFile(file);
    const prGroups = new Set((pr as Ctx[]).map((c) => groupFor(text, c)));
    for (const c of others) expect(prGroups.has(groupFor(text, c)), `${c.event_name} ${c.sha} shares a PR's group`).toBe(false);
  });

  test("gates.yml: a manual re-run is keyed by sha like ci.yml's push, never by the branch ref", () => {
    const text = renderFile("gates.yml");
    expect(groupFor(text, DISPATCH_MAIN)).not.toBe(groupFor(text, DISPATCH_MAIN_AGAIN));
  });

  test("intake.yml: the weekly run and a push run on one commit are in different groups", () => {
    // Different work on the same sha: one must not cancel the other.
    const text = renderFile("intake.yml");
    expect(groupFor(text, SCHEDULE_MAIN)).not.toBe(groupFor(text, MAIN_PUSH_A));
    expect(groupFor(text, SCHEDULE_MAIN)).not.toBe(groupFor(text, DISPATCH_MAIN));
  });

  test("the four groups are distinct from each other and from ci.yml's", () => {
    const groups = [...LIGHT.map((t) => groupFor(renderFile(t.file), MAIN_PUSH_A)), groupFor(renderFile("ci.yml"), MAIN_PUSH_A)];
    expect(new Set(groups).size).toBe(groups.length);
  });

  test.each(LIGHT)("$file: an existing copy with no group gains the block on re-scaffold", ({ file }) => {
    const current = renderFile(file);
    const old = lineCommentProvenance("#").stamp(withoutConcurrency(current));
    expect(old, "the strip did nothing, so this case proves nothing").not.toBe(current);
    // Stamped as the OLD generator would have: an unedited old copy, so this is
    // what `rungate upgrade` meets, and the header moves with the new body.
    expect(old).toMatch(/^# generated-sha: [0-9a-f]{16}\n/);
    expect(old).not.toMatch(/^concurrency:/m);
    const upgraded = renderFile(file, old);
    // The merge appends a key the old copy lacks at the end of the file rather
    // than where the template puts it (see the `concurrency:` note in
    // managed-workflow.ts), so the assertion is on the block, not on byte equality.
    expect(subKey(upgraded, "concurrency", "group")).toBe(subKey(current, "concurrency", "group"));
    expect(subKey(upgraded, "concurrency", "cancel-in-progress")).toBe("true");
    // The header moves with the new body: it is the digest of what follows it.
    const p = lineCommentProvenance("#");
    expect(p.declared(upgraded)).toBe(p.sha(upgraded));
    expect(p.declared(upgraded)).not.toBe(p.declared(old));
  });
});

/**
 * #4997 — closing-references: two runs on one head left the head's required
 * check reading cancelled beside a green run (PR #4980, head 8730c0d0).
 *
 * The group is one per PR, so ANY later event cancelled an earlier run, and an
 * `edited` event (a bot rewriting the body, a human fixing a heading) fires on
 * a head that did not change. The fix: a run for a head-changing event
 * (opened, synchronize, reopened) keeps the PR's group, so a newer push still
 * cancels the older head's run (#4849); an `edited` run keys on the head sha,
 * so it shares a group with no run of any other event on that head, and only a
 * later edit of the same head replaces it.
 */
const HEAD_A = "aaaa0001";
const HEAD_B = "bbbb0002";
const pr5 = (action: string, head: string): Ctx => ({
  event_name: "pull_request", ref: "refs/pull/5/merge", sha: `merge-of-${head}`, pr: 5, action, prHead: head,
});

describe("#4997 — closing-references: a run on one head never cancels another run on that head", () => {
  const text = renderFile("closing-references.yml");

  test("a newer push to the PR still cancels the older head's run", () => {
    expect(groupFor(text, pr5("synchronize", HEAD_A))).toBe(groupFor(text, pr5("synchronize", HEAD_B)));
    expect(cancels(text, pr5("synchronize", HEAD_B))).toBe(true);
  });

  test("an edit and a push on the SAME head share no group, either way round", () => {
    for (const head of [HEAD_A, HEAD_B]) {
      for (const other of ["opened", "synchronize", "reopened"]) {
        expect(groupFor(text, pr5("edited", head)), `edited vs ${other} on ${head}`).not.toBe(groupFor(text, pr5(other, head)));
      }
    }
  });

  test("two edits of one head share a group: the later edit replaces the earlier, never the reverse", () => {
    // Two edits of one head differ only in what the group must ignore (the merge ref's sha).
    const first = pr5("edited", HEAD_A);
    const second = { ...pr5("edited", HEAD_A), sha: "merge-of-a-later-base" };
    expect(groupFor(text, first)).toBe(groupFor(text, second));
    expect(cancels(text, second), "a later edit of the same head must replace the earlier one").toBe(true);
    expect(groupFor(text, first)).not.toBe(groupFor(text, pr5("edited", HEAD_B)));
  });

  test("a copy carrying the #4849 group (as this repository's did) is moved to the new group on re-scaffold", () => {
    const old = text
      .replace(/^  group: closing-references-.*$/m, "  group: closing-references-${{ github.event_name == 'pull_request' && github.ref || github.sha }}");
    expect(old, "the rewrite did nothing, so this case proves nothing").not.toBe(text);
    const stamped = lineCommentProvenance("#").stamp(old);
    const upgraded = renderFile("closing-references.yml", stamped);
    expect(subKey(upgraded, "concurrency", "group")).toBe(subKey(text, "concurrency", "group"));
    expect(upgraded.match(/^concurrency:/gm)?.length, "the old block was kept beside the new one").toBe(1);
  });

  test("a consumer's own comment above the old group survives the move", () => {
    const mine = "# our own note: keep runs from piling up on the shared runners";
    const old = text
      .replace(/^  group: closing-references-.*$/m, "  group: closing-references-${{ github.event_name == 'pull_request' && github.ref || github.sha }}")
      .replace(/^(# A newer push to a pull request cancels[\s\S]*?)^concurrency:/m, `${mine}\nconcurrency:`);
    expect(old, "the rewrite did nothing, so this case proves nothing").toContain(mine);
    expect(old).not.toContain("#4997");
    const upgraded = renderFile("closing-references.yml", lineCommentProvenance("#").stamp(old));
    expect(subKey(upgraded, "concurrency", "group")).toBe(subKey(text, "concurrency", "group"));
    expect(upgraded).toContain(mine);
  });

  test("a consumer's own line inside the harness's comment run survives the move (#4997)", () => {
    const mine = "# our own note: keep runs from piling up on the shared runners";
    const old = text
      .replace(/^  group: closing-references-.*$/m, "  group: closing-references-${{ github.event_name == 'pull_request' && github.ref || github.sha }}")
      .replace(
        /^# A newer push to a pull request cancels[\s\S]*?^concurrency:/m,
        `# A newer push to a pull request cancels the older run: it is about code nobody\n# will merge. Every other run (push, merge queue, dispatch) keys on its own\n${mine}\n# commit, so nothing else can cancel it (#4849; ci.yml's group, #937 and #952).\nconcurrency:`,
      );
    expect(old, "the rewrite did nothing, so this case proves nothing").toContain(mine);
    const upgraded = renderFile("closing-references.yml", lineCommentProvenance("#").stamp(old));
    expect(subKey(upgraded, "concurrency", "group")).toBe(subKey(text, "concurrency", "group"));
    expect(upgraded).toContain(mine);
    expect(upgraded).toContain("(#4997)");
  });

  test("a consumer's own group on this workflow is left alone", () => {
    const own = text.replace(/^  group: closing-references-.*$/m, "  group: my-own-${{ github.ref }}");
    const kept = renderFile("closing-references.yml", lineCommentProvenance("#").stamp(own));
    expect(subKey(kept, "concurrency", "group")).toBe("my-own-${{ github.ref }}");
  });

  test("an edit run is never in a merge-queue run's group", () => {
    const queue: Ctx = { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-5-x", sha: "qqqq0009", action: "checks_requested" };
    expect(groupFor(text, queue)).not.toBe(groupFor(text, pr5("edited", HEAD_A)));
    expect(groupFor(text, queue)).not.toBe(groupFor(text, pr5("synchronize", HEAD_A)));
  });
});

/**
 * #4897 — ai-review.yml and ai-review-unmeasured.yml took a self-hosted runner
 * for every event and nothing replaced a superseded one: 38 of the 90 queued
 * runs measured on a consumer on 2026-12-19. board-flow.yml and board-intake.yml
 * are NOT grouped, and the cases below pin the reason.
 *
 * Same discipline as above: assert the group strings two runs produce, and for
 * the `if:` evaluate the expression the template renders against each event.
 */
const FINISHED_PR_HEAD_A: Ctx = { event_name: "workflow_run", ref: "refs/heads/main", sha: "0000", head: "aaaa1111" };
const FINISHED_PR_HEAD_A_AGAIN: Ctx = { event_name: "workflow_run", ref: "refs/heads/main", sha: "0000", head: "aaaa1111" };
const FINISHED_PR_HEAD_B: Ctx = { event_name: "workflow_run", ref: "refs/heads/main", sha: "0000", head: "bbbb2222" };

/** The job-level `if:` of the one job in a workflow. */
function jobIf(text: string): string {
  const lines = text.split("\n");
  const jobs = lines.indexOf("jobs:");
  const hit = lines.slice(jobs).find((l) => /^ {4}if:/.test(l));
  if (hit === undefined) throw new Error("no job-level `if:` in the rendered workflow");
  return hit.slice(hit.indexOf(":") + 1).trim();
}

/** Evaluates only `a != 'x' && b != 'y'` over `github.event.workflow_run.*`, and refuses anything else. */
function evalIf(expr: string, run: { event: string; conclusion: string }): boolean {
  return expr.split("&&").every((term) => {
    const m = /^\s*github\.event\.workflow_run\.(event|conclusion)\s*!=\s*'([^']*)'\s*$/.exec(term);
    if (!m) throw new Error(`unmodelled \`if:\` term — refusing to guess: ${term}`);
    return run[m[1] as "event" | "conclusion"] !== m[2];
  });
}

/** Remove the job-level concurrency block and the comment lines above it. */
function stripJobConcurrency(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^ {4}concurrency:\s*$/.test(l));
  if (at < 0) throw new Error("no job-level `concurrency:` to strip");
  let end = at + 1;
  while (end < lines.length && /^ {6}/.test(lines[end])) end++;
  let start = at;
  while (start > 0 && /^ {4}#/.test(lines[start - 1])) start--;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

/** Remove the job-level `if:` and the comment lines above it. */
function stripJobIf(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^ {4}if:/.test(l));
  if (at < 0) throw new Error("no job-level `if:` to strip");
  let start = at;
  while (start > 0 && /^ {4}#/.test(lines[start - 1])) start--;
  return [...lines.slice(0, start), ...lines.slice(at + 1)].join("\n");
}

/**
 * The job-level `concurrency:` block of the one job, dedented to a top-level block, so
 * `groupFor` and `subKey` read it as they read a workflow-level one. It THROWS when the
 * block is at the workflow level: a group there takes a pending place for a run the
 * job's `if:` then skips, which is what the move into the job removes.
 */
function hoistJobConcurrency(text: string): string {
  if (text.split("\n").includes("concurrency:")) throw new Error("concurrency is at the workflow level, not in the job");
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^ {4}concurrency:\s*$/.test(l));
  if (at < 0) throw new Error("no job-level `concurrency:` in the rendered workflow");
  let end = at + 1;
  while (end < lines.length && /^ {6}/.test(lines[end])) end++;
  return [...lines, "concurrency:", ...lines.slice(at + 1, end).map((l) => l.slice(4))].join("\n");
}

describe("#4897 — ai-review-unmeasured.yml takes no runner for a run with nothing to classify", () => {
  const raw = () => renderFile("ai-review-unmeasured.yml");
  const text = () => hoistJobConcurrency(raw());

  test.each([
    ["a pull_request run that succeeded (a declined round succeeds too)", "pull_request", "success", true],
    ["a pull_request run that failed", "pull_request", "failure", true],
    ["a pull_request run that ended neutral", "pull_request", "neutral", true],
    ["a main push run", "push", "success", false],
    ["a merge queue run", "merge_group", "success", false],
    ["a run that ended skipped", "pull_request", "skipped", false],
    ["a run that ended cancelled", "pull_request", "cancelled", false],
  ])("%s", (_name, event, conclusion, runs) => {
    expect(evalIf(jobIf(text()), { event, conclusion })).toBe(runs);
  });

  test("each skipped case is named where the `if:` is written", () => {
    const t = text();
    // Each word the `if:` tests is named in a comment, and each word a comment
    // names is tested: the comment and the expression cannot drift apart.
    const tested = [...jobIf(t).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(tested).toEqual(["cancelled", "merge_group", "push", "skipped"]);
    for (const word of tested) {
      expect(t, `no comment names ${word}`).toMatch(new RegExp(`^ {4}#.*${word}`, "m"));
    }
  });

  test("a second run for the SAME head shares one group, a different head does not", () => {
    const t = text();
    expect(groupFor(t, FINISHED_PR_HEAD_A)).toBe(groupFor(t, FINISHED_PR_HEAD_A_AGAIN));
    expect(groupFor(t, FINISHED_PR_HEAD_A)).not.toBe(groupFor(t, FINISHED_PR_HEAD_B));
  });

  test("a run in progress is never cancelled: it is a ledger write", () => {
    expect(subKey(text(), "concurrency", "cancel-in-progress")).toBe("false");
  });

  test("the group is in the JOB, so a run its `if:` skips takes no pending place", () => {
    // hoistJobConcurrency throws on a workflow-level block; assert the other half too.
    expect(raw().split("\n")).not.toContain("concurrency:");
    expect(raw()).toMatch(/^ {4}concurrency:$/m);
  });

  test("the group is safe because the recorder reads every round: nothing narrows it to one", () => {
    // The step passes no flag that picks a round...
    const call = raw().match(/bunx rungate@\S+ record-ai-review-unmeasured[^\n]*\\\n(?:[^\n]*\\\n)*[^\n]*/)?.[0];
    expect(call, "the recorder call was not found in the rendered step").toBeDefined();
    const flagsInStep = new Set(call!.match(/ --[a-z-]+/g)?.map((f) => f.trim()) ?? []);
    expect([...flagsInStep].filter((f) => !["--head-sha", "--repo", "--write"].includes(f))).toEqual([]);
    expect(flagsInStep.has("--head-sha"), "the step reads no head at all").toBe(true);
    // ...and the script accepts none that would. A new flag here is a decision to review.
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "record-ai-review-unmeasured.ts"), "utf-8");
    const accepted = [...script.matchAll(/a === "(--[a-z-]+)"/g)].map((m) => m[1]).sort();
    expect(accepted).toEqual(["--head-sha", "--limit", "--pr", "--repo", "--write"]);
    expect(raw()).toMatch(/reads every round/);
  });

  test.each([
    ["no group", (t: string) => stripJobConcurrency(t)],
    ["no group and no `if:`", (t: string) => stripJobIf(stripJobConcurrency(t))],
  ])("an existing copy with %s gains both on re-scaffold, header moved", (_n, strip) => {
    const current = raw();
    const old = lineCommentProvenance("#").stamp(strip(current));
    expect(old, "the strip did nothing, so this case proves nothing").not.toBe(current);
    const upgraded = renderFile("ai-review-unmeasured.yml", old);
    expect(jobIf(upgraded)).toBe(jobIf(current));
    const hoisted = hoistJobConcurrency(upgraded);
    expect(subKey(hoisted, "concurrency", "group")).toBe(subKey(text(), "concurrency", "group"));
    expect(subKey(hoisted, "concurrency", "cancel-in-progress")).toBe("false");
    const p = lineCommentProvenance("#");
    expect(p.declared(upgraded)).toBe(p.sha(upgraded));
    expect(p.declared(upgraded)).not.toBe(p.declared(old));
  });
});

describe("#4897 — ai-review.yml: a newer push replaces a QUEUED run, never a started one", () => {
  const text = () => renderFile("ai-review.yml");

  test("a newer push to the SAME pull request lands in the SAME group; another pull request does not", () => {
    const t = text();
    expect(groupFor(t, PR5_FIRST)).toBe(groupFor(t, PR5_SECOND));
    expect(groupFor(t, PR5_FIRST)).not.toBe(groupFor(t, PR6));
  });

  test("a started review round is spent budget: cancel-in-progress is false", () => {
    expect(subKey(text(), "concurrency", "cancel-in-progress")).toBe("false");
  });

  test("push and merge_group runs are keyed by sha, as ci.yml's are", () => {
    const t = text();
    const groups = [MAIN_PUSH_A, MAIN_PUSH_B, QUEUE_1, QUEUE_2, QUEUE_SAME_REF_A, QUEUE_SAME_REF_B].map((c) => groupFor(t, c));
    expect(new Set(groups).size, "two commits' runs collapsed into one group").toBe(groups.length);
  });

  test("no pull request run shares a group with a push or queue run", () => {
    const t = text();
    const prGroups = new Set([PR5_FIRST, PR5_SECOND, PR6].map((c) => groupFor(t, c)));
    for (const c of [MAIN_PUSH_A, QUEUE_1, QUEUE_SAME_REF_A]) expect(prGroups.has(groupFor(t, c))).toBe(false);
  });

  test("the group is distinct from the other generated workflows'", () => {
    const groups = ["ai-review.yml", "ai-review-unmeasured.yml", "ci.yml", "gates.yml", "closing-references.yml"].map((f) =>
      groupFor(f === "ai-review-unmeasured.yml" ? hoistJobConcurrency(renderFile(f)) : renderFile(f), PR5_FIRST),
    );
    expect(new Set(groups).size).toBe(groups.length);
  });

  test("an existing copy with no group gains the block on re-scaffold, header moved", () => {
    const current = text();
    const old = lineCommentProvenance("#").stamp(withoutConcurrency(current));
    expect(old, "the strip did nothing, so this case proves nothing").not.toBe(current);
    const upgraded = renderFile("ai-review.yml", old);
    expect(subKey(upgraded, "concurrency", "group")).toBe(subKey(current, "concurrency", "group"));
    expect(subKey(upgraded, "concurrency", "cancel-in-progress")).toBe("false");
    const p = lineCommentProvenance("#");
    expect(p.declared(upgraded)).toBe(p.sha(upgraded));
    expect(p.declared(upgraded)).not.toBe(p.declared(old));
  });
});

describe("#4897 — board-flow.yml and board-intake.yml carry no group, and say why", () => {
  // Each run acts on its TRIGGERING payload (board-flow: the event, its action and
  // the issue's state_reason; board-intake: the event and the pull request's draft
  // flag), not on the item's current state. A run replaced by a newer one for the
  // same item is a write nobody makes: assigned dropped for closed leaves a lane
  // no later event repairs. So no group, and the file names that as the reason.
  test.each(["board-flow.yml", "board-intake.yml"])("%s", (file) => {
    const t = renderFile(file);
    expect(t).not.toMatch(/^concurrency:/m);
    expect(t).toMatch(/^# NO concurrency group \(#4897\): .*triggering payload/m);
  });
});
