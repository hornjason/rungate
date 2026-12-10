export const meta = {
  name: 'prove',
  description: 'Standalone verification: prove a fix solves the user problem. GOAL → VERIFY-DEPLOYED → VALIDATE → VERDICT → OUTPUT',
  whenToUse: 'After /ship-issue to prove the fix works. Standalone on any issue. Replaces reading prove SKILL.md manually.',
  phases: [
    { title: 'Goal', detail: 'Read issue, extract what was fixed, load chain context' },
    { title: 'Verify-Deployed', detail: 'Confirm fix commit is on main' },
    { title: 'Validate', detail: 'Spawn B3 reproducer + optional Quinn for UI' },
    { title: 'Verdict', detail: 'Mechanical verdict from criteriaResults' },
    { title: 'Output', detail: 'Write prove-evidence.json, post proof comment, add label, telemetry' },
  ],
}

// ── Structured output schemas ────────────────────────────────

// ──── PROVE-SCHEMAS-START ────
// #4344: every success criterion arrives as { id, text }. The id is the one the
// criterion states for itself ("SC-12", "AC-2.1"), or "" when it states none:
// computeVerdict reads "" as an unreadable criterion (INCONCLUSIVE), and no
// later step pulls an id out of the text.
const ISSUE_SCHEMA = {
  type: 'object',
  properties: {
    issueGoal: { type: 'string' },
    issueTitle: { type: 'string' },
    issueBody: { type: 'string' },
    labels: { type: 'array', items: { type: 'string' } },
    successCriteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, text: { type: 'string' } },
        required: ['id', 'text'],
      },
    },
    hasUIACs: { type: 'boolean' },
  },
  required: ['issueGoal', 'issueTitle', 'issueBody'],
}

const CRITERIA_ENTRIES_SCHEMA = {
  type: 'object',
  properties: {
    ran: { type: 'boolean' },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, text: { type: 'string' } },
        required: ['id', 'text'],
      },
    },
  },
  required: ['ran', 'entries'],
}

const DEPLOY_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    deployed: { type: 'boolean' },
    commitSHA: { type: 'string' },
    branch: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['deployed', 'commitSHA'],
}

// Extracted and executed by test/prove-workflow-evidence.test.ts (#2254). Every
// criteria row carries its evidence, because ProveEvidenceSchema requires it,
// and the reproducer reports the after-state it observed and where. The
// environments and types are the contract's (gates/schema.ts) and the
// reproducer prompt's: no screenshot, because the reproducer has no browser.
// Quinn has one, so Quinn may report a screenshot (#2262). Each type list is
// AFTER_OBSERVERS in gates/gate-executor.ts, restated because this file
// cannot import (#69); the test holds them equal.
const REPRODUCER_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PROVEN', 'UNPROVEN', 'INCONCLUSIVE'] },
    criteriaResults: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          scId: { type: 'string' },
          verdict: { type: 'string', enum: ['PASS', 'FAIL', 'SKIP'] },
          evidence: { type: 'string' },
        },
        required: ['scId', 'verdict', 'evidence'],
      },
    },
    reproduced: { type: 'boolean' },
    gaps: { type: 'array', items: { type: 'string' } },
    // One entry per criterion owed to Quinn; `id` is the criterion's own id and
    // nothing else (#4344: the verdict reads no id out of `reason`).
    quinnNeeded: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
        required: ['id'],
      },
    },
    afterEvidence: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['text', 'api', 'data'] },
        path: { type: 'string' },
        capturedAt: { type: 'string' },
        environment: { type: 'string', enum: ['local', 'prod'] },
        description: { type: 'string' },
      },
      required: ['type', 'capturedAt', 'environment', 'description'],
    },
  },
  required: ['verdict', 'criteriaResults', 'reproduced'],
}

const CONTAINER_UP_SCHEMA = {
  type: 'object',
  properties: {
    output: { type: 'string' },
  },
  required: ['output'],
}

// The container's own state, read by a second agent that did not start it (#4298)
const CONTAINER_HEALTH_SCHEMA = {
  type: 'object',
  properties: {
    httpCode: { type: 'string' },
  },
  required: ['httpCode'],
}

// The container is up only when a health read says so: a start that was issued
// and never read healthy is not a started container (#4298)
function containerReadsHealthy(upResult) {
  return /^[23]\d\d$/.test(String(upResult?.httpCode ?? '').trim())
}

const QUINN_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    findings: { type: 'array', items: { type: 'string' } },
    criteriaResults: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          scId: { type: 'string' },
          verdict: { type: 'string', enum: ['PASS', 'FAIL', 'SKIP'] },
          evidence: { type: 'string' },
        },
        required: ['scId', 'verdict', 'evidence'],
      },
    },
    afterEvidence: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['text', 'api', 'data', 'screenshot'] },
        path: { type: 'string' },
        capturedAt: { type: 'string' },
        environment: { type: 'string', enum: ['local', 'prod'] },
        description: { type: 'string' },
      },
      required: ['type', 'capturedAt', 'environment', 'description'],
    },
  },
  required: ['verdict'],
}
// ──── PROVE-SCHEMAS-END ────

const RECORD_SCHEMA = {
  type: 'object',
  properties: {
    written: { type: 'boolean' },
    verdict: { type: 'string', enum: ['PROVEN', 'UNPROVEN', 'INCONCLUSIVE'] },
    reason: { type: 'string' },
  },
  required: ['written'],
}

// ── Args ─────────────────────────────────────────────────────

let parsedArgs = args || {}
if (typeof parsedArgs === 'string') {
  try { parsedArgs = JSON.parse(parsedArgs) } catch { parsedArgs = {} }
}

if (!parsedArgs.issue) {
  return { status: 'ARGS_ERROR', message: 'Usage: Workflow({ name: "prove", args: { issue: N, projectRoot: "/path" } })' }
}

const ISSUE = parsedArgs.issue
const REPO = parsedArgs.repo || 'hornjason/asaCommandCenter'
const ISSUE_REPO = parsedArgs.issueRepo || REPO
const PROJECT_ROOT = parsedArgs.projectRoot || ''
if (!parsedArgs.harnessRoot) return { status: 'ARGS_ERROR', message: 'harnessRoot is required' }
const HARNESS_ROOT = parsedArgs.harnessRoot
const HOME = parsedArgs.home || PROJECT_ROOT.split('/Projects/')[0] || ''
const SLUG = parsedArgs.slug || `ddb-${ISSUE}`
const WORK_DIR = parsedArgs.workDir || `${HOME}/.rungate/${SLUG}`
// #809: UI evidence is read from a directory this run owns, never from a glob
// over /tmp. `screenshotDirFor` in lib/screenshot-discovery.ts is the one
// binding for the name; it is spelled here only because a prompt is a string
// and cannot import. Keep the two in step — test/screenshot-discovery.test.ts
// asserts this workflow names the helper.
const SCREENSHOT_DIR = `${WORK_DIR}/screenshots`
const PROVE_PROMPT = `${HARNESS_ROOT}/gates/prompts/prove-reproducer.md`
// #1035: the run artefact every prompt below reads instead of the project's
// own config file (ADR-002 D1). Written once, by scripts/resolve-config.ts,
// into this run's work directory — never into the project tree.
const RESOLVED_CONFIG_PATH = `${WORK_DIR}/resolved-config.json`

// ── Agent brief loader (config-driven) ────────────────────
const ROLES = parsedArgs.roles || {}

