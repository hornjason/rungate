---
doc-type: adr
status: accepted
created: 2026-12-06
updated: 2026-12-06
---

# ADR-047 — Consumer setup: every step a flag an agent sets or an option a person answers, ending in nothing owed

## Status

**Accepted on merge, 2026-12-06** (`status: accepted` is set in this pull request, as alignment-process step 2 has the author do, because `closing-references` refuses a plan on a `proposed` ADR; Jason's merge is the decision, and it is his to refuse). Rule 9, step 2. Filed as #3869, at his request of 2026-12-06 in agent-workbench #622: "we need a list of items that need to be done when consumers start using... present them as options during a setup or have flags for them to be set by agents..." and "setup list shoudl this be adr?". It serves Claim 5 of SUCCESS.md (another architect can install and upgrade it). Open: the AI-review provider list (Decision 5), which waits on the providers spike.

## Context

Bringing Fleetglass up on 2026-12-05/06 took a dozen hand steps that nothing ran or checked end to end: branch protection, the repository's merge settings (auto-merge was off, so a shepherd's `gh pr merge --auto` failed on fleetglass PR #20), the pipeline bot's access, the board keys and labels, the `ci.vertex` block (copied by hand from asaCommandCenter), a board token that could not see the private repository (so `board-ready` died on GraphQL NOT_FOUND and Ready never refilled), and Claude Code trust for the folder on each machine. The full list, with who does each step and its state that day, is the fourteen-row table in agent-workbench #622 issuecomment-7448441923.

What exists today, read from `lib/scaffold/human-steps.ts` on `79c7089e`:

- `humanSteps` prints three steps as owed (SC-2749): the project token secret by *name*, `RUNGATE_REQUIRE_CLOSING_REF`, and each process check that runs but is not required on the default branch. It also prints the Renovate App link and a board row (`BOARD_INIT_COMMAND`).
- It reads the token's name, never what the token reaches. Fleetglass's token existed and could not see the repository.
- It prints; it never sets. None of branch protection's contexts, the merge settings, the bot's access, the labels or the AI-review block is a flag.
- #2485 removed its all-clear, because SC-2793's board row is present on every run and is never done, so no run could be all clear. The closing line this ADR adds must not bring that defect back.

## Decision

`rungate scaffold --setup` runs one table of setup steps, steps 1-12 of the #622 list, and ends, after one line per step, on one closing line: `SETUP: nothing owed`, or each owed step by name with its exact command. An agent step is a flag with a default, applied only when asked. A person step is a printed command that setup reads back afterwards. A step setup could not read is `UNMEASURED` with its reason, never done. Steps 13-14 (the fleet) are Fleetglass's, and setup says so and reads none of them.

## Decisions

1. **The flags live on `rungate scaffold`, and a plain `scaffold` still writes nothing to GitHub — decided by default, 2026-12-06.** An upgrading consumer re-runs `scaffold` constantly; a re-scaffold that changed repository settings unasked would be a surprise on the one command everyone trusts. So each flag writes only when passed, and `--setup` passes every default-on flag at once. The defaults below are what `--setup` uses.
2. **The agent steps (1-6), each a flag — #3869's list, defaults from #622.** `--protect` (on: required process checks, conversation resolution), `--merge-settings` (on: auto-merge, delete branch on merge, update branch), `--require-closing-ref` (on: sets `RUNGATE_REQUIRE_CLOSING_REF=true`), `--bot <login>` (default `rungate-bot`: repository collaborator with write access, and a writer on the board), `--board new|<id>` (default `new`, through `board-init`, with `engineSpec`, `milestonePrefix`, `expediteLabel`), `--hold-labels` (default `helm-hold, ready-for-human, needs-info`), and the labels `work-this-next`, `helm-hold`, `needs-criterion`, which ride `--board`. Every flag is idempotent: a second run changes nothing, and one that cannot read or write its setting is `UNMEASURED` with the reason.
3. **The person steps (7-12), each an option setup prints and then checks.**
   - The board token is checked by reach, not by name (step 9). GitHub never returns a secret's value, so the stored `RUNGATE_PROJECT_TOKEN` cannot itself be tried (as `lib/scaffold/human-steps.ts` already says): setup tries the token the person supplies to it on their machine, reads `repository{id}` and makes a board write that changes nothing. A pass proves that token's reach, and the printed `gh secret set` command is what puts that same token in the secret, but no run reads the secret, so a person who stores a different token is not caught: the secret step is an attestation, listed `acknowledged, not read` beside the closing line as Renovate is, and the reach reading is of the supplied token only. With no token supplied the reach is `UNMEASURED`, so `nothing owed` needs the person to hand setup the token once.
   - Claude Code trust is a printed command per machine that runs a lane; setup reads the machine it runs on from Claude Code's own record of accepted folders, and any other machine stays `UNMEASURED`, never done (step 10).
   - The AI-review credential is a printed command, then checked (step 8).
   - The Renovate App cannot be read by a repository token (GitHub does not say), so setup prints the link, and a person who installed it may record that once as an acknowledgement.
   - The logins (owner, bot, Claude billing) are read from the CLIs' own status (step 12).
4. **The closing line counts only what was read.** `SETUP: nothing owed` appears only when every step that can be read was READ, none is owed and none is `UNMEASURED`. An attested step (the stored secret, Renovate) is not a counted step: it is printed beside the line, `acknowledged, not read`, because it is an attestation and the repository holds no tier-F proof of it (agent-principles: never self-attest evidence). This is what lets the line exist at all without #2485's defect: a step that cannot be read keeps the line from saying "nothing owed", so SC-2793's board row is the board step's reading, now a read one, and not a permanent blocker.
5. **The AI-review provider options come from the providers spike — Jason's ask of 2026-12-05.** `--ai-review vertex|oauth|api-key|none` is the shape; `vertex`, `oauth`, `api-key` and `none` exist today (`AI_REVIEW_MODES`), and no further provider appears in the option list until the spike reports it as measured. The spike is filed beside #3869.
6. **The boundary with the fleet — #622.** Steps 13-14 (lanes, machines, parity split, workers, Ready depth of at least the lane count, reference checkouts kept current) belong to Fleetglass (fleet items 127, 139, 140). Setup prints one line naming that boundary, and nothing else about them. A rungate line that said a lane step was done or owed would claim a reading rungate does not take.
7. **One table is the source of the setup steps — decided by default.** The steps are rows in one data table with their who, flag, reading and command; the closing line, `--help` and the test that every #622 step 1-12 appears are all derived from it. A step added in prose and not in the table is the failure this ADR exists to end.

## Not decided here

- The provider list beyond `vertex` and `none` (the providers spike decides).
- The fleet half's commands and flags (Fleetglass decides; its lane file `references` key is its own).
- Whether a consumer's setup state is recorded (for upgrade drift) beyond the acknowledgement record. The `/dry-run` and the first implementation row will show whether it is needed.
- Retrofitting existing consumers: `--setup` on a consumer already set up by hand must read its settings as met; whether it also reports drift from the defaults is left to row 1.

## Criteria

Quoted from their spec lines exactly, in `specs/SPEC-TO-BOARD-PIPELINE-SPEC.md`, `placement: Phase 7`, ids reserved in `specs/sc-reservations.json` for `w/3869-nuc-w57`. SC-2749 (the existing human-steps line) is unchanged and stays met for the three steps it names.

- SC-2842: `rungate scaffold --setup` runs every consumer-setup step as one table of steps (ADR-047) and ends, after one line per step, on one closing line: `SETUP: nothing owed` only when every step that can be read was read, none is owed and none is `UNMEASURED`, with each attested step (the stored secret, Renovate) printed beside it as acknowledged, not read, otherwise each owed step named with its exact command; a step it could not read is printed `UNMEASURED` with its reason and is never counted as done, and a step a person attested to is listed as acknowledged, not read: the Renovate App is recorded once as acknowledged by the person who installed it, and the owner, bot and Claude billing logins are read from each CLI's own status (behavioral)
- SC-2843: `rungate scaffold --bot <login>` makes that login a collaborator on the repository with write access and a writer on the project board, defaulting to `rungate-bot` under `--setup`, and reads both back afterwards; a login it cannot read access for is printed `UNMEASURED`, never done (ADR-047) (behavioral)
- SC-2844: `rungate scaffold` takes `--protect`, `--merge-settings` and `--require-closing-ref`, each a flag an agent sets with no person (ADR-047): `--protect` makes the default branch require the process checks and conversation resolution, `--merge-settings` turns on auto-merge, delete-branch-on-merge and update-branch, and `--require-closing-ref` sets `RUNGATE_REQUIRE_CLOSING_REF` to `true`; each is on under `--setup`, writes to GitHub only when asked so a plain scaffold changes no repository setting, a second run changes nothing, and a setting it cannot read or write is printed `UNMEASURED` with its reason (behavioral)
- SC-2845: `rungate scaffold --board new|<id>` and `--hold-labels` make or adopt the project board through `board-init`, write `board.holdLabels` (default `helm-hold, ready-for-human, needs-info`) and `board.engineSpec`, `board.milestonePrefix` and `board.expediteLabel` into the config, and create the labels `work-this-next`, `helm-hold` and `needs-criterion` on the repository, each on under `--setup` and a second run changing nothing (ADR-047) (behavioral)
- SC-2846: `rungate scaffold --ai-review vertex|oauth|api-key|none` asks which AI-review provider the consumer uses, writes the `ci.vertex` block or the API-key secret reference that choice needs, or removes the AI-review job for `none`, and the options it offers are the providers the providers spike reported, so no provider appears there that the spike did not measure; the credential is a person step printed as one command and then checked, and an unreadable credential is printed `UNMEASURED` (ADR-047) (behavioral)
- SC-2847: Setup checks the board token `RUNGATE_PROJECT_TOKEN` by what it can reach, not by its name: GitHub never returns a secret's value, so setup tries the token the person supplies to it, never the owner's gh login, and the stored secret itself stays unread, so its step is listed acknowledged, not read, beside the closing line; with no token supplied the reach is printed `UNMEASURED`, never done; given one, it reads `repository{id}` for the consumer's own repository and makes a board write that changes nothing, and a token that cannot see the repository or cannot write the board is printed OWED with the command that replaces it, one that could not be tried is printed `UNMEASURED` with its reason (ADR-047) (behavioral)
- SC-2848: Setup prints, for each machine that runs a lane, the one command that gives Claude Code trust for the repository folder, and reads trust on the machine it runs on from Claude Code's own record of accepted folders; a machine it cannot read is printed `UNMEASURED` with its reason, and trust on any other machine is never reported as done (ADR-047) (behavioral)
- SC-2849: Setup names the fleet half of the consumer list (lanes, machines, parity, workers, Ready depth and reference checkouts) as owned by the fleet manager, prints one line saying so, and reads none of it, so that no rungate setup line claims a fleet step done or owed (ADR-047) (behavioral)

## Decomposition

Eight rows, one per criterion; row 1 builds the table and the closing line, the others are steps in it and wait on it. Every row names under ten files. `scripts/scaffold-project.ts` and `lib/scaffold/setup-steps.ts` are shared, so the claim registry serialises the rows that touch them; the seven `Blocked by` edges on rows 2 to 8, each naming row 1, are the only ordering this ADR requires. Outcomes carry no comma.

| Criterion | Outcome | Files | Milestone | Blocked by |
|---|---|---|---|---|
| SC-2842 | Scaffold --setup runs one table of setup steps with the Renovate acknowledgement and login readings and ends on a closing line | lib/scaffold/setup-steps.ts, lib/scaffold/human-steps.ts, scripts/scaffold-project.ts, test/setup-steps.test.ts | — | — |
| SC-2844 | Scaffold takes --protect --merge-settings and --require-closing-ref flags that set the repository | lib/scaffold/setup-repo-settings.ts, lib/scaffold/human-steps.ts, scripts/scaffold-project.ts, test/setup-repo-settings.test.ts | — | SC-2842 |
| SC-2843 | Scaffold --bot makes a login a repository writer and a board writer and reads both back | lib/scaffold/setup-bot.ts, scripts/scaffold-project.ts, test/setup-bot.test.ts | — | SC-2842 |
| SC-2845 | Scaffold --board and --hold-labels make the board and labels through board-init | lib/board-init.ts, scripts/board-init.ts, scripts/scaffold-project.ts, test/board-init.test.ts, test/setup-board-flags.test.ts | — | SC-2842 |
| SC-2846 | Scaffold --ai-review writes the provider block from the spike options and checks the credential | lib/scaffold/ai-review-step.ts, lib/scaffold/setup-steps.ts, scripts/scaffold-project.ts, test/setup-ai-review.test.ts | — | SC-2842 |
| SC-2847 | Setup reads the board token by reach through repository id and a no-change board write | lib/scaffold/human-steps.ts, lib/scaffold/setup-token-reach.ts, test/setup-token-reach.test.ts | — | SC-2842 |
| SC-2848 | Setup prints the Claude Code trust command per machine and reads trust on this machine | lib/scaffold/setup-trust.ts, lib/scaffold/setup-steps.ts, test/setup-trust.test.ts | — | SC-2842 |
| SC-2849 | Setup names the fleet half as the fleet manager's and reads none of it | lib/scaffold/setup-steps.ts, test/setup-steps.test.ts | — | SC-2842 |
