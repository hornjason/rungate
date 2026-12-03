---
doc-type: adr
status: accepted
created: 2026-12-03
updated: 2026-12-03
---

# ADR-041 — `rungate fleet init` scaffolds the agent org, and a rule the fleet keeps is promoted to consumers by a pull request

## Status

**Written 2026-12-03 with `status: accepted` set for Jason's merge, which is the acceptance** (`.claude/rules/alignment-process.md`, step 2). Filed as #3436. The two decisions behind it are Jason's: the fleet comes from rungate ("yes options a", history.jsonl 1796153612735; "yes fleet", 1796154079288), and a fleet rule has a lifecycle that reaches consumers ("those should go into rungate scaffolding but it has its own lifecycle right? we need a strategy of how to integrate with all this", 1796232673545). Worker rg-w161 drafted the mechanism below. Decisions 1-9 are that draft, the shape Jason is asked to accept or change at merge. Nothing is built until the merge. It departs from step 2's "criteria in the spec" on purpose: the governing spec does not exist yet, so writing it is the first issue after the merge (Criteria, Decomposition).

## Context

The agent org that works rungate and asaCommandCenter lives in Jason's private workbench (`~/.claude`, the `agent-workbench` repo), not in rungate. Read on 2026-12-03:

| What | Where it lives today | Personal or fleet |
|---|---|---|
| Role files: Coordinator, Decisions, Steward, Builder | `~/.claude/agents/{Coordinator,Decisions,Steward,Builder}.md` | fleet |
| Worker and shepherd briefs | `~/.claude/coordinator/{worker,shepherd}-brief.md` | fleet |
| Dispatch, events, role-change watch, PR watch, watchdog | `~/.claude/coordinator/{dispatch,events,role,pr-watch,watchdog}.ts` | fleet |
| The watchdog's launch file | `~/.claude/coordinator/launchd/com.pai.coord-watchdog.plist` | fleet |
| Readout and retro | `~/.claude/scripts/health/{readout,retro,series}.ts`, `retro-brief.md` | fleet |
| Lane files and the approvals file | `~/.rungate/coord/lanes/*.json`, `~/.rungate/coord/approvals.md`, `approvals/<owner>__<repo>.md` | fleet shape, one machine's values (the lane's account, worker count, Jason's quoted approvals) |
| The playbook of adopted rules | `~/.claude/docs/PLAYBOOK.md`, 15 rows (P-001..P-015) | fleet |
| Jason's rules, memory, skills, `~/.pai/hooks` | `~/.claude`, `~/.pai` | personal |