// SC-406: Parse brief Context section at prompt-build time → explicit Read steps
const CONTEXT_CACHE = {}
async function loadContextPaths(role, briefPath) {
  if (CONTEXT_CACHE[role]) return CONTEXT_CACHE[role]
  try {
    const result = await agent(`
Run this command and return the JSON result:
bun -e "import {parseContextPaths} from '${HARNESS_ROOT}/lib/brief-context-parser.ts'; import {readFileSync} from 'fs'; console.log(JSON.stringify(parseContextPaths(readFileSync('${briefPath}','utf-8'))))"
Return only the raw JSON array.
    `, { label: `ctx-${role}`, schema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } } } })
    CONTEXT_CACHE[role] = (result && result.paths) || []
  } catch {
    CONTEXT_CACHE[role] = []
  }
  return CONTEXT_CACHE[role]
}

async function briefedAgent(prompt, opts = {}) {
  const role = opts.role
  const callerSetIsolation = 'isolation' in opts
  delete opts.role
  if (role) {
    const roleConfig = ROLES[role]
    const briefPath = roleConfig?.brief
      ? `${PROJECT_ROOT}/${roleConfig.brief}`
      : `${PROJECT_ROOT}/.claude/agents/${role}.md`
    if (!callerSetIsolation) {
      if (roleConfig?.isolation) opts.isolation = roleConfig.isolation
      else opts.isolation = 'worktree'
    }
    if (opts.isolation === 'worktree') opts.cwd = PROJECT_ROOT

    const contextPaths = await loadContextPaths(role, briefPath)
    const readSteps = [`1. Read ${briefPath} — your identity, rules, and workflow`]
    contextPaths.forEach((p, i) => readSteps.push(`${i + 2}. Read \`${p}\``))

    const briefPrefix = `MANDATORY FIRST STEPS — do these BEFORE anything else:\n${readSteps.join('\n')}\n\nDo NOT start the task until you have completed ALL Read steps above. Now here is your task:\n\n`
    return agent(briefPrefix + prompt, opts)
  }
  return agent(prompt, opts)
}

// ── Chain detection ──────────────────────────────────────────

const GOAL_RECORD_PATH = `${WORK_DIR}/goal-record.json`
const SHIP_EVIDENCE_PATH = `${WORK_DIR}/ship-evidence.json`

// ════════════════════════════════════════════════════════════
// PHASE 1: GOAL — Read issue, extract what was fixed
// ════════════════════════════════════════════════════════════

phase('Goal')
log(`Prove #${ISSUE}: reading issue and chain context`)

const issueData = await agent(`
Read this GitHub issue and extract the goal.

Retrieve the issue:
  bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts issue-get --repo ${ISSUE_REPO} --issue ${ISSUE}

It prints one JSON object with number, title, body, state and labels.

Also check for chain artifacts:
1. test -f ${GOAL_RECORD_PATH} && echo "GOAL_RECORD: exists" || echo "GOAL_RECORD: none"
2. test -f ${SHIP_EVIDENCE_PATH} && echo "SHIP_EVIDENCE: exists" || echo "SHIP_EVIDENCE: none"

If goal-record.json exists, read it and extract the structured SCs.
If ship-evidence.json exists, read it and extract mergeCommitSha.

Extract from the issue-get result:
1. issueGoal — main goal statement
2. issueTitle — the title
3. issueBody — full body text
4. labels — label names
5. successCriteria — each SC/AC (from goal-record.json if chain mode, else from issue body), as { id, text }:
   id is the id the criterion states for itself, copied exactly ("SC-12", "AC-2.1"); text is the criterion.
   One entry per criterion, even when one line carries several. If a criterion states no single id, set id to ""
   and put the line in text: never invent, split or shorten an id.
6. hasUIACs — true if any AC mentions UI, screenshot, visual, page, component, render
`, { label: 'read-issue', phase: 'Goal', schema: ISSUE_SCHEMA })

if (!issueData) return { status: 'GOAL_FAILED', message: `Could not read issue #${ISSUE}` }
log(`Goal: "${issueData.issueTitle}" — UI ACs: ${issueData.hasUIACs ? 'yes' : 'no'}`)

// The issue's own criteria with their ids, read by code (#4344): the agent above
// still writes an {id, text} list from a prompt, and an id it drops or merges
// would never be owed a PASS row. precompute-goal reads each checklist line's id
// through lib/issue-extraction.ts (id null when a line states none or several);
// computeVerdict owes every one of them, whatever the agent listed. When the
// script refuses or cannot run, the agent's list stands alone, as before.
const criteriaEntriesResult = await agent(`
Run exactly this command and report what it prints:

bun ${HARNESS_ROOT}/scripts/precompute-goal.ts --issue ${ISSUE} --repo ${ISSUE_REPO} --project-root ${shellQuote(PROJECT_ROOT)}

It prints one JSON object. Copy goalData.successCriteriaEntries into "entries" exactly as printed
(each { id, text }; an id of null becomes ""), and set "ran" to true. If the command exits non-zero
or prints no goalData.successCriteriaEntries array, set "ran" to false and "entries" to [].
Never write an entry yourself.
`, { label: 'criteria-entries', phase: 'Goal', schema: CRITERIA_ENTRIES_SCHEMA })
issueData.successCriteria = mergeCriteria(issueData.successCriteria, criteriaEntriesResult)

// ── Resolve the project config, once, into this run's work directory ──
// #1035: every prompt below used to name the project's config file by path.
// That is ADR-002 D1's violation and it had already stopped working for any
// consumer on the directory layout — the instruction pointed at a file that
// is not there, the agent reported `{}`, and an unconfigured prove run and a
// project with no container were the same reading. `scripts/resolve-config.ts`
// is the subprocess boundary: it understands every supported layout,
// normalises the keys, and refuses rather than returning an empty object.
const projectConfigResult = await agent(`
Run exactly these two commands in order and report the result of the second
(the first clears a file a previous run left in this work directory, so a
refused config leaves nothing behind for a later step to read):

rm -f ${RESOLVED_CONFIG_PATH}
bun ${HARNESS_ROOT}/scripts/resolve-config.ts --project ${shellQuote(PROJECT_ROOT)} --out ${RESOLVED_CONFIG_PATH}

It writes this project's resolved rungate config to that path and prints the
same JSON on stdout. Do NOT read the project's own config file — it may be in
either of two layouts and the keys in it are the authored spellings rather
than the normalised ones every instruction in this run uses.

If it exits ZERO, report configResolved: true and the fields below from the
JSON it printed.

If it exits NON-ZERO it could not resolve a config. Report
configResolved: false and nothing else. Do NOT invent an empty object: a
project with no resolvable config has not been read, and that is a different
state from one that configures no container.
`, { label: 'load-config', schema: {
  type: 'object',
  properties: {
    configResolved: { type: 'boolean' },
    pages: { type: 'object' },
    apiUrl: { type: 'string' },
    uiUrl: { type: 'string' },
    container: { type: 'object', properties: {
      port: { type: 'number' },
      rebuildCommand: { type: 'string' },
      proveUpCommand: { type: 'string' },
      proveDownCommand: { type: 'string' },
      healthPath: { type: 'string' },
      hosts: { type: 'array', items: { type: 'string' } },
    }},
  },
}})
const configResolved = projectConfigResult?.configResolved === true
if (!configResolved) {
  log(`Config UNRESOLVED at ${PROJECT_ROOT} — container and page config are UNMEASURED, not absent`)
}
const projectConfig = projectConfigResult || {}
// A config the resolver refused (a container command the consumer's
// forbiddenCommands forbids, #4314) is never read from the agent's report.
const containerConfig = configResolved ? (projectConfig.container || null) : null

// ════════════════════════════════════════════════════════════
// PHASE 2: VERIFY-DEPLOYED — Confirm fix is on main
// ════════════════════════════════════════════════════════════

phase('Verify-Deployed')
log('Checking fix is deployed to main')

