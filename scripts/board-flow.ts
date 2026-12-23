/**
 * The entry point `.github/workflows/board-flow.yml` runs: a GitHub event
 * happened, so move the ISSUE's card to the lane that event means.
 *
 * The decision is `lib/board-flow.ts`'s and nothing here second-guesses it.
 * This file is the I/O: authorise the actor, resolve which issue the event
 * is about, resolve the Status field and the lane's option BY NAME, write,
 * and read back.
 *
 * **It never adds an item to the board** and it never writes a field other
 * than Status — both are `board-mirror`'s, for the same reason
 * `scripts/board-ready.ts` gives: an Action that grew either would make the
 * board's contents depend on which events happened to fire.
 *
 * Exits non-zero only on a refusal, through `EXIT_REFUSED`. An absent
 * credential is one, and so is a close whose `state_reason` this run could
 * not read: `GITHUB_TOKEN` cannot write ProjectsV2, and a run that could not
 * look has not found nothing.
 */
// #5059: a transient 502/503/504 is retried before the throw below (shared with board-ready, #5051).
import { retryTransient } from "../lib/retry-transient";
import { actorMayWrite, readBoardCredential } from "../lib/board-ready-fanout";
import { readBoardProjectId, readPipelineAccount } from "../lib/config-readers";
import { holdRunMarker } from "../lib/hand-edits";
import {
  DERIVED_LANE_EVENTS,
  WEBHOOK_LANE_EVENTS,
  identitiesToAuthorise,
  laneFor,
  prEventMayWrite,
  type LaneEvent,
} from "../lib/board-flow";

/**
 * Every refusal leaves through this one constant, so a mutant copy with it
 * set to 0 proves each negative case observed the refusal and not something
 * that happened to exit non-zero (`.claude/rules/checks-must-be-able-to-fail.md`).
 */
export const EXIT_REFUSED = 2;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function gql(token: string, query: string, variables: Record<string, unknown>): Promise<any> {
  const r = await retryTransient(() =>
    fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        authorization: `bearer ${token}`,
        "content-type": "application/json",
        accept: "application/vnd.github+json",
      },
      body: JSON.stringify({ query, variables }),
    }),
  );
  // `r.ok` BEFORE the body means anything. A GraphQL query error is a 200
  // with an `errors` array; an expired PAT, a secondary rate limit and a 5xx
  // carry neither key, so without this the caller dereferences `undefined`
  // and an expired credential reads as a stack trace rather than a refusal.
  // The same defect was fixed in `scripts/board-ready.ts` (BR-38) and in
  // `scripts/work-status.ts`.
  if (!r.ok) throw new Error(`${r.status} from the GraphQL endpoint`);
  const j = (await r.json()) as { data?: any; errors?: unknown };
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

/**
 * The acting identity's permission ON THIS REPOSITORY, or `null` when the
 * answer could not be read. `null` is UNMEASURED and refuses.
 */
async function actorPermission(token: string, repo: string, actor: string): Promise<string | null> {
  const r = await fetch(`https://api.github.com/repos/${repo}/collaborators/${actor}/permission`, {
    headers: { authorization: `bearer ${token}`, accept: "application/vnd.github+json" },
  });
  // 404 is the documented answer for "not a collaborator", which is a READ
  // of "no permission" rather than a failure to read. 401, 403 and 5xx are
  // unreadable and must not be flattened into it.
  if (r.status === 404) return "none";
  if (!r.ok) return null;
  const j = (await r.json()) as { permission?: unknown };
  return typeof j.permission === "string" ? j.permission : null;
}

/**
 * The issues IN THIS REPOSITORY that a pull request will close.
 *
 * **Issue numbers are per-repository, and a closing reference is not.**
 * `Fixes other/repo#42` is a perfectly ordinary cross-repository reference
 * and GitHub resolves it; taking the bare `42` out of it and looking it up
 * here moves THIS repository's #42 — an unrelated card, chosen by a number
 * somebody else picked. Caught by security review of the first commit, and
 * it is a correctness bug before it is a security one.
 *
 * Each reference therefore carries its own repository and is compared.
 * A dropped reference is LOGGED rather than silently skipped: "this pull
 * request moved nothing" and "this pull request pointed somewhere else" are
 * different facts and only one of them needs looking at.
 *
 * `null` means the read was truncated — more references than one page holds
 * — which is UNMEASURED rather than "these are all of them". The page sizes
 * stay small because the product of every `first:` in a document is checked
 * against GitHub's 500,000 node ceiling BEFORE anything executes (BR-46).
 */
