#!/usr/bin/env bun
/**
 * Decide whether a release run is the CRC-M15 drill (#3646), and under which
 * dist-tag it may publish. Reads one marker file and one version; writes two
 * `name=value` lines (the `$GITHUB_OUTPUT` format) to stdout. It reads no
 * registry and writes nothing.
 *
 * ```
 * bun scripts/release-drill.ts --marker <file> --version <x.y.z>
 * ```
 *
 * The drill exists to run `release.yml`'s `rollback` job against the live
 * registry once, with a package whose served bytes differ from what was
 * packed. Publishing such a package under `latest` would hand it to every
 * `npm install rungate`, so a drill publishes under `drill` and under no
 * other tag. The marker is `{"version": "x.y.z[-pre]", "tag": "drill"}` (a prerelease, because a final is refused without a soaked candidate, #3593):
 *
 *   - no marker file                 -> `dist_tag=latest`, `drill=false` (a real release)
 *   - marker for ANOTHER version     -> the same: a marker left on main binds one
 *                                       version, and a version publishes once, so
 *                                       the next real release is never a drill
 *   - marker for THIS version        -> `dist_tag=drill`, `drill=true`
 *   - marker unreadable, not JSON, with no version, or a tag that is not
 *     `drill` (`latest` above all)   -> refused, exit {@link DRILL_REFUSED_EXIT}:
 *                                       a marker nobody can read is not "no marker"
 */
import { existsSync, readFileSync } from "fs";

/** The one exit code every refusal below goes through. */
export const DRILL_REFUSED_EXIT = 1;

/** The only dist-tag a drill may publish under. */
export const DRILL_TAG = "drill";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function refuse(why: string): never {
  console.error(`release drill REFUSED: ${why}`);
  process.exit(DRILL_REFUSED_EXIT);
}

const markerPath = arg("marker");
const version = arg("version");
if (!markerPath || !version) refuse("usage: --marker <file> --version <x.y.z>");

if (!existsSync(markerPath)) {
  console.log("dist_tag=latest\ndrill=false");
} else {
  let marker: unknown;
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch (e) {
    refuse(`${markerPath} is not readable JSON (${(e as Error).message}), so this run is not read as a real release`);
  }
  const m = marker as { version?: unknown; tag?: unknown } | null;
  if (!m || typeof m.version !== "string" || !/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/.test(m.version)) {
    refuse(`${markerPath} names no x.y.z or x.y.z-pre version`);
  }
  if (m.tag !== DRILL_TAG) {
    refuse(`${markerPath} names the tag ${JSON.stringify(m.tag)}; a drill publishes under "${DRILL_TAG}" and never under another tag, \`latest\` above all`);
  }
  if (m.version === version) console.log(`dist_tag=${DRILL_TAG}\ndrill=true`);
  else console.log("dist_tag=latest\ndrill=false");
}
