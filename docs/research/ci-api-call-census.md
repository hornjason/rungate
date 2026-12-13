---
doc-type: research
status: active
owner: jason
updated: 2026-11-21
governs: "#2596's count of the external API calls this repository's CI makes, taken 2026-11-21 from real runs and counted stubs"
---

# What CI calls, counted

Jason, 2026-11-21: *"we shouldn't be spamming API endpoints if we can find a
better method to batch."* RepoRails was the case he could see: 33 calls a run.
Nobody had counted the rest. This counts them, from what runs recorded about
themselves, never from an estimate.

**The answer, in four lines:**

1. **The two AI reviewers are the cost.** Every pull-request push runs both:
   about 45 model requests and $1.43 a push, about $47 a day. Half of it is
   `claude-review.yml`, a trial whose issue (#630) closed on 2026-10-18.
2. **The test suite is the biggest GitHub caller.** 144 external calls a CI
   run, about 6,500 a day, and two-thirds of them come from one test:
   `test/stage-ladder.test.ts`, which runs every done item's verify command,
   nine of which read the whole board again.
3. **The pinned status issue is the busiest workflow.** 145 runs a day, 106 of
   them cancelled after checking out and installing; each finished one makes
   21 GitHub calls to render.
4. **RepoRails is fixed.** 33 calls a run before #2608; 0 on the first pull
   request run after it (`RepoRails cache: 33 from cache, 0 checked`).

## How it was counted

Two taps write one line per HTTP request into a record, and
`scripts/ci-api-census.ts` counts the record. Neither guesses.

- `scripts/api-call-tap.ts`, a Bun preload, wraps `fetch` — which Octokit and
  every hand-rolled reader here go through — and names the file that asked.
- `bun scripts/ci-api-census.ts --install-gh-tap <dir>` writes a `gh` that runs
  the real one with `GH_DEBUG=1` and moves gh's `* Request to …` lines into the
  record. A `--paginate` is counted page by page.
- A record with no start line is UNMEASURED, never zero.

The reviewers' model requests are read from the result the review action prints
when it finishes (`num_turns`, one request each, and `total_cost_usd`), with
`--model`. How often each workflow ran is read from the Actions API's own list,
with `--runs`.

## How often each workflow runs

`bun scripts/ci-api-census.ts --runs` over the 629 runs created between
2026-11-20T19:00Z and 2026-11-21T19:00Z:

```text
629 runs across 20 workflows
   145  Status — rewrite the pinned "where we are" issue  (issues cancelled 25, push cancelled 15, workflow_run cancelled 66, workflow_run success 39)
    55  Closing references  (pull_request failure 1, pull_request success 54)
    51  AI Review  (pull_request failure 4, pull_request success 32, push success 15)
    51  AI Review Unmeasured  (workflow_run success 51)
    50  Board — one decider writes every lane  (issues success 24, pull_request_target success 26)
    50  CI  (pull_request cancelled 5, pull_request failure 4, pull_request success 26, push failure 1, push success 14)
    50  Gates  (pull_request success 35, push success 15)
    36  Claude review (trial)  (pull_request cancelled 3, pull_request success 32, workflow_dispatch success 1)
    31  Board — keep Ready full from the events the repo already emits  (issues success 31)
    24  Board — reconcile every card against GitHub  (issues success 24)
    21  Criterion label  (issues success 20, schedule success 1)
    17  Board intake  (issues success 6, pull_request_target success 11)
    15  Board conformance — does the board say what the spec says?  (push failure 4, push success 11)
    15  Intake — fix commits  (push success 15)
     7  Consumer issues — give each one a triage verdict  (issues success 6, schedule success 1)
     7  Specs changed — run every opted-in family through the engine  (push failure 2, push success 5)
     1  ADR accepted — place its plan on the board  (push success 1)
     1  Issue closure audit  (schedule success 1)
     1  Phase order — re-link on a milestone change  (issues success 1)
     1  Release  (push success 1)
```

## Calls per run

| Workflow | Runs that day | External calls per run | Source of the per-run figure |
|---|---|---|---|
| AI Review (pull request) | 32 finished | **28.7 model requests**, $0.70 (20–37) | 7 runs' own results: 44922678250, 44924125072, 44924797507, 44927310138, 44934891489, 44935752742, 44938696518 |
| AI Review (push) | 15 | 0 model requests | 5 runs' logs: none printed a result |
| Claude review (trial) | 33 finished | **15.9 model requests**, $0.73 (5–27) | 12 runs' own results: 44917545546 … 44938696475 |
| CI (four shards together) | 45 finished | **144**: 81 GitHub GraphQL, 51 GitHub REST, 12 npm registry | the taps, in one run of all four shards: 44944260453 (#2611, a diagnostic never merged) |
| Status — the pinned issue | 39 finished, 106 cancelled | **21 GitHub** to render; the publish was not run, because it writes | the taps, `status-view.ts --markdown` run locally against the live repository |
| Board conformance | 15 | **6 GitHub** | the taps, locally |
| Gates | 50 | **3 GitHub** (the conformity suite), 0 for spec evidence | the taps, locally |
| Closing references | 55 | **1 GitHub** | the taps, the job's own two commands run locally against PR #2610 |
| Criterion label | 21 | **1–2 GitHub** per step | the taps, each step as a dry run |
| Intake — fix commits | 15 | **0** | the taps, locally |

**Not measured, named rather than guessed:**

- **The four board-writing workflows** — board flow (50 a day), keep Ready full
  (31), reconcile every card (24), board intake (17). Each reads and writes the
  project board, which needs `RUNGATE_PROJECT_TOKEN`; a session does not hold
  it, and their write paths are not runs to take from a laptop.
- **The AI review's GitHub side and AI Review Unmeasured (51 a day)** — they
  post threads and records, so a local run would write.
- **Package downloads.** Every `bunx rungate@<pin>` downloads the package, and
  `bun install` resolves the lockfile, through Bun's native installer, which no
  `fetch` tap sees. The suite's own `fetch`es to the npm registry are counted.

## The three biggest, and what to do about each

### 1. Two AI reviewers on every push — about $47 a day

At the day's counts: AI Review 32 × 28.7 ≈ 918 model requests and 32 × $0.70
≈ $22; the Claude review trial 33 × 15.9 ≈ 525 requests and 33 × $0.73 ≈ $24.

- **End the trial, or make it on-demand.** `claude-review.yml` is hand-written,
  comments only, gates nothing, and the issue it was trialled under closed on
  2026-10-18. Switching it to `workflow_dispatch` removes about half the model
  spend with no change to what blocks a merge. **This is Jason's call** —
  it is his trial and his billing.
- **#1885 (five reviewer passes a round) multiplies the first line.** At 28.7
  requests and $0.70 a pass, five passes plus the merge call is about 150
  requests and $3.50+ a round, about $90–100 a day more at today's volume.
  Approved on 2026-11-21 before these figures existed; worth re-reading
  against them before it is built.

### 2. The test suite — 144 calls a run, 96 of them from one test

Counted with both taps in one CI run of all four shards, every shard green
(run 44944260453); the run before the attribution was added recorded the same
total (44942338089). 145 lines were recorded; one was this PR's own test planting a stand-in request,
fixed here, so a run makes 144. By the file that made them:

```text
   96  test/stage-ladder.test.ts            80 GraphQL (gh) + 16 milestone reads
   10  test/harness-fixed-point.test.ts     repository, branch, protection, secret and variable reads
    8  test/active-workflow.test.ts         4 of them about a repository that does not exist
    8  test/sync-sc-todo-outranks-comment.test.ts   the same
    6  test/distribution-currency.test.ts   npm: the published version and its tarball
   16  nine more files, 1 to 3 each
```

At 45 finished CI runs a day that is 144 × 45 ≈ 6,480 calls.

- **Read the board once per ladder run (#2612).** The ladder runs each done
  item's verify command in turn, and nine of them run `board-conformance
  --produce`, each reading the whole board again. One snapshot, handed to all
  nine, removes most of the 96 — and makes the nine readings describe one
  moment instead of nine.
- **Stop asking GitHub about repositories that do not exist (#2613).** Four
  tests send 12 requests a run to `/repos/o/r` and `/repos/test/repo` on the
  real API and pass on whatever it answers.
- **The npm reads stay.** The distribution tests read the published package on
  purpose — that is what they check — and 12 requests a run to a CDN is not
  the problem.

### 3. The pinned status issue — 145 runs a day

One issue event fanned out (as measured; #3385 removed the `workflow_run`
trigger afterwards): `status-issue.yml` ran on the event itself and again
when each of the three board workflows that the same event started completed.
`cancel-in-progress` then cancels most of them — 106 of 145 — after each has
done a full-history checkout (`fetch-depth: 0`) and a `bun install`. The run
that survives makes 21 GitHub calls to render: 17 GraphQL requests through
`gh` (12 from `scripts/status-view.ts`, 5 from `lib/live-issues.ts`) and 4
REST reads.

- **Stop triggering on `issues` and on board-workflow completion separately.**
  Either is enough to see the change; both start the same render two to four
  times.
- **Batch the render's GraphQL reads.** Most are one question each about the
  same repository; GraphQL lets one request carry several.
- **Skip the publish when the body is unchanged.** The publish already reads
  the pinned issue's body to find it.

## What was found on the way

- **Four tests ask the real GitHub API about repositories that do not exist.**
  12 requests a run, each case passing on GitHub's answer for a missing
  repository (#2613).
- **A cold runner read RepoRails as broken.** The probe's 5-second budget
  killed the CLI's first-run install; fixed in #2610.
- **`BUN_OPTIONS="--preload <path>"` breaks `bun test`.** With a space, Bun
  1.3.14 reads the path as the script to run and `bun test` answers
  `Script not found "test"`. `tapBunOptions` spells it `--preload=<path>`, and
  `test/ci-api-census.test.ts` runs `bun test` under it.

## How to repeat it

```bash
# 1. How often each workflow ran, in a fixed window
gh api --paginate "repos/hornjason/rungate/actions/runs?created=<from>..<to>&per_page=100" \
  --jq '.workflow_runs[] | {id, name, event, conclusion, created_at}' > runs.jsonl
bun scripts/ci-api-census.ts --runs runs.jsonl

# 2. The reviewers' model requests, from their job logs
bun scripts/ci-api-census.ts --model <ai-review job logs>…

# 3. Any command's GitHub and other calls, run through both taps
bun scripts/ci-api-census.ts --install-gh-tap /tmp/gh-tap
echo API-TAP-START > /tmp/rec.log
PATH="/tmp/gh-tap:$PATH" BUN_OPTIONS="--preload=$PWD/scripts/api-call-tap.ts" \
  RUNGATE_API_TAP=/tmp/rec.log bun scripts/status-view.ts --markdown --repo hornjason/rungate
bun scripts/ci-api-census.ts /tmp/rec.log
```

For the suite in CI, the same two taps were turned on through the suite job's
own extension point, `scripts/ci-setup.sh`, on a diagnostic branch, and each
shard printed its record when `bun test` finished; the census then read the
four job logs.

## Follow-ups

| Caller | What happens next |
|---|---|
| The Claude review trial | **Jason's call**: keep it, make it on-demand, or end it. About $24 a day; its issue closed 2026-10-18. |
| #1885, five reviewer passes a round | Approved 2026-11-21, not started. About $90–100 a day more at today's volume; worth re-reading against these figures first. |
| The stage ladder's nine board readings | #2612 |
| Four tests that reach the real API with made-up repositories | #2613 |
| The pinned status issue's fan-out and its 21-call render | Not filed. It moves no SUCCESS.md claim — it is cleanup — and the filing gate refuses an issue that names none, rightly. Ready to build the moment Jason asks for it. |
| The four board-writing workflows, unmeasured | Not filed. Counting them needs the project token in a run, the way the suite was counted here: the same two taps, turned on for one run. |
| RepoRails | Done: #2608 and #2610. |

## 2026-12-11 — what rungate-bot's core bucket spent in one window (#4396)

The 2026-11-21 count above predates #3595's token split. #4396 asks what a
`RUNGATE_PROJECT_TOKEN` run spends on the rungate-bot identity, because the
bucket (5,000 core REST an hour) read as spent three hours running. This
section counts one window; it changes no workflow.

**The result: the spend did not recur in this window.** rungate-bot's core
`used` was 592 of 5,000 at 17:40:23Z, 11 s before the reset. The
"about 3,700 unaccounted" of the issue is **not reproduced: a quiet window**.
What would reproduce it is a window that exhausts the bucket, read the same
way. The 10% reconciliation against 5,000 is therefore not met, and not
meetable here.

### The window and the readings

- **Window:** 2026-12-11 16:40:34Z to 17:40:34Z (core resets at 17:40:34Z).
  `gh api rate_limit` (free) was sampled every 2 minutes. One reading
  precedes the series, 69 used at 16:43:25Z; the series starts at 16:46:09Z
  (98 used). The earlier two windows of the "three hours running" were not
  sampled at all: UNMEASURED.
- **Bucket:** core `used` 98 at 16:46:09Z, 366 at 17:08:15Z, 567 at
  17:24:20Z, 592 at 17:40:23Z. The final figure is not readable after the
  reset. GraphQL runs its own window (16:47:52Z to 17:47:52Z): 412 points at
  17:40:23Z. These are points, not calls.
- **nuc01 gh-shim ledger,** rungate-bot, same window, minus `auth token`
  and `rate_limit`: 1,967 lines, of which 792 are cached, with REST 931 and
  GraphQL 259 as the ledger's own totals. By caller (REST units, except the
  GraphQL figure): `(none)` 526 REST and 256 GraphQL; `events.ts` 219;
  `fleet-status.ts` 114; `pr-watch.ts` 58; `ready.ts` 14.
- **The ledger's REST (931) is more than the bucket's 592** over the whole
  window, so the window total leaves no unledgered REST: the ledger
  overcounts. By 2-minute interval 17:14Z to 17:18Z reads ledger 476
  against bucket 163. The overcount can hide spend: in other intervals the
  bucket rose more than the ledger (16:48Z 28 against 17, 16:50Z 25 against
  5, 17:10Z 10 against 0), so a per-interval unledgered REST spend is not
  excluded. The GraphQL bucket's 412 points exceed the ledger's 259 calls
  and are not reconciled. The cause of the overcount is not established; a
  long call written at its end, or a 304 inside a line not marked cached,
  are guesses, not findings.
- **The laptop's ledger** is not reachable from nuc01: UNMEASURED.

### Runs created in the window (`scripts/ci-api-census.ts --runs`)

rungate 126 runs, fleetglass 87. The PAT workflows among them, with the
conclusions that bear on cost: Hold 9 of 10 runs `skipped`, 1 `success`;
Consumer issues 3 of 5 `skipped`, 1 `cancelled`, 1 `success`; Status 5 of 13
`cancelled`, 8 `success`; Board conformance 3 of 3 `failure`; Board — keep
Ready full 1 `cancelled`, 10 `success`; the other rows all `success`
(CI's own conclusions were not split out). The products below
multiply a tapped run by every run, so they overstate where a run was
skipped or cancelled early. fleetglass conclusions were not read:
UNMEASURED.

| rungate workflow (event) | Runs |
|---|---|
| Board — keep Ready full (issues) | 11 |
| Status — pinned issue (issues 10, push 3) | 13 |
| Board — Hold comment (issue_comment) | 10 |
| Board — one decider (issues 4, pull_request_target 3) | 7 |
| Board live readings (push 3, schedule 2) | 5 |
| Consumer issues (issues) | 5 |
| Board — reconcile every card (issues) | 4 |
| Board conformance (push) | 3 |
| Criterion label (issues) | 3 |
| Board intake (issues) | 1 |
| Phase order (issues) | 1 |
| CI (pull_request 5, push 3) | 8 |

fleetglass: Board — keep Ready full 11, Board — one decider 10 (issues 5,
pull_request_target 5), Criterion label 5, Consumer issues 6, Board intake 4.
No fleetglass workflow was tapped: UNMEASURED by name, and a fleetglass run's
calls are not added to the table below. The other runs (Gates, AI Review,
AI Review Answered, AI Review Unmeasured, Closing references, CodeQL, CI
reading, Reviewer eval) hold no `RUNGATE_PROJECT_TOKEN`.

### Calls on the PAT per run, and times the window's runs

One `workflow_dispatch` run of each workflow on a diagnostic branch
(`diag/4396-taps`, never merged), with both taps on and each record labelled
by token: `job` is the job's `ghs_` token (not rungate-bot's bucket), `ghp_`
the PAT (rungate-bot). A dispatch run can take a different path from the
event run; every row says which path it is.

| Workflow | Tap run | PAT GraphQL | PAT REST | Runs | PAT GraphQL × runs | PAT REST × runs |
|---|---|---|---|---|---|---|
| board-live-readings | 48839625797 | 40 | 0 | 5 | 200 | 0 |
| board-sweep | 48839695285 | 28 | 1 (gate) | 4 | 112 | 4 |
| Status | 48840297273 | 29 | 0 | 13 | 377 | 0 |
| Phase order | 48840166225 | 51 | 0 | 1 | 51 | 0 |
| board-conformance | 48839558812 | 3 | 0 | 3 | 9 | 0 |
| Criterion label | 48840102542 | 0 | 0 | 3 | 0 | 0 |
| CI, `ghp_` share of the suite | 48839451133 | 8 | 0 | 8 | 64 | 0 |
| board-flow | local event tap, not CI | 2 | 1 | 7 | 14 | 7 |
| board-ready (`--top-up`) | local event tap, not CI | 49 | 6 | 11 | 539 | 66 |
| board-hold | 48839970849, jobs skipped | UNMEASURED | UNMEASURED | 10 | UNMEASURED | UNMEASURED |
| consumer-intake | 48840036289, jobs skipped | UNMEASURED | UNMEASURED | 5 | UNMEASURED | UNMEASURED |
| board-intake | 48839904785, `startup_failure` | UNMEASURED | 1 (gate, static) | 1 | UNMEASURED | 1 |
| adr-accepted | 48840364582, dispatch path calls 0 | UNMEASURED | UNMEASURED | 0 | — | — |
| specs-placed | 48840231801, tap never started | UNMEASURED | UNMEASURED | 0 | — | — |
| board-walkthrough | 48840431191, failed, no lines | UNMEASURED | UNMEASURED | 0 | — | — |
| fleetglass (all five) | not tapped | UNMEASURED | UNMEASURED | 36 | UNMEASURED | UNMEASURED |

How to read it:

- **Finding: the PAT spends GraphQL, not core REST.** In every CI-tapped
  workflow no PAT REST call appeared; the REST in those tap records came
  from `job` tokens, which are not rungate-bot's bucket. The one PAT REST
  call every board workflow makes is the step "May the acting identity move
  the board?" (`collaborators/<actor>/permission`, board-flow, board-intake,
  board-ready, board-sweep; skipped when the actor is the owner). It sits
  before the tap, so it is a **static count**, not a tap record (board-sweep
  1, board-intake 1). The board-flow and board-ready rows are **local taps
  run with the bot's own token**, so their REST is counted but its token
  split is unknown (board-ready: 1 permission and 5 `issues/{n}/comments`).
  Summed, those REST calls for the window are **at least 78 units**
  (4 + 7 + 66 + 1, from the table), a floor: board-hold, consumer-intake,
  fleetglass and the untapped workflows are not in it. Against 592 on the
  bucket, the tapped part is small.
- **The GraphQL product (about 1,366 calls) is above the bucket's 412
  points,** so it overstates. Board-ready's 539 is a local upper bound from
  `--top-up`, which the issue-event runs may not take. The cause is not
  established. GraphQL is a separate bucket and is not the one that ran out.
- **Not counted in the table:** board-flow, board-intake and board-ready on
  `workflow_dispatch`. board-flow and board-intake end in `startup_failure`
  with a cause the API does not show; board-ready's dispatch with no `mode`
  exits 1 before reading anything (run 48839767673, 0 calls).
- **A tapped run is one path.** A run that early-exits (a status rewrite with
  nothing to change) costs less than its dispatch run.

### The suite on the PAT, per test file (CI run 48839451133)

Four `test-shard` jobs printed a tap record; the four `test-no-network` jobs
printed none (3 of the 4 logs held no tap print; the fourth log was not
readable, a BlobNotFound): UNMEASURED by name. The shards failed with the
taps on; the records were printed regardless, and the failures are not read
here. `test/live-sources.test.ts` shows 4 REST calls under a fake token
(`other-x`) against a made-up repository; they are not the PAT and are left
out of the table.

| Test file | `ghp_` (PAT) | job token (`ghs_`) |
|---|---|---|
| `test/stage-ladder.test.ts` | GraphQL 8 | GraphQL 8, REST 4 |
| `test/harness-fixed-point.test.ts` | 0 | REST 10 |
| `test/setup-steps.test.ts` | 0 | GraphQL 4, root 4 |
| `test/adoption-issues.test.ts` | 0 | GraphQL 1 |
| `test/finding-promotion.test.ts` | 0 | GraphQL 1 |

The suite's whole share on the PAT is **8 GraphQL calls and 0 REST, all from
`test/stage-ladder.test.ts`**, against 96 calls from that file on the old
count above. #3595's split moved its repository reads to the job token;
only the board reads still land on the PAT.

### What this answers, and what it leaves

1. The window spent 592 core units. The nuc01 ledger's window total (931)
   covers it, and the tapped PAT workflows account for at least 78 of it.
   Whether any interval had unledgered spend is not excluded (see the
   interval readings above); nothing in the window total needs an unseen
   caller.
2. The "about 3,700" is not shown here. It is not disproved: the windows that
   ran out were not sampled.
3. To reproduce it, run the same 2-minute `rate_limit` sample through a
   window that exhausts the bucket, and diff it against the ledger of each
   machine per interval. This needs the laptop's ledger as well.

Records: tap runs are on branch `diag/4396-taps`; the run ids are in the
tables above.