async function closingIssues(
  token: string,
  owner: string,
  name: string,
  pr: number,
): Promise<number[] | null> {
  const d = await gql(
    token,
    `query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){
       closingIssuesReferences(first:50){pageInfo{hasNextPage}
         nodes{number repository{owner{login} name}}}}}}`,
    { o: owner, n: name, p: pr },
  );
  const refs = d.repository?.pullRequest?.closingIssuesReferences;
  if (!refs) return [];
  if (refs.pageInfo.hasNextPage) return null;
  const mine = refs.nodes.filter(
    (n: any) => n?.repository?.owner?.login === owner && n?.repository?.name === name,
  );
  for (const n of refs.nodes) {
    if (mine.includes(n)) continue;
    console.log(
      `#${pr} also closes ${n?.repository?.owner?.login}/${n?.repository?.name}#${n?.number}, ` +
        `which is another repository's issue and another board's card. Not moved here — ` +
        `issue numbers are per-repository, so acting on that number locally would move an ` +
        `unrelated card.`,
    );
  }
  return mine.map((n: { number: number }) => n.number);
}

/**
 * The run marker `board-hold.yml` leaves (#3794), left here after a lane write
 * the read-back confirmed (#4848). The write is signed by the board credential,
 * which is the pipeline login, and the hand-edit reading counts a pipeline-login write
 * as a person's unless a marker from the workflow's own `GITHUB_TOKEN` accounts
 * for it. Never signed with the board credential: that is the account a marker
 * exists to tell from the pipeline's.
 *
 * Returns why the marker was not left, or `null` once it was.
 */
