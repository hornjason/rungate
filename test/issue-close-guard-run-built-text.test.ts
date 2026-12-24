/**
 * #5224: a line whose built text names no gh and no close verb reads none, even when a shell, `nohup`, `bash -c` or `ssh` runs it.
 *
 * IssueCloseGuard refused seven correct lines on 2026-12-24 in fleetglass's builder and Bridge lanes ("text built by printf or
 * echo is run by this line … so what it closes cannot be read"). The built text and every here-document body of those lines
 * name no `gh` and no close word, so they cannot close anything. A line that builds a close and runs it stays refused (#4716).
 *
 * Serves no criterion: a guard's false refusal of agents' own commands (P-134 outcome: critical-path refusals drop to 0).
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, true).kind;

const TIMEOUT = `perl -e 'alarm shift; exec @ARGV'`;

const FIXTURES: Array<[string, string]> = [
  [
    "1: ssh into a login shell reading a script, then an echo of the exit status (the literal refused line, byte for byte)",
    readFileSync(new URL("./fixtures/issue-close-guard-5224/line-1.sh", import.meta.url), "utf8").replace(/\n$/, ""),
  ],
  [
    "1b: the same, with variables for the paths",
    `d=$CLAUDE_JOB_DIR/tmp; ssh nuc01 "sudo -n -iu agent bash -lc 'bash -s'" < $d/install.sh > $d/install.out 2>&1; echo "ssh rc=$?" >> $d/install.out; tail -60 $d/install.out`,
  ],
  [
    "2: a perl -pi edit, then printf of test files into a bun test run",
    `perl -pi -e 's/foo/bar/' lib/x.ts && bash -c "printf '%s\\n' test/a.test.ts test/b.test.ts | xargs bun test"`,
  ],
  [
    "3: nohup bash -c of a battery under a perl timeout wrapper",
    `nohup bash -c 'cd /wt && perl -e '"'"'alarm shift; exec @ARGV'"'"' 1800 bash plugins/fleetglass/src/coordinator/mutation-battery.sh --changed; echo "rc=$?"' > battery.out 2>&1`,
  ],
  // Fixtures 4, 5 and 8 (the literal lines) are not handled here: a file the line writes and then runs by name stays refused.
  [
    "5: a file list from grep, then bun test under a timeout wrapper",
    `files="$(grep -rlE 'mutation-battery' test | tr '\\n' ' ')"; bash -c "echo going; ${TIMEOUT} 600 bun test $files"`,
  ],
  [
    "6: an ssh whose remote shell reads a here-document that sets lane workers and prints its status",
    [`ssh nuc01 bash -s <<'EOF'`, `bun lane.ts set nuc01-rungate --workers 1; echo "exit=$?"`, `EOF`].join("\n"),
  ],
  [
    "7: a for loop running that ssh in a command substitution, with a case on its output",
    [
      `for lane in nuc01-rungate nuc01-fleetglass; do`,
      `  out="$(ssh nuc01 bash -s <<'EOF'`,
      `bun lane.ts set $lane --workers 1`,
      `echo "rc=$?"`,
      `EOF`,
      `)"`,
      `  case "$out" in`,
      `    rc=0) true;;`,
      `    *) false;;`,
      `  esac`,
      `done`,
    ].join("\n"),
  ],
];

describe("#5224: built text that names no gh and no close, run by a shell, nohup, bash -c or ssh, reads none", () => {
  test.each(FIXTURES)("%s", (_name, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5224: a line that builds a close and runs it stays refused (#4716)", () => {
  test.each([
    [`printf 'gh issue close 5' | bash`],
    [`bash -c "$(echo gh issue close 5)"`],
    [`ssh nuc01 bash -s <<'EOF'\nprintf 'gh issue close 5' | bash\nEOF`],
    [`nohup bash -c 'printf "gh issue close 5" | sh' > out 2>&1`],
    [`cat > relay.sh <<EOF\necho gh issue close 5 | bash\nEOF\nbash relay.sh`],
    [`x=$(cat plan.txt); echo $x | bash`],
    [`ssh nuc01 bash -s <<'EOF'\nbun lane.ts set $lane --workers 1; printf 'gh issue clo%sse 5' $x | sh\nEOF`],
    [`echo -n g; head -c 10 <<< 'h issue cl'; head -c 5 <<< 'ose 5' | bash`],
    [`cmd="$(printf 'gh issue %s 5' clo; printf se)"; eval "$cmd"`],
  ])("%s", line => {
    expect(read(line)).not.toBe("none");
  });
});

// The round-1 review's bypasses: variables spelled out of pieces, then run by a wrapper the deny-list did not name.
const PIECES = `a=g; a+=h; d=clo; d+=se;`;
describe("#5224: a close spelled in variables and run by any program stays refused", () => {
  test.each([
    [`${PIECES} echo ok; cat <<< "$a issue $d 5" | bash`],
    [`${PIECES} cat <<< "$a issue $d 5" > $f; echo ok | bash; sh < $f`],
    [`${PIECES} echo ok | /bin/bash -lc "$a issue $d 5"`],
    [`${PIECES} echo ok; /usr/bin/sudo $a issue $d 5`],
    [`x=$(cat plan.txt); echo ok; cat <<< $x | bash`],
    [`a=gh; d=close; echo ok; env $a issue $d 5`],
    // Round-2 review: a variable that can hold a script is never masked as data when a shell reads it.
    [`echo x | bash; cat $f | bash`],
    [`echo x | bash; bash < $f`],
    [`echo x | bash; d=$x; cat $d | bash`],
    [`bash -c "echo going; perl -e 'alarm shift; exec @ARGV' 600 bun test a.test.ts"; cat $f | bash`],
    [`printf '%s\\n' "msg" | ~/relay.sh coord:x; cat $out | bash`],
    [`nohup bash -c 'echo go; bash plugins/x.sh' > o 2>&1; sh < $f`],
    [`echo x | bash; grep zz $f | bash`],
  ])("%s", line => {
    expect(read(line)).not.toBe("none");
  });
});

// Round-3 review: a program masked as benign that can still rewrite or run text, and a file the line writes and then runs by name.
describe("#5224: perl -pi as a filter, or a written file run by name, stays refused", () => {
  test.each([
    [`printf 'gx issue cloXe 5' | perl -pi -e 's/x/h/' | perl -pi -e 's/X/s/' | bash`],
    [`printf 'gx issue cloXe 5' | perl -pi.bak -e 's/x/h/' | perl -pi -e 's/X/s/' | ssh nuc01 bash -s`],
    [`printf 'gx issue cloXe 5' > f.sh; perl -pi -e 's/x/h/' f.sh; perl -pi -e 's/X/s/' f.sh; bash f.sh`],
    [`cat > f.sh <<EOF\ngx issue cloXe 5\nEOF\nperl -pi -e 's/x/h/' f.sh; perl -pi -e 's/X/s/' f.sh; echo ok | bash; bash f.sh`],
    [`printf 'gx issue cloXe 5\\n' > f; perl -pi -e 's/x/h/' f; perl -pi -e 's/X/s/' f; tail -1 f | bash`],
    [`echo ok | bash; perl -pi -e 's/x/x/' -e ';system q(g).q(h issue clo).q(se 5)' f.txt`],
    [`printf 'console.log("g"+"h issue clo"+"se 5")' > x.ts; bun x.ts | bash`],
    [`printf 'console.log("g"+"h issue clo"+"se 5")' > p.ts; bun test --preload ./p.ts | bash`],
    [`printf 'console.log(1)' > a.test.ts; bun test a.test.ts | bash`],
  ])("%s", line => {
    expect(read(line)).not.toBe("none");
  });
});
