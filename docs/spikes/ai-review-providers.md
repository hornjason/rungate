---
doc-type: research
governs: lib/scaffold/ai-review-step.ts
created: 2026-12-06
status: active
owner: jason
updated: 2026-12-06
---

# Spike: AI review providers for consumers, and a switch-over runbook if Vertex access ends

Issue #3870. Serves Claim 5 in SUCCESS.md (another architect can install and
upgrade it). It feeds step 7 of the consumer setup ADR (#3869), the AI-review
provider option.

Jason asked on 2026-12-05: "what happens if I ever move off vertex/redhat
account? also, consumers wont have this so can we have a spike on other
options we can use?"

## What was measured, and what was not

Every reading below is tagged. **READ** means read from this tree today.
**MEASURED** means a run produced it, on the date given. **VENDOR** means a
vendor's own published statement as the author knew it, not re-fetched during
this spike: verify it against the vendor's page before a consumer relies on it.
**UNMEASURED** carries its reason.

This spike ran with no Anthropic, AWS or subscription credential, and a GitHub
account without admin on the repositories. So no new review ran through any
provider, branch protection could not be read, and the 10-round cost
measurement the issue asked for exists for one option only, from an earlier
audit, on a different sample (see Cost).

## How the job picks a provider (READ)

The generated `ai-review.yml` resolves one mode and hands the review action
only that credential (`AI_REVIEW_AUTH_PRECEDENCE`, `docs/guides/AI-REVIEW.md`):

1. `vertex`, when the consumer's `.claude/rungate/config.json` has a valid
   `ci.vertex` (`project`, `workloadIdentityProvider`, optional `region` and
   `model`). It is read when the workflow is generated and emitted as literals.
   A block the scaffold cannot use is refused whole, and the job falls through
   to the secrets.
2. `oauth`, when the secret `CLAUDE_CODE_OAUTH_TOKEN` is set.
3. `api-key`, when the secret `ANTHROPIC_API_KEY` is set.
4. `none`.

Both secrets set: OAuth wins and the API key is never passed on. The check is
always named `ai-review`, whichever mode ran. Bedrock is not resolved: ADR-025
says the action supports Bedrock, Foundry and Anthropic's workload identity
federation, and the job "resolves none", to be added when a consumer asks.
`scripts/nightly-review.ts` carries its own mode resolution, so a new mode
would likely need an edit there too (the author's inference). It differs in one
way that matters here: it uses Vertex only if the federation step succeeded and
otherwise falls through to OAuth and then the API key. So if Vertex access
ends, the nightly review survives on a secret and the pull-request job does
not, because the pull-request job emits `vertex` as a generated literal with no
fallback.

## The options

### 1. Anthropic API key

**Setup.** Create an API key in an Anthropic Console organisation, then
`gh secret set ANTHROPIC_API_KEY` on the repository (or organisation). Leave
`ci.vertex` unset and set no OAuth secret. Re-run the scaffold only if the
workflow predates the credential steps. No Claude GitHub App is needed: the job
gives the action its own `GITHUB_TOKEN`.

**Cost per PR.** UNMEASURED on this path: no key was available to this lane. The
only measurement is the Vertex one below. The token counts are the same
whichever provider bills them, so the estimate is the same token volume at
Anthropic's list price for `claude-haiku-5-5`. Check the price on the bill you
pay.

**Rate limits and what a hit does.** VENDOR: limits are per organisation and
per tier, in requests and in input and output tokens per minute. READ: the job
has no special handling for a 429 or a quota error. It lands in the same
branch as any action that did not complete: the review step fails, no execution
file is written, one spare run per round is tried (CRC-B14), and then the job
exits 1 with "no AI review ran ... UNMEASURED, not a passing review". With
`ai-review` required, that blocks the merge until a rerun succeeds or the
`ai-review-override` label is applied. There is no fallback to another
credential.

**Data handling.** VENDOR: the commercial API does not train on inputs or
outputs by default, and keeps API logs for a limited period (30 days when the
author last read it), with zero-retention available by arrangement. READ: the
diff reaches Anthropic as the prompt; rungate keeps the execution artifact for
one day, and only for diagnosing UNMEASURED (artifacts on public repositories
are world-readable).

### 2. Claude subscription OAuth token (`claude setup-token`)

**Setup.** One person with a Claude plan (the audit lists Pro, Max, Ultra, Team
or Enterprise) runs `claude setup-token`, then
`gh secret set CLAUDE_CODE_OAUTH_TOKEN` with the output.

**Cost per PR.** UNMEASURED, and not a per-token cost in any case: there is no
per-token bill. Reviews spend the token owner's usage limits, shared with
their own use of Claude, whoever opened the pull request. At roughly 2.7
rounds per PR and 3 runs per round, a busy repository is a standing draw on
one person's plan.

**Rate limits and what a hit does.** VENDOR: subscription limits are rolling
usage windows plus weekly caps, and they are not published as fixed numbers.
READ: a hit fails the step the same way as option 1, so the required check goes
red and blocks every merge on the repository until the window resets. This is
the option most likely to block a team at an awkward moment, because the same
limit is also what the token owner's own sessions use.

**Data handling.** VENDOR: consumer plan data terms differ from commercial
terms: training depends on a setting on the owner's account, and retention is
longer when it is allowed. Whether a given plan's terms permit CI use of the
token for a team's code is the consumer's to check. This is the only option
where a person's account setting, not the repository's, decides the data
terms.

**Other cost.** The token belongs to one person. If they leave, change plan or
revoke it, every review on the repository fails, with no one else holding the
credential.

### 3. Vertex through Workload Identity Federation

**Setup (READ).** A Google Cloud project with Claude enabled in the Model
Garden, a Workload Identity pool and provider trusting the GitHub repository's
OIDC identity, a service account the provider may impersonate with the Vertex
AI user role, then `ci.vertex` in `.claude/rungate/config.json`
(`project`, `workloadIdentityProvider`, optionally `region` and `model`) and a
re-scaffold. No secret is stored anywhere: a permanent service-account key was
removed on purpose, because the action writes it into the workspace an
autonomous reviewer then reads. `AI-REVIEW.md` gives the table and no
step-by-step for the Google side, which is a gap for a consumer with no Google
Cloud experience.

**Cost per PR (MEASURED, one repository, replay).** On 2026-11-22
(`docs/research/ai-review-audit.md`, replayed through Vertex at location
`global`): `claude-haiku-5-5` $0.016 per run, found 8 of 11 known defects on
each of 3 runs; the earlier default `claude-sonnet-5` $0.60 to $0.70 per run.
Three runs per round gives $0.05 per round on Haiku. Rounds per PR averaged 2.7
(737 runs over 273 branches, 2026-11-14 to 2026-11-22). So about $0.13 per PR
on Haiku. The audit's own Sonnet figure of about $1.88 per PR is $0.70 times
2.7 with one run per round, the older job shape; on today's three runs per
round Sonnet would be about $5.6. The 2.7 was also counted under that older
shape. This is an estimate from a replay, not 10 live rounds, and it is the
only figure in this report that was measured at all.

**Rate limits and what a hit does.** READ, from a comment in the scaffold: the
default region moved to `global` because `us-east5` returned 429 on a quota.
Quota is per project and region. A hit fails the check the same way as above.

**Data handling.** VENDOR: Google Cloud's terms govern; Google states it does
not use customer data to train models, and prompt caching and abuse
monitoring have their own retention terms for partner models. Billing and
logs sit in the consumer's own project.

### 4. Bedrock

**Setup.** Not available. The job resolves no Bedrock mode (READ). Adding it
means, by this author's reading of the code layout and not stated anywhere in
the repository: a new auth mode in the mode step and in
`scripts/nightly-review.ts`, an AWS credential step (OIDC role assumption to
avoid a stored key, matching the Vertex reasoning), the action's Bedrock input
and environment on the review step, a Bedrock model-id mapping, and a
resolution test as ADR-025 requires. The action itself supports it.

**Cost per PR.** UNMEASURED: not wired, so there is nothing to run. Bedrock
bills Claude tokens at AWS list price per model.

**Rate limits.** VENDOR: per account and region tokens-per-minute and
requests-per-minute quotas, raised by request. A hit would fail the check like
the others once wired.

**Data handling.** VENDOR: AWS states Bedrock does not store prompts or
completions or use them to train, and data stays in the chosen region.

**Verdict.** Worth adding only for a consumer who already has AWS and asks, as
ADR-025 already says. It is not a default.

### 5. No AI review

**Setup.** Nothing. This is the scaffold's state today (READ): with no
credential the mode is `none`, no review runs, nothing is spent, the job writes
an UNMEASURED warning annotation, and the check PASSES. Setting the repository
variable `RUNGATE_REQUIRE_AI_REVIEW` to exactly `true` makes it fail instead.

**Cost per PR.** None.

**Rate limits.** None.

**Data handling.** The diff goes nowhere.

**The risk.** A green `ai-review` on such a tree means "no review", not
"reviewed". A fork pull request also gets no secrets, so it resolves to
`none` and passes UNMEASURED; this is this author's inference from the
`pull_request` trigger, not a stated behaviour. The check's own annotation says
UNMEASURED, but a consumer who only reads the check mark will not see it.

## Which option the scaffold should default to for a new consumer

**Recommendation: keep `none` as the state a scaffold leaves behind, and name
the Anthropic API key as the provider the setup ADR tells a new consumer to
add.** Reasons, in order of weight:

- It needs no cloud project, no WIF, no AWS account: one secret.
- It is billed per token to the consumer's own account, so the cost scales with
  use and is visible on a bill. The estimate is about $0.13 per PR on the
  default Haiku model, to be confirmed on a first real bill (UNMEASURED here).
- It does not depend on one person's plan. OAuth does, and its limits are
  shared with that person's own work, so a hit blocks a team.
- It carries commercial data terms, which a team can point to.
- The code path already exists, is tested, and sits below Vertex and OAuth in
  precedence, so nothing changes for the three current repositories.

The setup ADR should also say that a consumer who sets a key should set
`RUNGATE_REQUIRE_AI_REVIEW` to `true` at the same time. Without it, a revoked
key or a fork PR turns the required check into a pass that reviewed nothing.
Vertex is the option for a consumer who already has a Google Cloud contract;
OAuth is for a solo developer who accepts the limit and the single point of
ownership.

## Switch-over runbook: Vertex `jhorn-pai` access ends

Scope: rungate, asaCommandCenter and fleetglass. All three review on Vertex in
`jhorn-pai`, and `ai-review` is a required check on each `main` (the issue
says so; the spec `specs/CODE-REVIEW-CONVERGENCE-SPEC.md` recorded `test` and
`ai-review` as required on rungate `main` on 2026-10-23). UNMEASURED today:
branch protection could not be read by this account, which has no admin
permission on the repositories, and the other two repositories' config was not
read.

### What happens when access ends

If access ends, a credential is present and the action cannot authenticate.
That is the "action did not complete" branch: the job exits 1 on every tree,
whatever `RUNGATE_REQUIRE_AI_REVIEW` says, and the single spare run fails the
same way. Every pull request in all three repositories goes red on a required
check. Nothing falls back to a secret, because `ci.vertex` outranks them.

### The trap

The fix is a pull request (remove or change `ci.vertex`, re-scaffold), and it
regenerates `ai-review.yml`. READ: the review action refuses to run when the
workflow file differs from the copy on the default branch, so a pull request
that edits the workflow produces no findings payload, by design, and the job
goes red ("UNMEASURED, not a passing review"). The scaffold's own comment says
that without a waiver the file "can never be changed again, including to fix
it". So the fix PR will not go green on the new credential, however well the
secret is set. This is the expected route, not an edge case:

- The `ai-review-override` label turns that red into a pass, records WAIVED,
  and disarms auto-merge, so the merge is manual. Anyone with write can apply
  it. It is attribution and not gatekeeping, and it survives later pushes, so
  remove it after the merge.
- Whether the new mode would have authenticated is then not tested by that PR.
  The first PR after the merge is the first run of the new workflow.

### Order of steps

Do 1 and 2 now, while Vertex still works. After access ends, the only step
that costs time is 4.

1. **Prepare a second credential in each repository, unused.** Set
   `ANTHROPIC_API_KEY` as a secret on each of the three repositories from an
   Anthropic Console account that is not the employer's. It is inert while
   `ci.vertex` is set, because Vertex outranks it. Confirm nothing else uses
   the name.
2. **Rehearse the two halves on one repository.** First, draft the pull
   request that removes `ci.vertex` and re-scaffolds, and confirm its
   `ai-review` goes red by design and that the label waives it; close it
   unmerged. Second, to see the API key authenticate, run the job in a
   throwaway repository with only the secret set, since a workflow-editing PR
   cannot show it. Neither has been run in this spike.
3. **The day access ends: stop the bleed.** Tell the lanes. Merges are blocked
   everywhere, so pause auto-merge arming rather than letting pull requests
   pile up red.
4. **Re-point, repository by repository, rungate first.** In each, open the
   PR from step 2 (remove `ci.vertex`, re-scaffold, commit the regenerated
   `ai-review.yml`), apply `ai-review-override` to that one PR, and merge by
   hand: the label disarms auto-merge. Then remove the label.
5. **Rebase the pull requests that were blocked.** Their next push runs the
   merged workflow, which is the first real run on the API key; if it fails,
   read the job's error before assuming the key is wrong.
6. **Set `RUNGATE_REQUIRE_AI_REVIEW` to `true`** on each repository once the
   key is confirmed, so a missing key fails rather than passing.
7. **Re-measure cost** on the first real bills, since the estimate is Vertex's.

### If it must be faster than a pull request

An administrator can temporarily remove `ai-review` from the required checks on
`main`, or merge with admin rights where `enforce_admins` allows it. That needs
a person with admin on each repository: this lane has none, so the step is
named, not run. Restore the requirement afterwards, and read it back from the
API rather than from the settings page.

### Context: the lanes use the same project

The lanes themselves run Claude Code on the same employer Vertex project
(agent-workbench OPERATING-MODEL §6.1, per the issue; that file was not
available in this checkout and was not read). That is a larger exposure than AI
review: if access ends, the workers that write the pull requests stop, and AI
review is the smaller of the two problems. This runbook keeps merges moving. It
does not keep the lanes running. A plan for that sits in the agent-workbench
repository and is out of scope here.

## What a consumer can do beside the generated job

ADR-025 lists CodeRabbit, Qodo PR-Agent and Greptile as unmeasured
alternatives a consumer may run beside the generated job. They were not
evaluated in this spike.

## Gaps this spike leaves open

- Cost on the API-key and OAuth paths, and 10 live review rounds on any path:
  UNMEASURED (no credential in this lane).
- Every VENDOR line for data handling, limits and retention: unverified here.
- Branch protection on all three repositories: UNMEASURED (no admin).
- The two rehearsals in step 2 of the runbook: that the label waives the fix
  PR, and that the API key authenticates once the workflow is merged.
- `docs/research/ai-review-audit.md` says the API key wins when both secrets are
  set; the code and `AI-REVIEW.md` say OAuth wins.
