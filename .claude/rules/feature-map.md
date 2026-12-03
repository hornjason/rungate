---
description: The feature map — what a consumer's adapter writes, and what rungate derives from it
paths:
  - "feature-manifest.json"
generated-sha: 926bdd8374f3de61
---

## The adapter writes the manifest; rungate never guesses

`feature-manifest.json` is in the schema `rungate.feature-manifest/v1`. Rungate
never guesses a feature's files, pages, routes, sources or consumers by name
(ADR-028, decision 1): they come from this project's own adapter, which reads
what the code declares.

**The adapter contract**

1. The manifest's `generatedBy` field is the shell command that produces it,
   run from the repository root.
2. That command prints the manifest to standard output and writes nothing: a
   command that rewrites or deletes the file is reported stale.
3. Its output equals `feature-manifest.json` byte for byte. The conformity
   suite runs it, so a manifest nobody regenerated is refused.
4. Each feature names its `entryFiles`; its other files are derived from their
   imports. Every file, page and route a feature names must exist in the tree.
5. A page, route or source file declared by no feature must be listed under
   `shared`. The conformity suite reports each one it finds declared by no
   feature or marked shared. Today that is a report, and it becomes a refusal
   once a project's report is empty (ADR-028, decision 4).

A project with no `feature-manifest.json` has not adopted the map, and nothing
is asked of it.

## Render it

`bunx rungate feature-map > feature-map.html` renders one self-contained page,
an overview of sources, features and consumers with a drill-down card each. It
exits 1 and prints no page when the manifest is refused or a card's count
disagrees with the rows it lists. `--manifest <path>` and `--project-root <dir>`
override the defaults.
