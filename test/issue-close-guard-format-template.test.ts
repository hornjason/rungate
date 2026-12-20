/**
 * #4983: a docker or podman `--format <t>` operand is a Go template the program prints, never a command.
 *
 * `docker` and `podman` are runners (`docker exec c sh -c '…'` runs its argument), so every multi-word argument was read
 * as a command line, and `{{.Names}} {{.Status}}` read as two expansion heads. A container listing closed nothing and
 * was refused. Each line is read the way the hook reads it.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { COMMENT_INVOCATION } from "../hooks/lib/comment-template";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, COMMENT_INVOCATION.test(line));
const none = { kind: "none" as const };

describe("#4983: a container listing's template is printed, not run", () => {
  test.each([
    `podman ps --format '{{.Names}} {{.Status}}'`,
    `podman ps --format='{{.Names}} {{.Status}}'`,
    `docker ps --format '{{.ID}} {{.Image}}'`,
    `docker inspect --format '{{.State.Status}} {{.Name}}' x`,
    `ssh h 'podman ps --format "{{.Names}} {{.Status}}"'`,
    `podman ps --format '{{.Names}} {{.Status}}' | head -5`,
    `podman ps --format '{{.Names}} {{.Status}}' 2>&1 | head -10; uptime`,
  ])("%s reads none", line => {
    expect(read(line)).toEqual(none);
  });

  test.each([
    `podman machine list 2>&1 | head; podman ps --format '{{.Names}} {{.Status}} {{.Image}}' 2>&1 | head -10; uptime`,
    `gh pr view 5 --json files --jq '.files[].path'; podman ps --format '{{.Names}} {{.Image}} {{.Status}}' 2>&1 | head -5; echo "---"; date -u +%H:%MZ`,
    `ssh -o BatchMode=yes host 'cd /x; podman machine list 2>&1; podman ps --format "{{.Names}} {{.Status}}" 2>&1 | head; vm_stat | head -6'`,
    `ssh -o BatchMode=yes host 'cd ~/Library/LaunchAgents; for f in a b; do echo "$f"; done; podman ps --format "{{.Names}} {{.Status}}" 2>&1 | head; date'`,
  ])("the live line %#: reads none", line => {
    expect(read(line)).toEqual(none);
  });
});

describe("#4983: a template never hides a command the line runs", () => {
  const G = "$G";
  const V = "$V";
  test.each([
    `docker run x sh -c '${G} issue ${V} 23 --repo p/y'`,
    `docker run x --format '${G} issue ${V} 23 --repo p/y'`,
    `docker exec c --format '${G} issue ${V} 23 --repo p/y'`,
    `docker ps --format '{{.Names}} {{.Status}}' | sh`,
    `docker ps --format '${G} issue ${V} 23 --repo p/y' | bash`,
    `docker ps --format '${G} issue ${V} 23 --repo p/y' > /tmp/r.sh; sh /tmp/r.sh`,
    `docker ps --format '{{.Names}} {{.Status}}' | xargs -n1 echo`,
    `docker run --rm x sh -c 'docker ps --format "{{.A}} {{.B}}"; ${G} issue ${V} 23 --repo p/y'`,
    `docker ps --format 'gh issue close 5 -R o/r'`,
    `kubectl get pods -o go-template='${G} issue ${V} 23 --repo p/y' | sh`,
    `docker compose run x --format '{{.A}} {{.B}}'`,
    `docker ps --format '{{.Names}} {{.Status}}' > out.txt`,
    `docker ps --format '{{.Names}} {{.Status}}' $(cat x)`,
    `docker ps --format '{{.Names}} {{.Status}}'; ${G} issue ${V} 23 --repo p/y`,
    `docker() { sh -c "$3"; }; docker ps --format '${G} issue ${V} 23 --repo p/y'`,
    `function podman { sh -c "$3"; }; podman ps --format '{{.A}} {{.B}}'`,
    `alias docker='sh -c'; docker ps --format '{{.A}} {{.B}}'`,
    `podman machine ssh vm --format '${G} issue ${V} 23 --repo p/y'`,
    `podman unshare --format '${G} issue ${V} 23 --repo p/y'`,
    `docker ps --format "{{.A}} $x"`,
  ])("%s never reads none", line => {
    expect(read(line).kind).not.toBe("none");
  });

  test("kubectl's go-template and a short -f keep today's reading", () => {
    expect(read(`kubectl get pods -o go-template='{{.a}} {{.b}}'`).kind).toBe("ambiguous");
    expect(read(`docker ps -f '{{.a}} {{.b}}'`).kind).toBe("ambiguous");
  });
});

describe("#4988: a listing piped into a filter, or behind sudo, env, a path or a $VAR, is still printed", () => {
  test.each([
    `podman ps --format '{{.Names}} {{.Status}}' | grep -v pause`,
    `podman ps --format '{{.Names}} {{.Status}}' | egrep 'a-b'`,
    `podman ps --format '{{.Names}} {{.Status}}' | fgrep run`,
    `podman ps --format '{{.Names}} {{.Status}}' | cut -d' ' -f1`,
    `podman ps --format '{{.Names}} {{.Status}}' | tr -s ' ' ','`,
    `podman ps --format '{{.Names}} {{.Status}}' | column -t`,
    `podman ps --format '{{.Names}} {{.Status}}' | grep up | cut -f1 | sort | head -3`,
    `sudo podman ps --format '{{.Names}} {{.Status}}'`,
    `sudo -n docker ps --format '{{.Names}} {{.Status}}'`,
    `env podman ps --format '{{.Names}} {{.Status}}'`,
    `env -i DOCKER_HOST=unix:///x docker ps --format '{{.Names}} {{.Status}}'`,
    `/usr/bin/podman ps --format '{{.Names}} {{.Status}}'`,
    `sudo /usr/local/bin/docker ps --format '{{.Names}} {{.Status}}'`,
    `podman ps --filter name=$N --format '{{.Names}} {{.Status}}'`,
    `docker ps --filter "name=\${N}" --format '{{.Names}} {{.Status}}' | grep up`,
    `sudo podman ps --filter name=$N --format '{{.Names}} {{.Status}}' | cut -f1`,
    `podman ps --format '{{.Names}} {{.Status}}' | grep "$N"`,
    `grep 'gh issue close 5 -R a/b' f | cut -f1`,
    `docker inspect --format '{{.State.Status}} {{.Name}}' $C`,
  ])("%s reads none", line => {
    expect(read(line)).toEqual(none);
  });

  const G = "$G";
  const V = "$V";
  test.each([
    `podman ps --format '{{.Names}} {{.Status}}' | grep up | sh`,
    `podman ps --format '{{.Names}} {{.Status}}' | cut -f1 | bash`,
    `podman ps --format '{{.Names}} {{.Status}}' | tr a b | xargs -n1 echo`,
    `podman ps --format '{{.Names}} {{.Status}}' | column -t | sh`,
    `podman ps --format '${G} issue ${V} 23 --repo p/y' | grep up | sh`,
    `podman ps --format '{{.Names}} {{.Status}}' | grep up > out.sh; sh out.sh`,
    `podman ps --format '{{.Names}} {{.Status}}' | grep $(cat x)`,
    `podman ps --format '{{.Names}} {{.Status}}' | grep -f x | sh`,
    `sudo podman run x --format '{{.A}} {{.B}}'`,
    `sudo podman exec c --format '{{.A}} {{.B}}'`,
    `env podman create x --format '{{.A}} {{.B}}'`,
    `sudo -u root podman ps --format '${G} issue ${V} 23 --repo p/y'`,
    `/tmp/podman ps --format '{{.A}} {{.B}}'`,
    `./docker ps --format '{{.A}} {{.B}}'`,
    `podman $V ps --format '{{.A}} {{.B}}'`,
    `docker -c ps $V c --format '{{.A}} {{.B}}'`,
    `sudo -u root podman ps --format '{{.A}} {{.B}}'`,
    `env -S x podman ps --format '{{.A}} {{.B}}'`,
    `grep 'gh issue close 5 -R a/b' f | tr a b | sh`,
    `podman ps --format '{{.A}} {{.B}}' | grep "$(cat x)"`,
    `podman $V --format '{{.A}} {{.B}}'`,
    `docker container $V c --format '{{.A}} {{.B}}'`,
    `podman ps --filter name=$(cat x) --format '{{.A}} {{.B}}'`,
    `podman ps --filter name=\${N:-x} --format '{{.A}} {{.B}}'`,
    `podman ps --filter name=$N --format '{{.A}} {{.B}}' | sh`,
    `podman ps --filter name=$N --format "{{.A}} $x"`,
  ])("%s never reads none", line => {
    expect(read(line).kind).not.toBe("none");
  });

});
