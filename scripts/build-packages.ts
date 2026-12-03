#!/usr/bin/env bun
/**
 * Assemble a split-out package from `config/package-boundaries.json`
 * (#3477, SC-2835, ADR-039).
 *
 *     bun scripts/build-packages.ts --package worktrees --out dist/worktrees
 *     bun scripts/build-packages.ts --package worktrees --out dist/worktrees --name @scope/worktrees
 *
 * Without `--name` the manifest is private, so nothing can be published by
 * accident before Jason has named the scope (ADR-039 decision 7). `--list`
 * prints the packages the table could build.
 */
import { resolve } from "path";
import { buildPackageFromTable } from "../lib/package-build.ts";
import { CORE_PACKAGE, readBoundaryTable } from "../lib/package-boundaries.ts";

const ROOT = resolve(import.meta.dir, "..");

function main(argv: string[]): number {
  const flag = (name: string): string | undefined => {
    const eq = argv.find(a => a.startsWith(`${name}=`));
    if (eq !== undefined) return eq.slice(name.length + 1);
    const i = argv.indexOf(name);
    const value = i >= 0 ? argv[i + 1] : undefined;
    // `--out --name x` must not take `--name` as the directory.
    return value !== undefined && value.startsWith("--") ? undefined : value;
  };
  if (argv.includes("--list")) {
    for (const pkg of Object.keys(readBoundaryTable(ROOT).packages)) if (pkg !== CORE_PACKAGE) console.log(pkg);
    return 0;
  }
  if ((argv.includes("--name") || argv.some(a => a.startsWith("--name="))) && !flag("--name")) {
    console.error("build-packages: --name needs a value");
    return 2;
  }
  const pkg = flag("--package");
  const out = flag("--out");
  if (!pkg || !out) {
    console.error("usage: bun scripts/build-packages.ts --package <name> --out <dir> [--name <npm name>] | --list");
    return 2;
  }
  try {
    const built = buildPackageFromTable(ROOT, pkg, resolve(out), { npmName: flag("--name") });
    console.log(`built ${built.name}@${built.version}: ${built.files.length} files, commands ${built.commands.join(", ")} -> ${built.outDir}`);
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