const deployCheck = await agent(`
Verify the fix for issue #${ISSUE} is on main:

1. Check for ship-evidence.json: test -f ${SHIP_EVIDENCE_PATH}
   If it exists, read it and extract mergeCommitSha.

2. If mergeCommitSha exists:
   git -C ${shellQuote(PROJECT_ROOT || '.')} branch --contains <sha> | grep -q main && echo "ON_MAIN" || echo "NOT_ON_MAIN"

3. If no mergeCommitSha (standalone mode):
   git -C ${shellQuote(PROJECT_ROOT || '.')} log --oneline --all --grep="#${ISSUE}" | head -5
   Use the latest commit SHA found.
   Verify it is on main: git -C ${shellQuote(PROJECT_ROOT || '.')} branch --contains <sha> | grep -q main

4. Get current HEAD:
   git -C ${shellQuote(PROJECT_ROOT || '.')} rev-parse HEAD

Report: deployed (boolean), commitSHA (the fix commit or HEAD), branch, reason.
`, { label: 'deploy-check', phase: 'Verify-Deployed', schema: DEPLOY_CHECK_SCHEMA })

if (!deployCheck || !deployCheck.deployed) {
  log(`VERIFY-DEPLOYED FAILED: ${deployCheck?.reason || 'fix not on main'}`)
  return {
    status: 'DEPLOY_FAILED',
    issue: ISSUE, slug: SLUG,
    reason: deployCheck?.reason || 'Fix commit not found on main',
    workDir: WORK_DIR,
  }
}

const COMMIT_SHA = deployCheck.commitSHA || 'unknown'
log(`Fix deployed: ${COMMIT_SHA.slice(0, 8)} on main`)

// ════════════════════════════════════════════════════════════
// PHASE 3: VALIDATE — Spawn B3 reproducer + optional Quinn
// ════════════════════════════════════════════════════════════

phase('Validate')

// Ensure dev server is running for OUTCOME AC evidence collection
if (PROJECT_ROOT) {
  log('Checking dev server availability')
  // #304: this prompt used to name a health route of its own. The path is the
  // consumer's and comes from config; with no `dev.healthPath` set the answer
  // is UNMEASURED, and the agent is told so explicitly — guessing a route 404s
  // on a healthy server and "could not check" must never become "it is down".
  await agent(`
Check if the dev server is running. Read ${RESOLVED_CONFIG_PATH} to get
dev.apiBase, dev.healthPath and dev.start. That is this run's resolved config,
written by scripts/resolve-config.ts at Goal. Do NOT read the project's own
config file.

1. If ${RESOLVED_CONFIG_PATH} does not exist, or dev.apiBase or dev.healthPath
   is missing, report UNMEASURED and stop. Do NOT
   guess a health route and do NOT report the server as down — an unconfigured probe
   is not a failed one, and a guessed path 404s on a server that is up.
2. Otherwise try: curl -sf "<dev.apiBase><dev.healthPath>" -o /dev/null && echo "DEV_UP" || echo "DEV_DOWN"
3. If DEV_DOWN and dev.start exists:
   - Run: ( cd ${shellQuote(PROJECT_ROOT)} && <dev.start> ) &
   - Wait 10 seconds, then retry the health check
   - Report: started (boolean), apiBase, command used
4. If DEV_UP: report already running

Report the dev server status as UP, DOWN or UNMEASURED.
`, { label: 'ensure-dev-server', phase: 'Validate' })
}

log('Spawning B3 Prove Reproducer')

// Read before-state context for the reproducer
const beforeContext = await agent(`
Check for before-state evidence:
1. test -f ${WORK_DIR}/workflow-state.json && echo "WF_STATE: exists" || echo "WF_STATE: none"
2. If workflow-state.json exists, read it and report beforeStateStatus, which
   the prove gate wrote. It is one of three readings and they are different
   facts — report the one you found, by name (#1540):
   - CAPTURED: a before-state exists. Describe it; it is what step 4 of the
     reproducer compares against.
   - DECLARED_NONE: /goal looked and recorded that there was nothing to
     capture. There is no comparison to make and that is a measurement.
   - UNMEASURED, or no beforeStateStatus at all: nothing captured a
     before-state for this run. Report "before-state UNMEASURED" and quote
     beforeStateUnmeasured if it is there. Do NOT describe this as a
     before-state of "none" and do NOT invent one from the issue body — an
     absent measurement is not an empty one, and only one of them is
     reportable.
3. Read the issue body for reproduction steps.

Check this run's resolved config for API/UI bases — written by
scripts/resolve-config.ts at Goal. Do NOT read the project's own config file:
4. test -f ${RESOLVED_CONFIG_PATH} && cat ${RESOLVED_CONFIG_PATH} || echo "CONFIG_UNRESOLVED"

Report the before-state description, reproduction steps, apiBase, and uiBase.
Return as a string summary.
`, { label: 'before-context', phase: 'Validate' })

// Spawn B3 reproducer agent
const reproducerResult = await agent(`
You are a prove reproducer for issue #${ISSUE}.
Read the prove reproducer prompt at ${PROVE_PROMPT} for your full instructions.

## Issue
Title: ${issueData.issueTitle}
Body (first 2000 chars): ${(issueData.issueBody || '').slice(0, 2000)}

## Success Criteria
${(issueData.successCriteria || []).map(sc => `${sc.id || '(no id)'}: ${sc.text}`).join('\n') || 'Derive from issue body'}

## Before State
${beforeContext || 'UNMEASURED: the before-context step reported nothing. Nothing captured a before-state for this run (#1540).'}

## Fix Commit
${COMMIT_SHA}

## Environment
Project root: ${PROJECT_ROOT || 'not set'}

## Instructions
1. Read ${PROVE_PROMPT} for your full protocol.
2. For CODE ACs: run evidence commands (grep, bun test, curl) against current code.
3. For UI/OUTCOME ACs: output SKIP with reason "B3 limitation: no browser tools — requires Quinn".
4. Compare before-state against current after-state — but only if the Before
   State above is CAPTURED. If it is UNMEASURED or DECLARED_NONE, report the
   comparison as UNMEASURED naming which, and move on. Do not reconstruct a
   before-state from the issue body and compare against that: a comparison
   against a guess is not a comparison, and it is indistinguishable from a
   real one in your output.
5. Capture real evidence for each criterion.

Report each criterion's row under the id printed before it in the criteria list
(scId is that id, character for character). Output your verdict, criteriaResults,
reproduced, gaps, and quinnNeeded: one entry per criterion needing Quinn, its
\`id\` the criterion's own id and nothing else (put any explanation in \`reason\`).
`, { label: 'b3-reproducer', phase: 'Validate', schema: REPRODUCER_SCHEMA })

let allCriteriaResults = reproducerResult?.criteriaResults || []
// The criteria the reproducer sent to Quinn, by the \`id\` field of each entry:
// they must each carry a PASS row at every verdict, including the recompute
// after self-heal re-validation (#4344).
const quinnOwedIds = owedIdsOf(reproducerResult?.quinnNeeded)
// #2254: the after-state the latest validation observed. Paired with the
// criteria it came with, so a self-heal re-validation replaces both together.
// #2262: and with who observed it, which decides whether a screenshot counts.
let latestAfter = { evidence: reproducerResult?.afterEvidence, observer: 'reproducer' }
let quinnResults = null

// Spawn Quinn for UI ACs if needed
// Set only from a health read that sees the container up, never from issuing the start (#4298)
let proveContainerStarted = false
let proveStartIssued = false
const needsQuinn = issueData.hasUIACs ||
  (reproducerResult?.quinnNeeded && reproducerResult.quinnNeeded.length > 0)