Rungate itself has no `fleet` command. It has `fleet-view` (`work-status`'s sibling in the command registry) and a scaffold (`lib/scaffold/`) that already knows how to own a file in a consumer: regenerate it on every re-scaffold, carry a consumer's own text forward under a `## Project-owned` heading (`lib/scaffold/marked-section.ts`, SC-2769), and stamp a generated rule file with the sha of the body it wrote so a hand edit is detected (`lib/rule-provenance.ts`, #370).

Today a rule takes effect in the workbench and stops there. The playbook says so in its own table: a rule enforced in a role file reaches a session within minutes; one in rungate's `AGENTS.md` or `.claude/rules/` reaches consumers "through `rungate scaffold` after a release". Nothing moves a rule from the first kind to the second, and nothing counts how many are on trial: on 2026-12-03 six playbook rows have a status beginning "trial since" (P-001, P-003, P-004, P-005, P-011, P-015) against Jason's cap of 5 (history.jsonl 1796230559781). One of them, P-015, was graded the same day ("Kept with a limit"), so a reader counts five or six and nothing says which: the cap is a sentence in the playbook's preamble that no check reads.

How a consumer receives a rungate release is already decided and does not need re-deciding. ADR-031 has Renovate open a weekly pull request for a rungate bump and a generated workflow, `rungate-upgrade.yml`, push the re-scaffold onto that branch (`RUNGATE_UPGRADE_TOKEN`; without it the bump arrives pin-only and a session completes it). A completed bump edits workflows, so a consumer whose approve-on-green skips such changes leaves it to a human (ADR-031, decision 4). A rungate release is still cut by hand, in the order `docs/guides/RELEASING.md` fixes, on a pushed `v*` tag (`.github/workflows/release.yml`). ADR-036 (open as #3314) adds a release-candidate step before `latest`.

The bootstrap's own design is on agent-workbench #622 and in the workbench's `docs/BOOTSTRAP-FLOW-DRAFT.md`: one command on a fresh machine, only the logins by hand, repo-level schedules as GitHub Actions workflows and fleet-level work in one cross-platform Bun process, with a launchd/systemd/Task Scheduler adapter optional. This ADR takes that design's step 3 and its step list, and does not reopen the rest. Rungate has no `bootstrap` command today: that command is agent-workbench #622's, and decision 9 only fixes what its fleet step does.

## Decision

Once every row shipped from this ADR exists:

- `bunx rungate fleet init` writes the fleet's role files, briefs, lane and approval templates, launch-file template, and the playbook into a project, as scaffold-owned files under the scaffold's existing ownership rules. Jason's rules, memory and skills are not written, read or named by it.
- A rule is **on trial** in the workbench with a playbook row, graded by the retro against its own number, then **kept** (and promoted to rungate by a pull request) or **reverted**. A promoted rule reaches a consumer in the next rungate release, through the Renovate bump pull request ADR-031 decides (its generator is shipped, SC-2824 ticked; the Renovate config, SC-2823, is not), and shows in `.rungate/fleet/RULES.md` with the version that introduced it. Retirement is the same pull request with the rule removed.
- After promotion each rule is enforced in exactly one of three places, named in its row: code, a scaffolded role or brief file, or `.claude/rules/`.

## Decisions

1. **`fleet init` is a subcommand of the one `rungate` package, and it writes only what a fleet needs — drafter's recommendation, on Jason's "yes fleet".** It writes, under the consumer's repository only (`~/.rungate/coord/` is the bootstrap's, decision 9):
   - **Role files:** `Coordinator.md`, `Decisions.md`, `Steward.md` and `Builder.md`, into `.claude/agents/` (the folder Claude Code loads agents from). Not the ship pipeline's `marcus`, `quinn`, `rook` and `discovery` roles, which `.claude/agents/` already holds and which are suspended in direct-ship mode.
   - **Briefs:** `worker-brief.md`, `shepherd-brief.md`, `retro-brief.md`, under `.claude/fleet/briefs/`.
   - **The runtime:** `dispatch`, `events`, `role`, `pr-watch` and `watchdog` as TypeScript under rungate's `lib/fleet/`, run as `bunx rungate fleet <verb>`, not copied into the consumer. A role file calls the verb; a fix to dispatch then reaches a consumer by version, not by a file that drifts. The readout and retro (`readout`, `retro`, `series`) move the same way.
   - **Templates with no secrets:** `.rungate/fleet/lane.template.json` (repository, folder, account, worker count, enabled, scope text) and `approvals.template.md` (a header and the format of a quoted approval, no approvals), regenerated like the other fleet files. `fleet init` does not write into `~/.rungate/coord/`: the bootstrap writes `lanes/<name>.json` and `approvals/<owner>__<repo>.md` from the templates, once, with a person's values (decision 9). A lane file never carries a token: the account is a login name, and the token is read from `gh`'s own keyring at run time, as the watchdog does today.
   - **The watchdog's launch file:** a template for the OS adapter (macOS launchd first, the one that exists), written to the project and never installed by `fleet init`. Installing it is a bootstrap step the person approves. `bunx rungate fleet up`, the cross-platform process, is the default start (workbench `BOOTSTRAP-FLOW-DRAFT.md`, decided 2026-12-01).
   - **The playbook:** `.rungate/fleet/PLAYBOOK.md`, the promoted rows only, generated from the rule table in decision 4.

   **What stays personal, and `fleet init` never touches:** Jason's `CLAUDE.md` rules, his memory folder, his skills, `~/.pai/hooks`, and the rows still on trial. A trial row lives in the workbench's playbook only, so a consumer never carries an unproven rule.

2. **`fleet init` obeys the scaffold's ownership model, so a re-run is safe — drafter's recommendation.** Every file it writes is one of the classes `lib/scaffold/owned-files.ts` already names: regenerated, or create-only (`WriteStrategy` `create-only`), or never rewritten. Role files and briefs are regenerated with the scaffold's existing `section-preserving` rule: a consumer's additions live under `## Project Constraints` (`BRIEF_CONSTRAINTS_SECTION`) and are carried forward, and an edit outside that section is rewritten on the next run, as it is for every other brief today, not refused. The playbook and `RULES.md` are regenerated whole and carry nothing of the consumer's. (`## Project-owned` is the heading for rule files only.) The lane and approval templates are regenerated; the files the bootstrap writes from them are create-only, because they hold a machine's values. `fleet init` run twice over the same tree is byte-identical (the property SC-1946 states for the scaffold).

3. **The lifecycle has four transitions, and each has one trigger that a tool reads — drafter's recommendation, on Jason's description (1796232673545, 1796230559781).**

   | Transition | Trigger | What happens |
   |---|---|---|
   | **Trial** | the helm puts the rule into force in the workbench | a playbook row is added in the same commit, with its id, evidence, the file that enforces it and the **number** that should move. A sixth is not stopped at the commit: the retro (decision 8) refuses a table with more than 5 trial rows at its next run, and the helm's own step is to count before adding. |
   | **Keep or revert** | the retro, each run | it grades the row's number against its normal range (XmR, `series.ts`, P-006) on system-of-record numbers only, beside one guardrail number. "Helped" (the number moved the right way beyond its normal range, guardrail steady) resolves the row to **kept**. "Hurt", or "no movement for N points" on a rule that is meant to move a number, reverts the commit (one `git revert`). A rule that prevents an event is graded the other way round: the event stays at zero and the rule's own check fires at least once in the window means **kept**; zero with the check never firing is the Retire trigger, not a revert; for a row still on trial (no `templates/fleet/rules.json` entry yet) Retire means the retro reverts the commit that put it in force, the same action as a revert. A row with too few points stays on trial and counts against the 5. |
   | **Promote** | a row turns **kept** | a pull request into rungate adds the rule where decision 5 says, adds its row to `templates/fleet/rules.json`, and ticks nothing it cannot test. The retro opens no pull request itself: the helm files the issue and a worker ships it. |
   | **Retire** | the rule's check or line has not fired for N retro windows (it is never reached), or the code it names is removed | the same pull request in reverse: the rule leaves its enforcing file, its row in `templates/fleet/rules.json` gains `retired: <version>` and stays, and the workbench playbook's row moves to Retired with the date and reason. |

   Who may do what: the helm adds and reverts trial rows (they bind only the workbench). A promotion or retirement is a rungate pull request, so it passes the repository's checks and the AI review like any other change to a gate or a rule; step 2 of `.claude/rules/alignment-process.md` makes a rule or gate change an ADR. This ADR therefore proposes that Jason's merge of it is the step-2 approval for any promotion or retirement that follows decision 3, each citing its `P-NNN` id; a promotion that changes a gate or a rule a consumer cannot opt out of is outside that and gets its own ADR. That reading is Jason's to accept or reverse at merge.

4. **The rule table is data, and rungate holds its promoted half — drafter's recommendation.** `templates/fleet/rules.json` in rungate (under `templates/`, which `package.json` `files` already publishes) has one entry per promoted rule: `id` (P-NNN), `rule` (one line), `enforcedIn` (`code`, `role-file` or `rule-file`), `files` (the paths that carry it), `since` (the rungate version whose release first carried it), `binds` (the roles it binds: workers, shepherds, coordinators, Decisions, helm, or everyone), and optionally `retired`. The generated `.rungate/fleet/PLAYBOOK.md` and `RULES.md` in a consumer are produced from it, so a consumer's list can never disagree with the code that ships. The workbench keeps its own playbook, the trial rows plus a pointer row (`promoted: rungate@<version>`) for each promoted one, so Jason's history of a rule stays in one file. Ids are the workbench's (P-NNN) and are carried unchanged: a rule has one id for its whole life.

5. **A rule is enforced in the lowest layer that can hold it — drafter's recommendation, matching the playbook's own table.**

   | The rule is about… | It lives in | Reaches a consumer |
   |---|---|---|
   | something a session must not be able to skip (a hold, a refusal, a claim check) | **code**, under `lib/fleet/` or `gates/`, with a test that fails without it (`.claude/rules/checks-must-be-able-to-fail.md`) | at the release, with the new `rungate` |
   | what a role or a worker should do and say | the **scaffolded role or brief file** (`templates/fleet/…`), carrying the rule id in its text so the retro can count it | at the release, with the re-scaffold |
   | how every agent in the repo should behave | `.claude/rules/`, generated, scoped with `paths:` where it can be (RULE-LIFECYCLE spec: baseline rules carry no `paths:`), and inside the always-loaded surface budget (`SURFACE_BUDGET_BYTES`) | at the release, with the re-scaffold |

   A rule that can be code is code. A prose rule that is code-checkable and stays prose is a finding the retro reports. This keeps the always-loaded surface from growing by a line per adopted rule: the budget (SC-2796..SC-2798) refuses a consumer whose promoted rules push it over.

6. **A consumer receives a promoted rule through the release and the bump pull request ADR-031 decides (the `rungate-upgrade` workflow generator is built, SC-2824 ticked; the Renovate config, SC-2823, is not, and no `renovate.json` exists in the tree today), and nothing new is automatic — drafter's recommendation, replacing the issue's "automatic version bump".** The consumer's side is automatic up to the pull request: Renovate opens it and `rungate-upgrade.yml` completes it with the re-scaffold (ADR-031). ADR-031 says that pull request is never auto-merged, so it waits for a person. The rungate side is a hand-cut release (`docs/guides/RELEASING.md`), and this ADR does not change that: the order there failed a release twice and is not mine to loosen. What a promotion adds is that its pull request body says `Promotes P-NNN`, and that the bump pull request's re-scaffold diff shows `.rungate/fleet/RULES.md` gaining or losing the row, so a reviewer sees the rule arrive before the pull request merges. No release-notes step exists today (`release.yml` and `RELEASING.md` have none), and this ADR does not claim one. A version is bumped by the release step that exists, not by a rule.

7. **A consumer sees what it carries, and from which version, in one generated file — drafter's recommendation.** `.rungate/fleet/RULES.md` lists each promoted rule not yet retired, with its id, `enforcedIn`, files and `since`, plus a `rungate` version header, and `bunx rungate fleet rules` prints the installed table. With `--latest` it also reads the newest published package's table (`npm view rungate version`, then `bunx rungate@<latest> fleet rules --json`) and adds a `behind` column: ids the latest carries that the install does not, and ids the install carries that the latest has retired. The installed table alone cannot say that, because it ships inside the package it describes. A rule file carries `fleet-rule: P-NNN` in its frontmatter, beside the body sha the scaffold already stamps (`lib/rule-provenance.ts`), so `grep` finds a rule's file and the sha says whether the consumer edited it.

8. **The trial cap and the promotion path are checked by code, not by a sentence — drafter's recommendation, because the cap is at or over its limit and nothing checks it.** Six rows carry a "trial since" status against a cap of 5 on 2026-12-03 (five if P-015, graded the same day, no longer counts), so the cap is at or over its limit with nothing counting it, and it is prose. Two checks, in two places. **In rungate:** `fleet rules --check` refuses a `templates/fleet/rules.json` entry whose `files` do not exist (an entry carrying `retired:` is exempt, because retiring removes them), whose `enforcedIn` is not one of the three, or that has no id; rungate runs it in its own tests. **In the workbench:** the retro, which already reads `PLAYBOOK.md` and owns its path and table format, refuses a table with more than 5 trial rows, a kept row naming no number, and a promoted pointer row whose id is absent from the table `fleet rules --json` prints. Trial rows are personal, so a rungate command never reads them.

9. **What the bootstrap does on a new machine is a fixed sequence, each step ending in a check that can fail — drafter's recommendation, on agent-workbench #622.** `bunx rungate bootstrap <repo> --fleet` (a command #622 will build; it does not exist in rungate yet) runs `fleet init` as its step 3 and reaches the same readout as the laptop:
   1. Pull the repository and install dependencies; run the project's tests (the check).
   2. `scaffold`, `create-success`, `board-init` (the existing steps).
   3. `fleet init` writes the files of decision 1.
   4. Write the lane files from the templates, asking only for the repository, the account and the worker count; refuse a value that looks like a token.
   5. Print the logins as one commented script: `gh auth login` for the person, `gh auth login` for the optional bot, the Claude billing login, and the CI board token (a classic token with `project` scope, the one secret, which the workbench draft's item 3 notes is friction). Stop with `→ needs you` until each answers its own check (`gh auth status`, `claude -p "ok"`, a read of the board).
   6. Offer the OS adapter (launchd, systemd, Task Scheduler); without it, `fleet up` starts the watchdog in the foreground.
   7. Start the watchdog and run the readout once.
   8. Smoke test, as the workbench draft's step 5: file one tiny seeded issue and let the fleet take it to a merged pull request. The bootstrap prints PASSED only when the readout shows that merge.

   Re-running it resumes at the first failing check. A machine that holds Jason's workbench adds it as a layer after step 5; rungate neither names nor requires it.

## Worked example: P-002, the helm's hold file, traced from trial to a consumer release

P-002 predates this lifecycle, so its real history is shorter than the one below, and the trace marks which steps are what happened and which are what the lifecycle will require. The row, as it reads in the workbench playbook on 2026-12-03: "The helm's hold is a file; dispatch refuses new workers and shepherds while it exists", evidence "2026-12-02: a coordinator restart would have dropped a hold sent by message", enforced in code, `coordinator/dispatch.ts` (commit `4b96ab72`), status "kept (code)".

| Step | What happened (measured) or what the lifecycle will do | Tool that reads the trigger |
|---|---|---|
| Trial | **Happened:** a hold sent as a message would have been lost at a coordinator restart, so on 2026-12-02 the helm made it a file and `dispatch.ts` refuses to start a worker or shepherd while the file exists (the comment "The helm's hold" in `dispatch.ts`). The row went in as "kept (code)" at once, with no number named. **Under this ADR:** the row would enter on trial naming its number, "holds lost across a coordinator restart". Decision 8's checks do not refuse a trial row without a number. They would refuse the row as it stands today, kept with no number, so adopting the retro check starts with the helm entering P-002 with its number (a one-time fix to an existing row, not a pass); the helm's own step when it adds a trial row is to name one, and the retro leaves a row it cannot grade on trial. | the helm's trial step; the retro for the kept row |
| Keep | **Under this ADR:** the retro grades "holds lost across a restart" as a preventive rule (decision 3), not against a range. The row's own evidence says a hold sent by message "would have" been dropped at a restart, so the playbook records a near miss, not a loss. The event stays at zero and the refusal fires at least once in the window, so the row turns kept; with the check never firing it would go to Retire instead. These readings are what the row would have to name, not measurements made here. | `retro.ts` and `series.ts` (P-006) |
| Promote | A pull request moves the refusal and its test into rungate as `lib/fleet/dispatch.ts`, adds `{ id: "P-002", rule: "a hold file stops dispatch", enforcedIn: "code", binds: ["coordinators"], files: ["lib/fleet/dispatch.ts", "test/fleet-dispatch-hold.test.ts"], since: "<the next release>" }` to `templates/fleet/rules.json`, and says `Promotes P-002` in its body. The test is written first and shown to fail with the refusal removed. | closing-references, `fleet rules --check`, CI |
| Release | `docs/guides/RELEASING.md` cuts `0.8.N`, where `0.8.N` is whatever the registry serves next. The release carries the promotion's pull request, which says `Promotes P-002`. | the release workflow |
| Consumer | Renovate opens the consumer's bump pull request, `rungate 0.8.(N-1) → 0.8.N`, and `rungate-upgrade.yml` adds the re-scaffold: `.rungate/fleet/RULES.md` gains the row `P-002 · code · since 0.8.N`, and the consumer's dispatch now refuses while a hold file exists. ADR-031 says this pull request is never auto-merged, so it waits for a person. `bunx rungate fleet rules` on the consumer lists P-002; `bunx rungate fleet rules --latest` shows `behind` empty. | Renovate (ADR-031), `rungate scaffold` |
| Retire | If the retro later finds the number never moves because the refusal is never reached, the same pull request in reverse removes the code and test and sets `retired: <version>` on its `templates/fleet/rules.json` entry. `RULES.md` is rendered from the entries without `retired:`, so the next consumer bump's re-scaffold drops the line. | `fleet rules --check` |

## Not decided here

- **The npm package split.** Whether `fleet` ships inside `rungate` or as its own package is ADR-039's table to place. This ADR assumes one package, as the issue and Jason's "inside the one `rungate` package" (workbench `OPERATING-MODEL.md` §5) do, and a move to `@scope/fleet` is a rename of the verb's host, not of anything above.
- **A cut-on-merge release.** Cutting a release automatically when a promotion merges is a decision about `RELEASING.md` and ADR-036's candidate step. It is not made here (decision 6).
- **Bot account, board token and Windows or Linux watchdog adapters.** They are items 2, 3 and 4 of the workbench bootstrap draft's "what the draft already exposes", still open there.
- **Who grades a rule on a consumer.** A promoted rule's number in a consumer that is not Jason's (what the retro reads there, from whose data) is open until a second consumer runs a fleet; asaCommandCenter is the first.
- **The retro's own thresholds** (how many points before "no movement" is a revert, and how many retro windows without the check firing is a Retire). They stay in `series.ts` and the retro brief, and change as a trial row.
- **Billing the fleet's runs.** Open in the workbench's `OPERATING-MODEL.md` §6.

## Criteria

This ADR adds no criterion: it serves no criterion. It moves Claim 6 of `SUCCESS.md` (a repo the harness manages carries its own non-inferable constraints), which is why Jason approved drafting it, but a claim is not a criterion, and the criteria that prove `fleet init` and the lifecycle are written in the spec that rows 1-3 below create.

## Decomposition

This pull request carries the ADR alone and closes #3436, the issue it was filed under (AGENTS.md rule 9, step 1 exemption). It has no table because every row needs an `SC-<N>` id written in a governing spec first, ids reserved in `specs/sc-reservations.json` before they are used (`.claude/rules/parallel-sessions.md`), and the governing spec does not exist yet. On merge, `adr-accepted.yml` therefore places nothing.

After the merge, the work is these issues, each naming its files, none above nine (AGENTS.md rules 2 and 3), filed by the DA from this list in this order:

1. **The spec.** `specs/FLEET-SPEC.md`: the criteria for `fleet init`, `fleet rules`, the rule table and the bootstrap sequence, with ids reserved first. Files: `specs/FLEET-SPEC.md`, `specs/sc-reservations.json`.
2. **The rule table and its check.** `templates/fleet/rules.json`, its schema, and `fleet rules --check` (decision 8). Files: `lib/fleet/rules.ts`, `templates/fleet/rules.json`, `test/fleet-rules.test.ts`, `bin/rungate.ts`, `package.json`.
3. **`fleet init`.** The files of decision 1, with the ownership classes of decision 2. Files: `lib/fleet/init.ts`, `templates/fleet/`, `lib/scaffold/owned-files.ts`, `test/fleet-init.test.ts`, `bin/rungate.ts`.
4. **The runtime moves.** `dispatch`, `events`, `role`, `pr-watch` and `watchdog` into `lib/fleet/`, one issue each, with the workbench's tests (`coordinator.test.ts`, `pr-watch.test.ts`) coming with them. Files, per issue: `lib/fleet/<verb>.ts` and `test/fleet-<verb>.test.ts` for each of the five verbs, plus `bin/rungate.ts` for the first. The readout, retro and series verbs and `fleet up` are one further issue each, filed after the runtime issues, with the same file pattern; the workbench's `coordinator/<verb>.ts` is the source read, not changed here.
5. **The bootstrap's fleet step.** Decision 9, on top of agent-workbench #622's `bootstrap` command, which builds it in rungate; this row's files are named when that command's issue exists (`lib/fleet/bootstrap-step.ts` and `test/fleet-bootstrap-step.test.ts` at most).

Rows 4 and 5 wait on row 3; row 3 waits on rows 1 and 2.
