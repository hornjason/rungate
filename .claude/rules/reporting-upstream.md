---
description: How to report a problem you found in rungate itself, from this repository
paths:
  - "package.json"
generated-sha: 03ab2f0e9814d825
---

## You found something in rungate, not in this project

File it on **hornjason/rungate**, not here, and not as a code comment that
nobody upstream reads.

```bash
gh issue create --repo hornjason/rungate \
  --label from-consumer \
  --title "<the symptom, not the fix>" \
  --body-file <a file you wrote FIRST, in a separate command>
```

## Show the body to your user before you send it

**hornjason/rungate is somebody else's repository, and its issues are
public.** Filing there publishes whatever you wrote, permanently — a
deletion later does not un-cache or un-index it. So the body is not yours to
send on your own judgement: write the file, show it to your user, and send
it only once they have said yes.

What goes in it is the **smallest thing that reproduces the problem**, and
nothing else:

- a reproducer you constructed, never a paste of this project's source,
  config, logs, stack traces, test output or data
- paths only where the path IS the symptom — and say so
- no credentials, tokens, keys, internal hostnames, URLs or customer data,
  including inside a quoted error message

If you cannot describe the problem without one of those, that is the thing
to tell your user. It is not a reason to send it anyway.

## The label is `from-consumer`, and it is not `external-audit`

The label is what holds the report as awaiting rungate's triage: only a
labelled report gets two days before rungate's board counts it as naming no
criterion. Without the label it counts at once.

`external-audit` means *rungate audited something else*. A consumer report
is the opposite direction, and conflating them is how a report from a real
user lands in a queue nobody triages as user feedback.

If `from-consumer` does not exist on the repository, `gh` refuses the
command and files nothing. Drop the `--label` line and say so in the body,
rather than substituting the nearest label. A label chosen because it was
available is a routing decision nobody made.

## What the body must carry

rungate's filing gate runs on your `gh issue create` and refuses a body
without two declarations, so write them first:

- **`Claim <N>`** — which claim in this project's `SUCCESS.md` the
  problem stops from holding. The gate reads your claims, not rungate's.
- **`Cannot be a comment: <reason>`** — why this is an issue and not a
  comment. The reason is one of:
  - `out-of-pr-diff`: nothing in an open pull request to comment on. This
    is the usual one from here.
  - `evidence-expires`: the evidence will be gone soon, such as logs or a
    measurement taken over a population.
  - `green-check-lies`: it makes a passing check report something false.
  - `jason-ask`: the repository owner asked for this issue in a comment of
    their own, which the body quotes and links. Rare; an unverifiable one is refused.

It also refuses a body that names no repository path and no function,
because those are what it checks for duplicates on. Write at least one
path with its directory (`lib/<area>/<file>.ts`), or a camelCase or
snake_case function name in backticks. A command alone, such as
`bunx rungate scaffold .`, names neither.

Then the three sections every issue there needs. No criterion id — you
cannot know one from here and you are not expected to:

```markdown
Claim <N>: <the claim in this project's SUCCESS.md it stops from holding>
Cannot be a comment: out-of-pr-diff

## What must become true
<the symptom, naming the rungate path or function, with the numbers you measured>

## Files this will change
<if you know; unknown is an honest answer>

## How we will know
<what you would run to see it fixed>
```

**Say which version of rungate you are on, and how you know.** A report
against a version nobody can identify cannot be reproduced, and will be
closed as such.

Where that number lives depends on how rungate reached this project, and
there is no one key to read:

- a declared dependency — the `rungate` entry under `dependencies` or
  `devDependencies` in `package.json`
- a workspace or `link:` resolution — the entry is a path, not a version,
  so read `version` out of the resolved package's own `package.json`
- **this project IS rungate** — then nothing below applies. There is no
  upstream to report to: what you found is an ordinary issue on this
  repository, and the version is the top-level `version` field.

If none of those resolves, write **UNMEASURED** and say which you tried.
Guessing a version is worse than not supplying one — it sends the
maintainers to the wrong tree.

## Do not open a pull request first

File the issue, link it, and wait for a reply. A pull request from a
consumer against a harness they do not own is expensive to review and
frequently solves the wrong half of the problem — the maintainers may
already know the cause.

## What belongs here instead

A problem in **this** project's own code, config or specs is an ordinary
issue on this repository. The test is simple: if deleting rungate would
make the problem go away it is upstream, and if it would not it is yours.
