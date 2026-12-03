---
description: The feature map — what a consumer's adapter writes, and what rungate derives from it
paths:
  - "feature-manifest.json"
generated-sha: 7fbd9f427ed52d5a
---

## The adapter writes the manifest; rungate never guesses

`feature-manifest.json` is in the schema `rungate.feature-manifest/v1`. Rungate
never guesses a feature's files, pages, routes, sources or consumers by name
(ADR-028, decision 1): they come from this project's own adapter, which reads
what the code declares.

**The adapter contract**

1. The manifest's `generatedBy` field is the shell command that produces it,
   run from the repository root.
2. That command exits 0 and prints the manifest to standard output
   within 30 seconds, and writes nothing: a command that deletes the file or
   changes its content is reported stale; a rewrite that changes only spelling
   is put back and is not.
3. The JSON it prints equals the content of `feature-manifest.json`;
   spelling and key order do not matter. The conformity suite runs it, so a
   manifest nobody regenerated is refused as stale. An adapter that cannot run,
   exits non-zero, times out or prints something that is not JSON is not shown
   to be current, and fails the suite as well.
4. Each feature names its `entryFiles`; its other files are derived from their
   imports. Every file, page and route a feature or the `shared` block names
   must exist in the tree.
5. A page, route or source file (code, not a data source) declared by no feature must be listed under
   `shared`. The conformity suite reports each one it finds declared by no
   feature and not marked shared. Today that is a report, and it becomes a refusal
   once a project's report is empty (ADR-028, decision 4).

A project with no `feature-manifest.json` has not adopted the map, and nothing
is asked of it.

## Render it

`bun bin/rungate.ts feature-map > feature-map.html` renders one self-contained page,
an overview of sources, features and consumers with a drill-down card each. It
exits 1 and prints no page when the manifest is refused or a card's count
disagrees with the rows it lists. `--manifest <path>` and `--project-root <dir>`
override the defaults.