async function leaveRunMarker(repo: string, issue: number, lane: string): Promise<string | null> {
  const run = (process.env.RUN_ID ?? "").trim();
  const token = (process.env.MARKER_TOKEN ?? "").trim();
  if (!/^\d+$/.test(run)) return `RUN_ID ${JSON.stringify(process.env.RUN_ID)} is not a run number`;
  if (token === "") return "MARKER_TOKEN (the workflow's GITHUB_TOKEN) is not set";
  try {
    // `scripts/board-hold.ts` posts it the same way; that script is not published, so this is its own copy.
    const res = await fetch(`https://api.github.com/repos/${repo}/issues/${issue}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ body: holdRunMarker(run, [`project status ${lane}`]) }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    return `its marker comment was not posted (${(e as Error).message})`;
  }
  return null;
}

async function main(): Promise<number> {
  const repo = arg("repo");
  const actor = arg("actor");
  const event = arg("event");
  const apply = process.argv.includes("--write");

  if (repo === null || event === null) {
    console.error("UNMEASURED: --repo <owner/name> and --event <kind> are both required");
    return EXIT_REFUSED;
  }
  // #2507: the board is `--project`, else `board.id` in the config of the
  // directory it runs in, exactly as `rungate board-ready` finds it (#2165),
  // and refused in the same words, so the generated board-flow.yml (#2481) can
  // name no project id and treat a missing board the way board-ready.yml does.
  const root = process.cwd();
  const project = arg("project") ?? readBoardProjectId(root);
  const pipelineAccount = readPipelineAccount(root);
  if (project === null) {
    console.error(
      `UNMEASURED: no board — pass --project <id>, or set board.id in the rungate config under ${root}. Nothing was read.`,
    );
    return EXIT_REFUSED;
  }
  // The event kind is checked against the decider's OWN list rather than a
  // second one spelled here. A typo in the workflow would otherwise reach
  // `laneFor`'s default arm and be reported as "no rule for event kind",
  // which is true and unhelpful — it reads as a missing feature rather than
  // as a misspelled argument.
  // **`WEBHOOK_LANE_EVENTS`, not `LANE_EVENTS`** (#1929, ai-review round 1).
  // A derived kind means "my caller already verified the preconditions", and
  // this script verifies none of them — it resolves actor permission and
  // writes whatever lane `laneFor` returns. Accepting one here would demote
  // any issue to Backlog on the operator's say-so.
  if (!(WEBHOOK_LANE_EVENTS as readonly string[]).includes(event)) {
    const derived = (DERIVED_LANE_EVENTS as readonly string[]).includes(event);
    console.error(
      `UNMEASURED: --event "${event}" is not one of ${WEBHOOK_LANE_EVENTS.join(", ")}. ` +
        (derived
          ? `It is a DERIVED lane event: the caller that raises it has already checked the ` +
            `preconditions it stands for, and this script checks none of them. It is not an ` +
            `argument. `
          : "") +
        `Nothing was read and nothing was written.`,
    );
    return EXIT_REFUSED;
  }

  // **The decision is taken before any credential is read.** It depends on
  // nothing the network can tell us, so a refusal arrives without a token
  // and without touching the board — and a `null` lane must never reach a
  // write path at all.
  //
  // `--state-reason` absent is `null`, which for a close is exactly the
  // unreadable case SC-2691 is about. It is NOT normalised to COMPLETED.
  //
  // **Case is normalised here and nowhere else.** The webhook payload spells
  // it `not_planned`; GraphQL spells it `NOT_PLANNED`; `lib/board-flow.ts`
  // compares exactly, because a loose comparison on the field separating
  // "delivered" from "abandoned" is the one place a near-match must not
  // pass. Upper-casing is the whole of the conversion — it does NOT trim, so
  // a value carrying stray whitespace still reaches the refusal rather than
  // being tidied into a lane.
  const rawReason = arg("state-reason");
  const stateReason = rawReason === null ? null : rawReason.toUpperCase();
  const decision = laneFor({ kind: event, stateReason } as LaneEvent);
  if (decision.lane === null) {
    console.log(
      `::warning::UNMEASURED — ${decision.why}. The board was not read and nothing was ` +
        `written. This is not a card that stayed where it was by decision; it is a card ` +
        `nobody decided about.`,
    );
    return EXIT_REFUSED;
  }
  const column = decision.lane;

  const credential = readBoardCredential(process.env);
  if (credential.kind === "UNMEASURED") {
    console.log(`::warning::UNMEASURED — ${credential.why}`);
    return EXIT_REFUSED;
  }
  const token = credential.token;
  const [owner, name] = repo.split("/");

  // **The trust gate, before the first read.** Every trigger on this
  // workflow is reachable by an outside contributor — anyone may open an
  // issue, assign nobody, close their own, or open a pull request — and this
  // job holds a ProjectsV2 PAT. The permission answer depends on no board
  // data, so it is taken here, before any `gql()`, and nothing privileged
  // happens until it clears. `board-ready.yml` learned this the expensive
  // way: its gate was correct and too late.
  if (actor === null) {
    console.log("::warning::UNMEASURED — --actor was not supplied, so nothing could be authorised. Nothing was read.");
    return EXIT_REFUSED;
  }
  // For a pull request event this is TWO identities, not one — see
  // `identitiesToAuthorise`. The actor fired the event; the author chose
  // which issues it names.
  const identities = identitiesToAuthorise(event as LaneEvent["kind"], actor, arg("pr-author"));
  if (identities === null) {
    console.log(
      `::warning::UNMEASURED — --pr-author was not supplied for ${event}, so the identity that ` +
        `authored the closing references could not be authorised. Nothing was read. Checking ` +
        `only the actor would authorise one party for a target set chosen by another.`,
    );
    return EXIT_REFUSED;
  }
  for (const who of identities) {
    const permission = await actorPermission(token, repo, who);
    if (!actorMayWrite(permission, { actor: who, owner: owner ?? "" })) {
      // **The permission STRING is printed only for the actor.** These logs
      // are public on a public repository, and a third party's access level
      // on this repository is a fact about them rather than about this run.
      // The actor already knows their own — they triggered the job — so
      // printing it there is diagnostics, not disclosure. For the pull
      // request's author only the decision is printed, which is everything
      // a reader needs to act on and nothing more.
      console.log(
        who === actor
          ? `::warning::refusing to run: ${who} has permission "${permission ?? "UNMEASURED"}" on ` +
              `${repo}, and this job holds a board-writing credential.`
          : `::warning::refusing to run: the author of this pull request is not authorised to ` +
              `move this board, and its body is what names the issues to move. The actor who ` +
              `triggered this run was authorised; the author was not.`,
      );
      return EXIT_REFUSED;
    }
  }

  // Which issues this event is about. An issue event names one; a pull
  // request event names however many issues it closes, and that is the
  // whole of the link — a PR that closes nothing moves nothing, which is a
  // reading and not a failure.
  let targets: number[];
  if (event.startsWith("issue_")) {
    const raw = arg("issue");
    const n = Number(raw);
    // `Number(null)` is 0 and `Number.isFinite(0)` is true, so absence is
    // checked before the conversion and the value must be a positive
    // integer rather than merely finite.
    if (raw === null || !Number.isInteger(n) || n <= 0) {
      console.error(`UNMEASURED: --issue must be a positive integer for ${event}, got "${raw}"`);
      return EXIT_REFUSED;
    }
    targets = [n];
  } else {
    const raw = arg("pr");
    const n = Number(raw);
    if (raw === null || !Number.isInteger(n) || n <= 0) {
      console.error(`UNMEASURED: --pr must be a positive integer for ${event}, got "${raw}"`);
      return EXIT_REFUSED;
    }
    const closes = await closingIssues(token, owner ?? "", name ?? "", n);
    if (closes === null) {
      console.log(
        `::warning::UNMEASURED — #${n} closes more issues than one page holds, so the set of ` +
          `cards this event is about was read only in part. Nothing was written: a board ` +
          `half-moved is harder to notice than one that did not move.`,
      );
      return EXIT_REFUSED;
    }
    if (closes.length === 0) {
      console.log(
        `#${n} names no closing issue, so no issue card is about it. Nothing to move. ` +
          `(Closing keywords inside backticks do not create the link.)`,
      );
      return 0;
    }
    targets = closes;
  }

  // The Status field and the lane's option, resolved BY NAME at run time.
  // A pasted node id would survive a board rename and write the wrong
  // column silently; a name that stops resolving fails this job loudly.
  const fieldsData = await gql(
    token,
    `query($p:ID!){node(id:$p){... on ProjectV2{fields(first:50){
       pageInfo{hasNextPage}
       nodes{... on ProjectV2SingleSelectField{id name options{id name}}}}}}}`,
    { p: project },
  );
  // `node(id:)` is null for an id GitHub cannot resolve, and the inline
  // fragment is an empty object for an id that is not a ProjectV2. Both are
  // SUCCESSFUL responses, so without this a stale `RUNGATE_PROJECT_ID`
  // crashes with an opaque TypeError in a script that reports UNMEASURED
  // for every other unreadable state.
  const fields = fieldsData?.node?.fields ?? null;
  if (fields === null) {
    console.log(
      `::warning::the project id ${project} did not resolve to a ProjectV2 with fields — it may ` +
        `be deleted, recreated under a new id, or not a project at all. UNMEASURED, nothing written.`,
    );
    return EXIT_REFUSED;
  }
  const status = fields.nodes.find((f: any) => f?.name === "Status") ?? null;
  // A truncated page and a renamed field produce the same `null`, and only
  // one of them is something to act on. Say which this is.
  if (status === null && fields.pageInfo.hasNextPage) {
    console.log(
      `::warning::UNMEASURED — the first 50 fields on this project do not include one named ` +
        `"Status" AND there are more beyond that page. This is not a missing field. Nothing ` +
        `was written; page the fields query before renaming anything.`,
    );
    return EXIT_REFUSED;
  }
  const option = status?.options?.find((o: any) => o?.name === column) ?? null;
  if (status === null || option === null) {
    console.log(
      `::warning::could not resolve the Status field or its "${column}" option on project ` +
        `${project}. The whole field list was read, so this is not a truncated page — someone ` +
        `renamed the field or the column. Update specs/BOARD-FLOW-SPEC.md and lib/board-flow.ts ` +
        `to match the board.`,
    );
    return EXIT_REFUSED;
  }

  let refused = false;
  for (const issue of targets) {
    const d = await gql(
      token,
      `query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){
         projectItems(first:20){pageInfo{hasNextPage} nodes{id project{id}
           fieldValues(first:50){pageInfo{hasNextPage}
             nodes{... on ProjectV2ItemFieldSingleSelectValue{
               name field{... on ProjectV2FieldCommon{name}}}}}}}}}}`,
      { o: owner, n: name, i: issue },
    );
    // `issue(number:)` resolves to null with no `errors` for a number that
    // is not an Issue — issues and pull requests share one numbering space.
    if (!d.repository?.issue) {
      console.log(
        `::warning::#${issue} is not an issue on ${repo} — it may be a pull request number, a ` +
          `deleted issue, or a typo. UNMEASURED, nothing written for it.`,
      );
      refused = true;
      continue;
    }
    const items = d.repository.issue.projectItems;
    const item = items.nodes.find((i: any) => i?.project?.id === project) ?? null;
    if (item === null && items.pageInfo.hasNextPage) {
      console.log(
        `::warning::UNMEASURED — #${issue} sits on more projects than one page holds and this ` +
          `board was not among the first 20, so its membership was read only in part. Nothing ` +
          `written for it.`,
      );
      refused = true;
      continue;
    }
    if (item === null) {
      // Not a refusal. `board-intake.yml` adds items on `opened`, so an
      // issue predating it is genuinely absent from the board and adding it
      // here is not this script's job.
      console.log(`#${issue} is not on this board, so there is no card to move. Skipped.`);
      continue;
    }

    // **Where the card sits NOW, before anything is written.** A pull
    // request event may not pull an issue out of a terminal lane: the
    // closing references naming this issue are authored by the pull
    // request, while the permission check answered for whoever closed it.
    // See `prEventMayWrite`.
    //
    // A truncated field-value page here is the same UNMEASURED as anywhere
    // else — "Status was on page two" and "this card has no Status" produce
    // the same `null`, and one of them must not be read as "not terminal".
    const before = item.fieldValues;
    const beforeLane =
      before?.nodes?.find((v: any) => v?.field?.name === "Status")?.name ?? null;
    if (beforeLane === null && before?.pageInfo?.hasNextPage) {
      console.log(
        `::warning::UNMEASURED — Status was not among #${issue}'s first 50 field values and ` +
          `there are more beyond that page, so its current lane could not be read. Nothing ` +
          `written for it: an unread lane is not a lane that is safe to move out of.`,
      );
      refused = true;
      continue;
    }
    if (!event.startsWith("issue_")) {
      const may = prEventMayWrite(beforeLane);
      if (!may.allowed) {
        // Not a refusal of the RUN. Declining to move a terminal card is the
        // correct outcome, not a fault, and exiting non-zero here would make
        // an ordinary maintainer closing an old pull request look like a
        // broken workflow.
        console.log(`#${issue} not moved — ${may.why}`);
        continue;
      }
    }

    if (!apply) {
      console.log(`would move #${issue} to "${column}" — ${decision.why}`);
      continue;
    }

    await gql(
      token,
      `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{
         projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}`,
      { p: project, i: item.id, f: status.id, o: option.id },
    );

    // **WRITE, THEN READ BACK.** The mutation's exit code says the request
    // was accepted, not that the value stuck — GitHub's built-in project
    // automations fire off the same events and race this one. A write whose
    // effect is never read is indistinguishable from one overwritten a
    // millisecond later (`.claude/rules/checks-must-be-able-to-fail.md`,
    // the sixth shape).
    const back = await gql(
      token,
      `query($i:ID!){node(id:$i){... on ProjectV2Item{fieldValues(first:50){
         pageInfo{hasNextPage}
         nodes{... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}}}}}}`,
      { i: item.id },
    );
    const values = back?.node?.fieldValues ?? null;
    const current =
      values?.nodes?.find((v: any) => v?.field?.name === "Status")?.name ?? null;
    if (current === null && values?.pageInfo?.hasNextPage) {
      console.log(
        `::warning::UNMEASURED — Status was not among #${issue}'s first 50 field values and ` +
          `there are more beyond that page, so the read-back measured nothing. The write may ` +
          `well have worked. This is NOT a competing writer.`,
      );
      refused = true;
      continue;
    }
    if (current !== column) {
      console.log(
        `::warning::wrote "${column}" to #${issue} and read back "${current ?? "(nothing)"}". ` +
          `Something else is writing this item's Status and winning — check the project's ` +
          `built-in workflows for a rule that also fires on this event.`,
      );
      refused = true;
      continue;
    }
    console.log(`#${issue} -> "${column}" (${decision.why}), confirmed by read-back.`);
    // A consumer that names no pipeline account takes no hand-edit reading, so
    // a marker there would be one more comment per lane for nothing.
    if (pipelineAccount === null) continue;
    // A write onto a card already in that lane makes no timeline event, so a
    // marker for it would excuse a person's earlier identical Status write.
    if (beforeLane === column) continue;
    const unmarked = await leaveRunMarker(repo, issue, column);
    if (unmarked !== null) {
      console.log(
        `::warning::wrote "${column}" to #${issue}, but ${unmarked}, so the hand-edit reading ` +
          `will count project status ${column} on #${issue} as a hand edit. The lane stays written.`,
      );
      refused = true;
    }
  }

  return refused ? EXIT_REFUSED : 0;
}

if (import.meta.main) {
  main()
    .then(code => process.exit(code))
    .catch(e => {
      console.log(`::warning::UNMEASURED — ${e}`);
      process.exit(EXIT_REFUSED);
    });
}
