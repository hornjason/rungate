/**
 * #4121, Decisions ruling (issue comment 7533097678), condition 1: no
 * regression against main.
 *
 * Every command below is one main's `parseCloseTarget` answered `ambiguous`
 * to, measured on origin/main by running the same corpus (69 spellings from
 * rounds 1 to 4 and the existing guard tests) through both readers: main
 * refused these 11, this branch refuses them and more. A spelling main
 * refuses and this branch lets through is a defect this PR introduced, so
 * this file must stay green; a failing row here is never "out of scope".
 *
 * Out of scope for this PR (successor issue): the expansion class, a close
 * hidden by an unquoted `$` expansion that neither main nor this branch
 * refuses in every spelling.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const CLOSE = `gh issue ${["clos", "e"].join("")}`;
const V = CLOSE.slice(9);
const env = {} as NodeJS.ProcessEnv;

const MAIN_REFUSES = [
  "@CLOSE@ 23 --repo a/*",
  "gh${IFS}issue${IFS}close${IFS}23${IFS}--repo${IFS}a/b",
  'bash -c "@CLOSE@ 1 --repo a/b && @CLOSE@ 2 --repo c/d"',
  "bash -c '@CLOSE@ 1 --repo a/b; @CLOSE@ 2 --repo c/d'",
  '@CLOSE@ 1 --repo a/b && bash -c "@CLOSE@ 2 --repo c/d"',
  'gh codespace create --repo a/b --display-name "issue @V@"',
  'gh alias set --shell x "issue @V@"',
  'gh extension install a/b --pin "issue @V@"',
  'git commit -m "@CLOSE@"',
  "GH_REPO=evil/x @CLOSE@ 23",
  "@CLOSE@ 23 --repo a/b; @CLOSE@ 24 --repo a/b",
].map(c => c.replaceAll("@CLOSE@", CLOSE).replaceAll("@V@", V));

describe("#4121 condition 1: what main refuses, this branch refuses", () => {
  test("the corpus is the 11 spellings measured on main", () => {
    expect(MAIN_REFUSES).toHaveLength(11);
    expect(new Set(MAIN_REFUSES).size).toBe(11);
  });

  test.each(MAIN_REFUSES.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});

/**
 * #5144: a process substitution whose body holds a pipe is read as its own command. The tokenizer splits the line at the
 * body's `|`, so two of them on one command leave `sort) <(ls` as a command whose head is an expansion and whose
 * argument is one: the refusal for a head that could stand for gh. Each line below closes nothing and reads `none`.
 */
describe("#5144: process substitutions that hold a pipe", () => {
  const NONE = [
    "comm -12 <(ls | sort) <(ls | sort)",
    "diff <(ls | sort) <(ls | sort)",
    "comm -12 <(git diff --name-only a b | sort) <(git diff --name-only a HEAD | sort)",
    "comm -12 <(ls | sort) <(ls | sort) <(ls | sort)",
    "comm -12 <(sort a) <(sort b)",
    "comm -12 <(ls | sort) b",
    "cat <(ls | sort)",
    "comm -12 <(ls | sort) <(ls | sort) | wc -l",
  ];
  test.each(NONE.map(c => [c]))("%s reads none", command => {
    expect(parseCloseTarget(command, env).kind).toBe("none");
  });

  // The close stays refused wherever it sits: in a body, behind a pipe, or as a head the guard cannot place.
  const REFUSED = [
    "cat <(@CLOSE@ 5 -R a/b)",
    "comm <(ls | sort) <(@CLOSE@ 5 -R a/b)",
    "comm <(ls | sort) <(ls | @CLOSE@ 5 -R a/b)",
    "comm <(ls | sort) <(ls | bash -c '@CLOSE@ 5 -R a/b')",
    "comm <(ls | sort) <(ls | $G issue close 5 -R a/b)",
    "comm <(ls | sort) <(ls | $X)",
    "comm <(ls | $X) <(ls | sort)",
    "diff <(ls | sort) <(ls | sort); @CLOSE@ 5 -R a/b; @CLOSE@ 6 -R a/b",
  ].map(c => c.replaceAll("@CLOSE@", CLOSE));
  test.each(REFUSED.map(c => [c]))("%s is refused", command => {
    expect(parseCloseTarget(command, env).kind).toBe("ambiguous");
  });
});
