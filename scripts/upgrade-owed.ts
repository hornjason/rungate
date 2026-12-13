#!/usr/bin/env bun
/**
 * `rungate upgrade-owed` — what a rungate upgrade asks of the repository's
 * settings that the tree before it did not (#4443, SC-2842).
 *
 *   rungate upgrade-owed snapshot <root> --out <file>
 *   rungate upgrade-owed report <root> --before <file> --repo <owner/name> --branch <name> --out <file>
 *
 * `rungate-upgrade.yml` takes a snapshot of the pull request's tree, re-scaffolds
 * it, and reports against the snapshot. The two TREES are compared, never
 * branch protection: the workflow's token cannot read protection.
 *
 * `snapshot` writes the checks the tree's workflows owe and the variables they
 * read. `report` writes the comment body to `--out` only when something is owed;
 * with nothing owed it writes no file, so an upgrade that adds neither posts no
 * comment. A reading not taken (an unreadable workflow) goes to stderr as a
 * warning naming UNMEASURED, and the exit stays 0: the upgrade is not refused for
 * a setting this command could not read. A bad argument or an unreadable
 * snapshot exits `EXIT_REFUSED`.
 */
import { readFileSync, writeFileSync } from "fs";

import { settingsAsked, upgradeOwedComment, upgradeOwedLines, type SettingsAsked } from "../lib/scaffold/human-steps";

/** The one exit for an argument or a snapshot that could not be used. */
export const EXIT_REFUSED = 2;

const refuse = (why: string): never => {
  console.error(`upgrade-owed: ${why}`);
  process.exit(EXIT_REFUSED);
};

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const [mode, root] = args;

if ((mode !== "snapshot" && mode !== "report") || root === undefined || root.startsWith("--")) {
  refuse("usage: upgrade-owed snapshot <root> --out <file> | report <root> --before <file> --repo <owner/name> --branch <name> --out <file>");
}
const out = flag("out");
if (out === undefined) refuse("--out <file> is required");

const asked = settingsAsked(root!);
for (const u of asked.unreadable) console.error(`::warning::UNMEASURED — ${u}`);

if (mode === "snapshot") {
  writeFileSync(out!, JSON.stringify(asked));
} else {
  const beforeFile = flag("before");
  const repo = flag("repo");
  const branch = flag("branch");
  if (beforeFile === undefined || repo === undefined || branch === undefined) refuse("report needs --before, --repo and --branch");
  let before: SettingsAsked;
  try {
    before = JSON.parse(readFileSync(beforeFile!, "utf-8")) as SettingsAsked;
    if (!Array.isArray(before.checks) || !Array.isArray(before.variables)) throw new Error("not a snapshot");
  } catch (e) {
    refuse(`the snapshot ${beforeFile} could not be read (${(e as Error).message})`);
  }
  const owed = upgradeOwedComment(upgradeOwedLines(before!, asked, repo!, branch!));
  if (owed === null) {
    console.log("The upgrade adds no required check and no variable; nothing owed.");
  } else {
    // A workflow the tree before could not read makes every check it holds look new: say so in the comment, not only on stderr.
    const unread = Array.isArray(before!.unreadable) ? before!.unreadable : [];
    const body =
      unread.length === 0
        ? owed
        : `${owed}\nUNMEASURED: the tree before this upgrade could not be fully read (${unread.join("; ")}), so a line above may already be set.\n`;
    writeFileSync(out!, body);
    console.log(body);
  }
}