if (needsQuinn) {
  log('UI ACs detected — starting prove container with prod data, then spawning Quinn')

  // Start prove container with prod data (config-driven)
  if (!containerConfig) {
    log(configResolved ? 'WARN: No container config in the resolved config — skipping prove container' : 'WARN: config UNRESOLVED, so the container config is UNMEASURED — skipping prove container')
  } else {
    // proveUpCommand only: a consumer's rebuild command never reaches an agent (#4298)
    const proveUpCmd = containerConfig.proveUpCommand
    const provePort = containerConfig.port
    const proveHost = (containerConfig.hosts || [])[0]
    const proveHealthPath = containerConfig.healthPath || '/'

    const proveHealthCurl = `curl -s -o /dev/null -w "%{http_code}" http://${proveHost}:${provePort}${proveHealthPath}`
    // The same string declared as both keys is the consumer's rebuild command under another name (#4298)
    const proveNotRebuild = !(proveUpCmd && proveUpCmd === containerConfig.rebuildCommand)
    if (!proveNotRebuild) log('WARN: proveUpCommand equals the rebuild command — skipping prove container, a rebuild command is never run by an agent')
    // Something already answering before the start cannot be told from this run's container, so it is not counted as started (#4298)
    let proveAddressFree = false
    if (proveUpCmd && proveNotRebuild && proveHost && provePort) {
      const preHealth = await agent(`
You have ONE task: read what already answers on the prove container's address. Run exactly this and report the status code as httpCode (000 if curl failed). Start nothing.

${proveHealthCurl}
      `, { label: 'prove-container-preflight', phase: 'Validate', schema: CONTAINER_HEALTH_SCHEMA })
      const preCode = String(preHealth?.httpCode ?? '').trim()
      proveAddressFree = /^\d{3}$/.test(preCode) && !containerReadsHealthy(preHealth)
      if (!proveAddressFree) log(`WARN: ${!/^\d{3}$/.test(preCode) ? 'the pre-start health read returned no status code' : 'a responder already answers on the prove container address before the start'} — a container this run did not start is not evidence, so it is not counted as started`)
    }

    if (proveUpCmd && proveAddressFree && proveHost && provePort) {
      proveStartIssued = true
      const upResult = await agent(`
You have ONE task: start the prove container with prod data. Run this EXACT command and report the output:

( cd ${shellQuote(PROJECT_ROOT)} && ${proveUpCmd} ) 2>&1 | tail -20

Report the command output. Do not judge whether the container came up: that is read separately.
      `, { label: 'prove-container-up', phase: 'Validate', schema: CONTAINER_UP_SCHEMA })
      // The start agent's word is never the evidence: a second agent reads the container's own health endpoint (#4298)
      const healthResult = upResult ? await agent(`
You have ONE task: read the prove container's health. Run exactly this and report the status code as httpCode (000 if curl failed). Start nothing.

${proveHealthCurl}
      `, { label: 'prove-container-health', phase: 'Validate', schema: CONTAINER_HEALTH_SCHEMA }) : null
      proveContainerStarted = containerReadsHealthy(healthResult)
      if (!proveContainerStarted) log(`WARN: prove container start issued but its own health read was not 2xx/3xx (httpCode ${healthResult?.httpCode ?? 'none'})`)
    } else {
      log('WARN: container not started (no proveUpCommand, host or port, or its address was not free, or proveUpCommand is the rebuild command) — skipping prove container (no rebuild command is used in its place)')
    }
  }

  const quinnACs = (reproducerResult?.quinnNeeded || []).map(q => q?.reason ? `${q.id}: ${q.reason}` : String(q?.id || '')).join('\n') ||
    (issueData.successCriteria || []).filter(sc =>
      /ui|screenshot|visual|page|component|render|display|show/i.test(sc.text)
    ).map(sc => `${sc.id || '(no id)'}: ${sc.text}`).join('\n')

  // Extract reproduction context from issue body for Quinn (#506)
  const issueBodyText = issueData.issueBody || ''
  const reproStepsMatch = issueBodyText.match(/(?:reproduction|repro|steps to reproduce|how to reproduce)[:\s]*\n([\s\S]*?)(?:\n##|\n\*\*|$)/i)
  const reproSteps = reproStepsMatch ? reproStepsMatch[1].trim() : ''
  const inputModeMatch = issueBodyText.match(/\b(email\s*subject|freeform|url|manual\s*entry|csv\s*upload)\s*mode/i)
  const inputMode = inputModeMatch ? inputModeMatch[0] : ''

  // No started container, no Quinn: a verdict against a container nobody started is a false proof (#4298)
  if (!proveContainerStarted) log('WARN: prove container not started — Quinn skipped, UI criteria stay UNMEASURED')
  quinnResults = !proveContainerStarted ? null : await agent(`
You are Quinn Torres, QA specialist. You have Playwright MCP tools available.

## Issue #${ISSUE}: ${issueData.issueTitle}
Fix commit: ${COMMIT_SHA}

## Issue Context (from issue body)
${issueBodyText.slice(0, 1500)}

${reproSteps ? `## Reproduction Steps (from issue)\n${reproSteps}\n` : ''}${inputMode ? `## Input Mode: ${inputMode}\nTest with THIS specific mode — do not use a different one.\n` : ''}
## Available Playwright MCP Tools (use these, NOT manual browser)
- browser_navigate(url) — go to URL
- browser_snapshot() — get accessibility tree (text, fast, preferred over screenshots)
- browser_click(element) — click by ref from snapshot
- browser_type(element, text) — type text into element
- browser_take_screenshot({ filename }) — capture PNG evidence
- browser_verify_text_visible(text) — assert text on page

## Where screenshots MUST go (#809)
BEFORE your first screenshot, run: mkdir -p ${SCREENSHOT_DIR}
Create it even if you end up taking none — an absent directory means nobody
looked, an empty one means you looked and had nothing to show, and the two
are reported differently.

Then pass an explicit absolute filename to EVERY screenshot:
  browser_take_screenshot({ filename: "${SCREENSHOT_DIR}/<ac-id>-<what-it-shows>.png" })

With no filename the tool writes .playwright-mcp/page-{timestamp}.png under
its own workspace root, which is not this directory and will not be collected.
Only files in the directory above are attached to the pull request.

## Target URLs
Read ${RESOLVED_CONFIG_PATH} for page paths and container config — this run's
resolved config, written by scripts/resolve-config.ts at Goal. Do NOT read the
project's own config file.
Prove container base: http://${(containerConfig?.hosts || [])[0] || 'CONFIG_MISSING'}:${containerConfig?.port || 'CONFIG_MISSING'}

## ACs to verify (UI/OUTCOME — skipped by B3)
${quinnACs}

## Test Plan for #${ISSUE} on PROVE CONTAINER
1. Verify fix deployed: git -C ${shellQuote(PROJECT_ROOT)} rev-parse --short HEAD should match ${COMMIT_SHA.slice(0, 8)}
2. For each AC:
   a. browser_navigate(prove container URL + page path from the resolved config's pages map)
   b. browser_snapshot() — verify page loaded
   c. Perform action (browser_click, browser_type, etc.)
   d. browser_snapshot() or browser_verify_text_visible() to verify
   e. browser_take_screenshot({ filename: "${SCREENSHOT_DIR}/<ac-id>.png" }) for evidence
3. Test as a brand-new user — use actual data from the prove container
4. Report PASS/FAIL per AC with tool output as evidence

IMPORTANT: Test on the PROVE CONTAINER (config-driven URL above), NOT dev server.
${reproSteps ? 'Follow the reproduction steps from the issue body EXACTLY.' : ''}

## afterEvidence — the after-state you observed
Report ONE afterEvidence object for the fixed state you saw:
- type: screenshot (path: the absolute file under ${SCREENSHOT_DIR}), or text, api, data
- capturedAt: when you observed it, as an ISO time
- environment: prod for the prove container above, local for anything else
- description: what the page showed, in one sentence
Leave it out if you observed no after-state. It is what the run records as
proof, so a screenshot you did not take is a false proof.

Report verdict, criteriaResults and afterEvidence.
  `, { label: 'quinn-prove', phase: 'Validate', schema: QUINN_SCHEMA })

  // Merge Quinn results into allCriteriaResults (replace SKIPs from B3)
  // A reply with no criteriaResults leaves the reproducer's SKIPs in place;
  // computeVerdict reads those as unmeasured (#4308).
  allCriteriaResults = mergeQuinnCriteria(allCriteriaResults, quinnResults?.criteriaResults, quinnOwedIds)
  // No container, so no UI criterion was measured, whether or not the reproducer
  // emitted a SKIP row or listed one in quinnNeeded: record that as a SKIP row
  // of its own, which computeVerdict reads as unmeasured and self-heal keeps (#4298)
  if (!proveContainerStarted) {
    allCriteriaResults = [...allCriteriaResults, { scId: 'UI-UNMEASURED', verdict: 'SKIP', evidence: 'prove container not started: UI criteria were not measured' }]
  }
  latestAfter = foldQuinnAfterEvidence(latestAfter, quinnResults)
  log(`Quinn: ${quinnResults?.verdict || 'no result'}`)
}

// Upload Quinn screenshots to GitHub
let screenshotMarkdown = ''
if (needsQuinn) {
  // #809: read ONE directory this run owns. The previous form globbed all of
  // /tmp for two filename patterns and published every match as a public
  // gist — unscoped by run, issue or project, on a machine that carries a
  // dozen concurrent worktrees. It had also never once matched, because
  // Playwright writes .playwright-mcp/page-{timestamp}.png and neither
  // pattern describes that, so UI evidence had never been attached to
  // anything while the phase reported success.
  //
  // The decision lives in lib/screenshot-discovery.ts because a string inside
  // a prompt cannot be tested; this is the thin call to it.
  const screenshotUploadResult = await agent(`
Run this command and return its JSON output verbatim:

bun -e "
import { uploadScreenshotsToIssue } from '${HARNESS_ROOT}/lib/screenshot-upload.ts';
import { discoverScreenshots, describeScan } from '${HARNESS_ROOT}/lib/screenshot-discovery.ts';

const scan = discoverScreenshots('${SCREENSHOT_DIR}');
if (scan.kind !== 'found') {
  console.log(JSON.stringify({ uploaded: [], failed: [], markdownLinks: [], scan: scan.kind, note: describeScan(scan) }));
} else {
  const result = await uploadScreenshotsToIssue(${ISSUE}, '${ISSUE_REPO}', scan.files);
  console.log(JSON.stringify({ ...result, scan: scan.kind, note: describeScan(scan) }));
}
"

Return only the raw JSON object. Do not look for screenshots anywhere else.
  `, { label: 'upload-screenshots', phase: 'Validate' })

  if (screenshotUploadResult?.markdownLinks?.length > 0) {
    screenshotMarkdown = '\n\n## Evidence Screenshots\n\n' + screenshotUploadResult.markdownLinks.join('\n\n')
    log(`Uploaded ${screenshotUploadResult.markdownLinks.length} screenshots`)
  } else {
    // The silence that hid this. An empty result used to fall out of the `if`
    // with nothing written anywhere, so a feature that had never worked read
    // exactly like a run with nothing to show.
    log(`No evidence screenshots attached — ${screenshotUploadResult?.note || `no reading returned from the upload step for ${SCREENSHOT_DIR}`}`)
  }
}

// ════════════════════════════════════════════════════════════
// PHASE 4: VERDICT — Mechanical computation + self-heal loop
// ════════════════════════════════════════════════════════════

phase('Verdict')

const MAX_SELF_HEAL_ATTEMPTS = 3

// ──── SELF-HEAL-COMMIT-START ────
/**
 * The commit-and-push the self-heal agent is told to run (#1082).
 *
 * Ported as TEXT from `workflows/ship.js` — its commit prompt's `main|master`
 * refusal and its COMMIT-STAGING block — because `workflows/*.js` cannot
 * import (#69). Two positions stating one policy is a real cost, and what
 * keeps them from diverging is `test/prove-self-heal-commit.test.ts`: it
 * evaluates this block and runs it against a real repository, so a guard that
 * is present in the string but does not refuse goes red.
 *
 * Three defects on one line of the prompt this replaces:
 *
 *   - `git add -A` with nothing in front of it. It is still `add -A`, for
 *     the reason ship.js gives: under `-C <root>` it stages exactly what
 *     `git status --porcelain` reports, and the portable ways of enumerating
 *     that output mangle filenames containing spaces. What changed is that
 *     it is now unreachable unless the branch AND the tree have both been
 *     read and both agreed. Self-heal runs in PROJECT_ROOT — the SHARED
 *     checkout, not a per-run worktree — so an unguarded sweep there takes
 *     every other session's uncommitted work with the fix.
 *   - no branch refusal at all, where ship.js has one. #136/#267: unreviewed
 *     agent output on the default branch is the failure being guarded.
 *   - an unquoted path, so a project root containing a space broke the
 *     command. It reaches the shell through `shellQuote` now; the other
 *     unquoted interpolations in this file are #1086, not this change.
 *
 * The `""` arm is deliberate and is NOT in ship.js's version. A detached
 * HEAD and an unreadable tree both print nothing, and falling through to the
 * `*)` arm would commit there — `0`, `{}`, `null` and `""` are
 * indistinguishable from success, so an unread branch refuses.
 */
// ──── SHELL-QUOTE-START ────
// Single-quote a shell word. Single quotes are the only shell quoting with
// no interior expansion at all, so a path containing a space, a `$` or a
// backtick all survive. `"${…}"` stops at the space and leaves the rest
// expanding, which is the cheapest wrong fix for #1086 and not accepted.
//
// INLINED, not imported: the workflow sandbox has no require, no dynamic
// import() and no filesystem (#69). `lib/workflow-security.ts` is the
// source of truth; test/workflow-prompt-top-level-cd.test.ts runs every
// copy against the same inputs and fails on any divergence, so changing
// one means changing all of them.
function shellQuote(word) {
  return `'${String(word).replace(/'/g, "'\\''")}'`
}
// ──── SHELL-QUOTE-END ────

function selfHealCommitScript(dir, subject) {
  const d = shellQuote(dir)
  return [
    `branch=$(git -C ${d} branch --show-current)`,
    `case "$branch" in ""|main|master) echo "REFUSING: self-heal will not commit onto [$branch] — an empty branch is a reading that failed, not a branch"; exit 1;; esac`,
    // The path goes in as the quoted ${d}, never as the raw ${dir}: inside a
    // double-quoted shell string `$(...)` and backticks still expand.
    `if [ -z "$(git -C ${d} status --porcelain)" ]; then`,
    `  echo "RUNGATE_NO_CHANGES: git reports no modifications in" ${d} "— nothing to commit"; exit 1;`,
    `fi`,
    `git -C ${d} add -A`,
    `git -C ${d} commit -m ${shellQuote(subject)}`,
    `git -C ${d} push`,
  ].join('\n')
}
// ──── SELF-HEAL-COMMIT-END ────

// ──── PROVE-VERDICT-START ────
// #4308: a criterion nobody measured is not proven. A SKIP row (the
// reproducer's "requires Quinn" that Quinn never replaced, or Quinn's own), and
// a criterion the reproducer owed to Quinn that no row passes, both make the
// run INCONCLUSIVE. A FAIL still wins, so self-heal still runs. Extracted and
// executed by test/prove-workflow-evidence.test.ts.
//
// owed: the ids the reproducer owed to Quinn (owedIdsOf), plain strings.
function mergeQuinnCriteria(rows, quinnRows, owed = []) {
  const owedIds = new Set(owed)
  if (!Array.isArray(quinnRows)) return rows
  // Duplicate ids in Quinn's reply: a FAIL is never dropped behind a later PASS.
  const quinnMap = new Map()
  for (const cr of quinnRows) {
    const had = quinnMap.get(cr.scId)
    if (!had || (had.verdict !== 'FAIL' && (cr.verdict === 'FAIL' || cr.verdict === 'PASS'))) quinnMap.set(cr.scId, cr)
  }
  // Quinn replaces a SKIP, and a Quinn FAIL overrides a reproducer PASS: a UI
  // failure is never dropped behind a pass for the same criterion.
  const merged = rows.map(cr => {
    const q = quinnMap.get(cr.scId)
    return (q && (cr.verdict === 'SKIP' || q.verdict === 'FAIL' || (q.verdict === 'SKIP' && owedIds.has(cr.scId)))) ? q : cr
  })
  // Add any Quinn results for ACs not in B3 output
  for (const qr of quinnMap.values()) {
    if (!merged.some(cr => cr.scId === qr.scId)) merged.push(qr)
  }
  return merged
}

// Self-heal re-validation: fresh rows replace earlier ones by id. A row the
// reproducer did not re-measure was measured against code that has since
// changed: a FAIL stays FAIL, a PASS becomes SKIP (not measured after the fix),
// so an omission, or a SKIP over an earlier PASS, is INCONCLUSIVE, never PROVEN.
function mergeRevalidated(prev, fresh) {
  if (!Array.isArray(fresh)) return prev
  const prevMap = new Map(prev.map(cr => [cr.scId, cr]))
  // A fresh SKIP does not clear an earlier FAIL: it is not a re-measurement.
  const out = fresh.map(cr => (cr.verdict === 'SKIP' && prevMap.get(cr.scId)?.verdict === 'FAIL') ? prevMap.get(cr.scId) : cr)
  for (const cr of prev) {
    if (out.some(o => o.scId === cr.scId)) continue
    out.push(cr.verdict === 'PASS' ? { scId: cr.scId, verdict: 'SKIP', evidence: 'not re-measured after the self-heal fix' } : cr)
  }
  return out
}

// The ids the reproducer owed to Quinn: the `id` field of each quinnNeeded
// entry (#4344), never anything read out of an entry's text. An entry with no
// usable id yields "", which computeVerdict reports as unreadable.
function owedIdsOf(quinnNeeded) {
  return (Array.isArray(quinnNeeded) ? quinnNeeded : [])
    .map(e => (e && typeof e.id === 'string') ? e.id.trim() : '')
}

// The criteria computeVerdict owes: the code-read entries (precompute-goal) are
// authoritative, so each is kept, an id-less one as "" (unreadable); the agent's
// own entries add only ids the code did not read (a goal-record.json criterion).
// An agent entry with no id is dropped when code read entries, because the code
// has already listed that line. Without a code reading, the agent's list stands.
function mergeCriteria(agentCriteria, detResult) {
  const agentList = Array.isArray(agentCriteria) ? agentCriteria : []
  const det = (detResult && detResult.ran === true && Array.isArray(detResult.entries)) ? detResult.entries : null
  if (!det || det.length === 0) return agentList
  const out = det.map(e => ({ id: typeof e?.id === 'string' ? e.id.trim() : '', text: String(e?.text ?? '') }))
  const seen = new Set(out.map(e => e.id).filter(Boolean))
  for (const c of agentList) {
    const id = typeof c?.id === 'string' ? c.id.trim() : ''
    if (id && !seen.has(id)) { out.push(c); seen.add(id) }
  }
  return out
}

// requiredIds: ids owed a PASS row (see owedIdsOf). criteria: the issue's
// successCriteria as { id, text }; each id is owed a PASS row too, one without
// an id is reported in `unreadable`, and an empty or absent list is INCONCLUSIVE
// (the issue named nothing to prove). Ids are compared whole, as given. A FAIL still
// wins; everything else unmeasured is INCONCLUSIVE, never PROVEN.
function computeVerdict(criteriaResults, requiredIds = [], criteria) {
  const fc = criteriaResults.filter(cr => cr.verdict === 'FAIL').length
  const psc = criteriaResults.filter(cr => cr.verdict === 'PASS' || cr.verdict === 'SKIP').length
  const required = []
  const unreadable = []
  for (const id of requiredIds) {
    if (typeof id === 'string' && id.trim()) required.push(id.trim())
    else unreadable.push('(a quinnNeeded entry with no id)')
  }
  for (const c of (criteria || [])) {
    const id = typeof c?.id === 'string' ? c.id.trim() : ''
    if (id) required.push(id)
    else unreadable.push(String(c?.text ?? JSON.stringify(c)))
  }
  const missing = [...new Set(required)].filter(id => !criteriaResults.some(cr => cr.scId === id && cr.verdict === 'PASS'))
  // No criteria argument at all is the same as none named: never PROVEN.
  const nothingToProve = !Array.isArray(criteria) || criteria.length === 0
  const unmeasured = criteriaResults.some(cr => cr.verdict === 'SKIP') ||
    missing.length > 0 || unreadable.length > 0 || nothingToProve
  let v
  if (criteriaResults.length === 0) {
    v = 'INCONCLUSIVE'
  } else if (fc > 0) {
    v = 'UNPROVEN'
  } else if (unmeasured) {
    v = 'INCONCLUSIVE'
  } else {
    v = 'PROVEN'
  }
  return { verdict: v, failCount: fc, passSkipCount: psc, missing, unreadable }
}
// ──── PROVE-VERDICT-END ────

let { verdict, failCount, passSkipCount, missing, unreadable } = computeVerdict(allCriteriaResults, quinnOwedIds, issueData.successCriteria || [])
log(`Verdict: ${verdict} — ${passSkipCount} PASS/SKIP, ${failCount} FAIL, ${allCriteriaResults.length} total`)
if (missing.length) log(`Criteria with no PASS row: ${missing.join(', ')}`)
if (unreadable.length) log(`Criteria with no readable id: ${unreadable.join(' | ')}`)

// ── Self-heal loop: on UNPROVEN, spawn Marcus to fix, re-prove ──
let selfHealIteration = 0

while (verdict === 'UNPROVEN' && selfHealIteration < MAX_SELF_HEAL_ATTEMPTS) {
  selfHealIteration++
  log(`Self-heal iteration ${selfHealIteration}/${MAX_SELF_HEAL_ATTEMPTS} — spawning fix agent`)

  const failedCriteria = allCriteriaResults.filter(cr => cr.verdict === 'FAIL')
  const failSummary = failedCriteria.map(cr => `${cr.scId}: ${cr.evidence || 'FAIL'}`).join('\n')

  // Spawn Marcus to fix the failures
  await briefedAgent(`
You are Marcus Webb, senior engineer. Prove found UNPROVEN criteria for issue #${ISSUE}.

## Failed Criteria (iteration ${selfHealIteration}/${MAX_SELF_HEAL_ATTEMPTS})
${failSummary}

## Issue
Title: ${issueData.issueTitle}
Body (first 2000 chars): ${(issueData.issueBody || '').slice(0, 2000)}

## Instructions
1. Read the failed criteria above.
2. Investigate why each criterion failed, in ${PROJECT_ROOT || '.'} — reach it with absolute paths or git -C, never with a top-level cd (#992).
3. Fix the code to address each failure.
4. Run tests: bun test, tsc --noEmit.
5. Commit and push the fix. Run these in order, exactly as written:
${selfHealCommitScript(PROJECT_ROOT || '.', `fix(#${ISSUE}): prove self-heal iteration ${selfHealIteration}`)}

   The branch check is not optional and is not a formality (#136): if it
   refuses, stop and report it — do not switch branches, do not create one,
   and do not push anywhere else. A REFUSING line is the result this step
   needs to see, not an obstacle to route around.

Report what you fixed and evidence that each failed criterion is now addressed.
  `, { label: `self-heal-fix-${selfHealIteration}`, phase: 'Verdict', role: 'marcus' })

  log(`Self-heal fix ${selfHealIteration} complete — re-validating`)

  // Re-run B3 reproducer to check if fixes resolved the failures
  const revalidateResult = await agent(`
You are a prove reproducer for issue #${ISSUE} (self-heal re-validation, iteration ${selfHealIteration}).

## Issue
Title: ${issueData.issueTitle}
Body (first 2000 chars): ${(issueData.issueBody || '').slice(0, 2000)}

## Success Criteria
${(issueData.successCriteria || []).map(sc => `${sc.id || '(no id)'}: ${sc.text}`).join('\n') || 'Derive from issue body'}

## Previously Failed Criteria
${failSummary}

## Fix Commit
Run: git -C ${shellQuote(PROJECT_ROOT || '.')} rev-parse --short HEAD

## Instructions
1. For CODE ACs: run evidence commands (grep, bun test, curl) against current code.
2. For UI/OUTCOME ACs: output SKIP with reason "B3 limitation: no browser tools — requires Quinn".
3. Re-measure EVERY criterion, not only the previously failed ones: the fix may have broken another. A criterion you leave out is recorded as not measured.
4. Read ${PROVE_PROMPT} for the afterEvidence format, then report
   afterEvidence: the after-state you observed in THIS re-validation, and
   where (local or prod). Leave it out if you observed none — never carry over
   an earlier one. A PROVEN without it is recorded as INCONCLUSIVE.

Output your verdict, criteriaResults, reproduced, gaps, afterEvidence.
  `, { label: `self-heal-validate-${selfHealIteration}`, phase: 'Verdict', schema: REPRODUCER_SCHEMA })

  if (revalidateResult?.criteriaResults) {
    allCriteriaResults = mergeRevalidated(allCriteriaResults, revalidateResult.criteriaResults)
    latestAfter = { evidence: revalidateResult.afterEvidence, observer: 'reproducer' }
  }

  const recomputed = computeVerdict(allCriteriaResults, quinnOwedIds, issueData.successCriteria || [])
  verdict = recomputed.verdict
  missing = recomputed.missing
  unreadable = recomputed.unreadable
  failCount = recomputed.failCount
  passSkipCount = recomputed.passSkipCount

  log(`Self-heal iteration ${selfHealIteration} verdict: ${verdict} — ${passSkipCount} PASS/SKIP, ${failCount} FAIL`)
}

if (selfHealIteration >= MAX_SELF_HEAL_ATTEMPTS && verdict === 'UNPROVEN') {
  log(`CIRCUIT BREAKER: prove self-heal exhausted ${MAX_SELF_HEAL_ATTEMPTS} iterations — still UNPROVEN`)
}

// ════════════════════════════════════════════════════════════
// PHASE 5: OUTPUT — Write evidence, post comment, label, telemetry
// ════════════════════════════════════════════════════════════

phase('Output')

// #2254: this used to hand an agent a JSON literal to save with the Write
// tool. It carried the dead JSON schema's contractVersion and none of the
// fields ProveEvidenceSchema requires, and nothing checked it. Now the run
// writes a report and scripts/record-prove-evidence.ts builds, checks and
// writes the artifact through the function B3 uses (#1559), reading the
// before-state from this run's workflow-state.json itself.
// ──── PROVE-REPORT-START ────
// Extracted and executed by test/prove-workflow-evidence.test.ts (#2254).
function proveReport({ issue, commitSHA, verdict, criteriaResults, reproduced, afterEvidence }) {
  const report = {
    issueNumber: issue,
    commitSHA,
    verdict,
    criteriaResults,
    reproduced: reproduced === true,
  }
  // Left out, never filled in, when the reproducer observed no after-state:
  // the script records that as `none` and a PROVEN as INCONCLUSIVE.
  if (afterEvidence !== undefined && afterEvidence !== null) report.afterEvidence = afterEvidence
  return report
}

// The record step's reply is relayed by an agent, and this sandbox has no
// file access to check it against the artifact. So it may only make the
// verdict stricter: it can turn PROVEN into INCONCLUSIVE, and nothing into
// PROVEN. A PROVEN with no written record, or a reply this cannot read, is
// INCONCLUSIVE — an artifact that was not written is no proof.
function settleVerdict(runVerdict, recorded) {
  if (runVerdict !== 'PROVEN') return runVerdict
  if (!recorded || recorded.written !== true) return 'INCONCLUSIVE'
  if (recorded.verdict === 'PROVEN' || recorded.verdict === 'UNPROVEN') return recorded.verdict
  return 'INCONCLUSIVE'
}

// #2262: Quinn's after-evidence replaces the reproducer's when Quinn reported
// one. For a UI criterion the reproducer can only SKIP, so Quinn's browser
// check is the run's after-state. The observer travels with the evidence, and
// the record step passes it beside the report, because the script never takes
// the observer from the report.
function foldQuinnAfterEvidence(latest, reply) {
  if (!reply || reply.afterEvidence === undefined || reply.afterEvidence === null) return latest
  return { evidence: reply.afterEvidence, observer: 'quinn' }
}
// ──── PROVE-REPORT-END ────

const proveReportJson = JSON.stringify(proveReport({
  issue: ISSUE,
  commitSHA: COMMIT_SHA,
  verdict,
  criteriaResults: allCriteriaResults,
  // From the FIRST spawn, deliberately, unlike the criteria and after-evidence:
  // `reproduced` says whether the bug was reproduced in the BEFORE-state
  // (prove-reproducer.md's verdict rules), and only that spawn looks at the
  // before-state. A self-heal re-validation checks a fix's after-state, so its
  // `reproduced` answers a question it was never asked.
  reproduced: reproducerResult?.reproduced,
  afterEvidence: latestAfter.evidence,
}), null, 2)
const PROVE_REPORT_PATH = `${WORK_DIR}/prove-report.json`

const recorded = await agent(`
mkdir -p ${shellQuote(WORK_DIR)}
Write this JSON to ${PROVE_REPORT_PATH} using the Write tool, exactly as given. Do not edit it.

${proveReportJson}

Then run exactly this and report the JSON line it prints:

bun ${shellQuote(`${HARNESS_ROOT}/scripts/record-prove-evidence.ts`)} --work-dir ${shellQuote(WORK_DIR)} --report ${shellQuote(PROVE_REPORT_PATH)} --issue ${shellQuote(String(ISSUE))} --commit ${shellQuote(COMMIT_SHA)} --source prove-workflow --after-observer ${shellQuote(latestAfter.observer)}

It builds prove-evidence.json from the report, checks it against
ProveEvidenceSchema, and writes it only if it passes. Exit 0 means it was
written: report written: true and the verdict and reason it printed — the
verdict may differ from the report's, and that is the point. A non-zero exit
means nothing was written: report written: false with the reason it printed.
Do NOT write prove-evidence.json yourself.
`, { label: 'record-evidence', phase: 'Output', schema: RECORD_SCHEMA })

// The artifact's verdict is the run's verdict from here on: a comment saying
// PROVEN beside an artifact recording INCONCLUSIVE is two answers.
const settled = settleVerdict(verdict, recorded)
if (recorded?.written === true) {
  log(`prove-evidence.json written${recorded.reason ? ` — ${recorded.reason}` : ''}`)
} else {
  log(`prove-evidence.json NOT written — ${recorded?.reason || 'the record step reported nothing'}`)
}
if (settled !== verdict) log(`verdict ${verdict} → ${settled}`)
verdict = settled
const reproduced = reproducerResult?.reproduced === true // before-state, first spawn only — see proveReport's call

// Post proof comment to issue
const proofComment = [
  '## Proof',
  '',
  `- **Fix:** commit ${COMMIT_SHA.slice(0, 8)}`,
  `- **Reproduced:** ${reproduced ? 'yes' : 'no'}`,
  ...allCriteriaResults.map(cr => `- **${cr.scId}:** ${cr.verdict}${cr.evidence ? ' — ' + cr.evidence.slice(0, 100) : ''}`),
  quinnResults ? `- **Quinn:** ${quinnResults.verdict}` : '',
  `- **Verdict:** ${verdict}`,
  screenshotMarkdown,
].filter(Boolean).join('\n')

// The comment is markdown with newlines and code spans, so it goes through a
// file rather than an argument — a heredoc keeps it byte-identical, and the
// JSON.stringify form it replaced put the whole proof on one escaped line.
//
// A quoted heredoc expands nothing, so the only way out of it is a line that
// IS the delimiter. The proof body carries AC evidence and issue text, none
// of which this workflow wrote, so that line is dropped rather than assumed
// absent: with it, everything after would stop being data and start being
// commands.
// ──── HEREDOC-SAFE-START ────
// Extracted and executed by test/workflow-security-integration.test.ts. The
// sandbox gives prove.js no module loading (#69), so this cannot live in lib/
// and be imported; the markers are how it gets behavioural coverage instead
// of grep coverage. Deleting the filter leaves the markers intact and turns
// that test red — which is the whole point, since a source-text assertion
// that the sanitiser is "mentioned" survived exactly that deletion.
const HEREDOC_DELIMITER = 'RUNGATE_PROOF_EOF'

function heredocSafe(text, delimiter) {
  return String(text)
    .split('\n')
    .filter(line => line.trim() !== delimiter)
    .join('\n')
}
// ──── HEREDOC-SAFE-END ────

const safeProofComment = heredocSafe(proofComment, HEREDOC_DELIMITER)

await agent(`
Post the proof comment on issue #${ISSUE}. Run exactly these two commands:

mkdir -p ${WORK_DIR} && cat > ${WORK_DIR}/proof-comment.md <<'RUNGATE_PROOF_EOF'
${safeProofComment}
RUNGATE_PROOF_EOF

bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts comment --repo ${ISSUE_REPO} --issue ${ISSUE} --body-file ${WORK_DIR}/proof-comment.md

Report the JSON it prints. If it exits non-zero, report the failure — do NOT fall back to gh.
`, { label: 'post-comment', phase: 'Output' })

log('Proof comment posted')

// Add proven label + close issue (chain mode only) if PROVEN
if (verdict === 'PROVEN') {
  const chainMode = await agent(`
test -f ${GOAL_RECORD_PATH} && echo "CHAIN" || echo "STANDALONE"
  `, { label: 'chain-check', phase: 'Output' })

  await agent(`
Add the "proven" label to issue #${ISSUE}:

bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts issue-label --repo ${ISSUE_REPO} --issue ${ISSUE} --labels proven

That appends. It does not replace whatever labels triage already put on the issue.
${String(chainMode).includes('CHAIN') ? `
Then close it (chain mode — goal-record.json exists) and say why:

bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts issue-update --repo ${ISSUE_REPO} --issue ${ISSUE} --state closed
bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts comment --repo ${ISSUE_REPO} --issue ${ISSUE} --body "Issue closed by /prove — verdict: PROVEN"
` : '# Standalone mode — do NOT close the issue'}
Report each command's exit status. If any exits non-zero, report the failure — do NOT fall back to gh.
  `, { label: 'label-close', phase: 'Output' })

  log(String(chainMode).includes('CHAIN') ? 'Issue labeled + closed (chain mode)' : 'Issue labeled proven (standalone)')

  // Auto-update governing spec decision table: ACCEPTED → SHIPPED
  const specUpdateResult = await agent(`
Read ${GOAL_RECORD_PATH} (if it exists) and the issue body to extract D-NNN decision IDs and governingSpec.path.

First, save the issue to a file:

mkdir -p ${WORK_DIR} && bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts issue-get --repo ${ISSUE_REPO} --issue ${ISSUE} > ${WORK_DIR}/issue.json

Then run this command. It reads the body out of that file itself — do not paste
the body into the command, and do not edit the command:

bun -e "
import { updateSpecStatus, extractDecisionIds } from '${HARNESS_ROOT}/lib/spec-updater.ts';
import { readFileSync, existsSync } from 'fs';

const goalPath = '${GOAL_RECORD_PATH}';
let goalRecord = {};
if (existsSync(goalPath)) {
  try { goalRecord = JSON.parse(readFileSync(goalPath, 'utf-8')); } catch {}
}

const issueBody = JSON.parse(readFileSync('${WORK_DIR}/issue.json', 'utf-8')).body || '';
const decisionIds = extractDecisionIds(issueBody + ' ' + JSON.stringify(goalRecord));

const result = await updateSpecStatus({
  goalRecord,
  issueNumber: ${ISSUE},
  decisionIds,
});
console.log(JSON.stringify(result));
"

Report the JSON result. If spec was updated, commit the changed spec file.
  `, { label: 'spec-update', phase: 'Output' })

  log(`Spec update: ${JSON.stringify(specUpdateResult)}`)
} else if (verdict === 'UNPROVEN') {
  await agent(`
Post a re-investigation comment:

bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts comment --repo ${ISSUE_REPO} --issue ${ISSUE} \\
  --body "Prove verdict: UNPROVEN — issue remains open for re-investigation"

If it exits non-zero, report the failure — do NOT fall back to gh.
  `, { label: 'unproven-comment', phase: 'Output' })
  log('UNPROVEN — issue remains open')
} else {
  // #4344: say which criterion was unmeasured, never only "could not reproduce".
  const inconclusiveBody = 'Prove verdict: INCONCLUSIVE — could not reproduce. Manual investigation needed.' +
    (missing.length ? ` No PASS row for: ${missing.join(', ')}.` : '') +
    (unreadable.length ? ` No readable id for: ${unreadable.join(' | ').replace(/\s+/g, ' ').slice(0, 300)}.` : '')
  await agent(`
Post an inconclusive comment:

bun --cwd ${shellQuote(HARNESS_ROOT)} scripts/github-op.ts comment --repo ${ISSUE_REPO} --issue ${ISSUE} \\
  --body ${shellQuote(inconclusiveBody)}

If it exits non-zero, report the failure — do NOT fall back to gh.
  `, { label: 'inconclusive-comment', phase: 'Output' })
  log('INCONCLUSIVE — manual investigation needed')
}

// Telemetry — agent handles timestamps since workflow sandbox bans Date.now()
await agent(`
Append a telemetry entry to ${HOME}/.claude/MEMORY/LEARNING/SIGNALS/harness-telemetry.jsonl.
Use Bash to echo a single JSON line with: ts (current ISO timestamp), skill: "prove", issue: ${ISSUE}, check: "verdict", result: "${verdict}".
Create the directory if it doesn't exist: mkdir -p ${HOME}/.claude/MEMORY/LEARNING/SIGNALS
`, { label: 'telemetry', phase: 'Output' })

log(`Telemetry logged — prove #${ISSUE}: ${verdict}`)

// Cleanup: stop prove container (config-driven)
if (containerConfig && proveStartIssued) {
  const proveDownCmd = containerConfig.proveDownCommand || 'echo "no prove-down command configured"'
  await agent(`
Run: ( cd ${shellQuote(PROJECT_ROOT)} && ${proveDownCmd} ) 2>&1 || true
Report output.
  `, { label: 'prove-container-down', phase: 'Output' })
}

return {
  status: verdict,
  issue: ISSUE,
  slug: SLUG,
  verdict,
  commitSHA: COMMIT_SHA,
  criteriaResults: allCriteriaResults,
  reproduced,
  quinnVerdict: quinnResults?.verdict || null,
  selfHealIterations: selfHealIteration,
  circuitBroken: selfHealIteration >= MAX_SELF_HEAL_ATTEMPTS && verdict === 'UNPROVEN',
  workDir: WORK_DIR,
}
