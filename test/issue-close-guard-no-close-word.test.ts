/**
 * #5355: a line that spells no close word is never refused for a command substitution it holds.
 *
 * After #5323 six correct commands were still refused "a command substitution makes the target unreadable":
 * none spells `clos`, `fix` or `resolv` once quotes are gone, and none runs `gh issue close`. A real close
 * whose target sits in a `$( )` or behind a `$(( ))` page number is still refused.
 *
 * Bears on SUCCESS.md claim 1 (a gate that refuses correct actions); serves no criterion.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCloseTarget } from "../hooks/lib/utils";

setDefaultTimeout(30_000);

const read = (line: string) => parseCloseTarget(line, {} as NodeJS.ProcessEnv, false).kind;

// The lines refused on 2026-12-29, byte for byte (issue #5355, "Kept data").
const REFUSAL_1 = String.raw`mkdir -p /tmp/fb476-fx && cd /tmp/fb476-fx && python3 - <<'EOF'
import json
def rows(name, n):
    out=[{"type":"last-prompt","leafUuid":"x","sessionId":"s"},{"type":"custom-title","customTitle":name,"sessionId":"s"},{"type":"agent-name","agentName":name,"sessionId":"s"},{"type":"user","message":{"role":"user","content":"brief"}}]
    for i in range(n):
        out.append({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":f"t{i}","name":"Bash","input":{"command":"echo "+"x"*400}}]}})
        out.append({"type":"user","message":{"role":"user","content":[{"tool_use_id":f"t{i}","type":"tool_result","content":"y"*1500}]},"toolUseResult":{"stdout":"y"}})
        if i%50==49: out += [{"type":"system","subtype":"stop_hook_summary"},{"type":"system","subtype":"turn_duration"}]
    out.append({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}})
    return out
for name,f in (("coord-fleetglass-154","worker.jsonl"),("fg-w1-shepherd","shep.jsonl")):
    open(f,"w").write("\n".join(json.dumps(r) for r in rows(name,2500))+"\n")
EOF
ls -la /tmp/fb476-fx/*.jsonl | awk '{print $5, $9}'; H=/tmp/fb476-2656/plugins/fleetglass/hooks/shepherd-stop.ts
for f in worker shep; do for k in 1 2 3; do s=$(perl -MTime::HiRes=time -e 'print time'); printf '{"hook_event_name":"Stop","stop_hook_active":false,"transcript_path":"/tmp/fb476-fx/%s.jsonl"}' $f | bun $H > /tmp/fb476-fx/$f.out; e=$(perl -MTime::HiRes=time -e 'print time'); printf '%s run%s %.0f ms out=%s bytes\n' $f $k $(echo "($e-$s)*1000" | bc) $(wc -c < /tmp/fb476-fx/$f.out); done; done
s=$(perl -MTime::HiRes=time -e 'print time'); echo '{}' | bun -e 'await Bun.stdin.text()'; e=$(perl -MTime::HiRes=time -e 'print time'); printf 'bare bun start: %.0f ms\n' $(echo "($e-$s)*1000" | bc)`;

const REFUSAL_2 = String.raw`cd ~ && ls -d /tmp/ops356-tmp/acc && git -C /tmp/ops356-tmp/acc remote get-url origin && git -C /tmp/ops356-tmp/acc status -sb | head -2; D=~/.rungate/coord/filings/decisions; F=$D/asaCommandCenter-sc-149-architecture-project-state-and-five-docs-name-customers-by-role-and-carry-a-made-up-account-number; cd ~ && timeout 60 bun ~/.claude/plugins/cache/fleetglass/fleetglass/0.0.54/src/steward/helm-file.ts prep hornjason/asaCommandCenter $F.md --title "$(cat $F.title)" --label engine 2>&1 | tail -8`;

const REFUSAL_3 = String.raw`cd ~ && n=$(gh api repos/hornjason/fleetglass/issues/2550 --jq .comments 2>/dev/null); U=$(gh api "repos/hornjason/fleetglass/issues/2550/comments?per_page=100&page=$(( (n-1)/100 + 1 ))" --jq '[.[]|select(.body|startswith("coord-ops-359 hands off"))][-1].html_url' 2>/dev/null); echo "$U"`;

const REFUSAL_4 = String.raw`D=~/.rungate/coord/scorecard/done.json; q() { jq -r --argjson from $(( $(date -j -u -f %Y-%m-%dT%H:%M:%SZ $1 +%s)*1000 )) --argjson to $(( $(date -j -u -f %Y-%m-%dT%H:%M:%SZ $2 +%s)*1000 )) '
[to_entries[]|select(.key|startswith("jobs2:hornjason/fleetglass:"))|.value[]|select(.self==true and .created>=$from and .created<=$to)] as $j
| "jobs \($j|length) q \(([$j[]|(.started-.created)]|add)/60000|floor)m w \(([$j[]|(.completed-.started)]|add)/60000|floor)m runners \([$j[].runner]|unique|join(","))",
($j|group_by(.workflow)|sort_by(-([.[]|(.started-.created)]|add))|.[0:6][]|"  \(.[0].workflow): jobs \(length) q \(([.[]|(.started-.created)]|add)/60000|floor)m w \(([.[]|(.completed-.started)]|add)/60000|floor)m")' $D; }; echo "== 12-27..12-28"; q 2026-12-27T12:40:00Z 2026-12-28T12:40:00Z; echo "== 12-28..12-29"; q 2026-12-28T12:40:00Z 2026-12-29T12:40:00Z`;

const REFUSAL_5 = String.raw`S=~/.claude/plugins/cache/fleetglass/fleetglass/0.0.54/src; F=~/.rungate/coord/filings/decisions/asaCommandCenter-sc-149-architecture-project-state-and-five-docs-name-customers-by-role-and-carry-a-made-up-account-number; (cd ~ && timeout 120 bun $S/steward/helm-file.ts prep hornjason/asaCommandCenter $F.md --title "$(cat $F.title)" --label engine 2>&1 | tail -4); echo "exit=$?"`;

const REFUSAL_6 = String.raw`cd /tmp; U=$(env -u GH_TOKEN gh api "repos/hornjason/fleetglass/issues/2550/comments?per_page=100&page=$(( ($(env -u GH_TOKEN gh api repos/hornjason/fleetglass/issues/2550 --jq .comments)-1)/100+1 ))" --jq '[.[]|select(.body|startswith("coord-ops-358 hands off"))][-1].html_url'); echo $U`;

describe("#5355: lines that spell no close word read none", () => {
  test.each([
    ["refusal 1 (a builder lane)", REFUSAL_1],
    ["refusal 2 (shape B)", REFUSAL_2],
    ["refusal 3 (shape A)", REFUSAL_3],
    ["refusal 4 (the Ops lane)", REFUSAL_4],
    ["refusal 5 (shape B)", REFUSAL_5],
    ["refusal 6 (shape A)", REFUSAL_6],
    ["the smallest shape A line", String.raw`U=$(curl "http://x/?page=$((2+1))"); echo "$U"`],
    ["the smallest shape B line", String.raw`timeout 60 bun /a/h.ts $F --title "$(cat x)"`],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5355: a close is still refused behind the same shapes", () => {
  test.each([
    ["a close target in a substitution", "gh issue close $(cat n) --repo a/b"],
    ["a close of a $(( )) page number", "gh issue close $(( (n-1)/100 + 1 )) --repo a/b"],
    ["an issue close with a gh api substitution target", 'gh issue close "$(gh api repos/a/b/issues --jq .[0].number)" --repo a/b'],
    ["a close after a nested gh api read in $(( ))", 'U=$(gh api "r/c?page=$(( ($(gh api r2 --jq .c)-1)/100+1 ))"); gh issue close $U --repo a/b'],
    ["a close of an issue named by a pipe-closed substitution argument", 'echo $(echo a | bc) $(wc x); gh issue close $(cat n) --repo a/b'],
    ["a close behind timeout bun with an expansion head after the script", 'timeout 60 bun /a/h.ts; timeout 60 $G issue close 5'],
    ["a function whose jq-style text hides a runner", `q() { jq '.|x'; }; bash -c "$(cat n)"`],
    ["a bun script run by find under timeout, then an expansion gh verb", 'timeout 60 find . -exec bun x.ts {} \\; -exec gh issue $(cat v) {} \\;'],
    ["a close behind timeout with a variable","timeout 60 gh issue close $N"],
    ["a close behind timeout and a substitution", 'timeout 60 gh issue close "$(cat n)" --repo a/b'],
    ["a spliced close", 'gh issue cl""ose $(cat n)'],
    ["a backslash-spliced close", 'gh issue c\\lose $(cat n)'],
    ["a close built from variable pieces", 'a=cl; b=ose; gh issue $a$b $(cat n)'],
    ["a backtick close inside $(( )) in an assignment body", 'V=close; X=$(echo $(( `gh issue $V 5` )) x)'],
    ["a gh substitution word after a timeout bun script", 'V=close; timeout 60 bun x.ts $(gh issue $V 5)'],
    ["a quoted gh substitution after a timeout bun script", 'V=close; timeout 60 bun x.ts --t "$(gh issue $V 5)"'],
    ["a quoted expansion-head substitution after a timeout bun script", 'V=close; timeout 60 bun x.ts --t "$($G issue $V 5)"'],
    ["an expansion closing a pipeline tail inside an echo argument", 'echo $(cat n | $G) close 5'],
    ["a close after a shape A line",'U=$(curl "http://x/?page=$((2+1))"); gh issue close $(cat n)'],
  ])("%s", (_label, line) => {
    expect(read(line)).not.toBe("none");
  });
});

// The two lines refused on 2026-12-29 (issue #5364, "Kept data"): the first byte for byte; the second with its trailing `git diff --stat` path list shortened, and `${` spelled `@{` below (a template literal would read it), restored by replaceAll.
const OPS_1 = String.raw`R=~/Projects/rungate; git -C $R fetch -q origin pull/5323/head:refs/ops351/pr5323 main 2>&1 | tail -2; git -C $R log --format='%h %p %s' -3 refs/ops351/pr5323; echo; a=$(git -C $R diff $(git -C $R merge-base 41c8f24f origin/main~0 2>/dev/null || echo x)..41c8f24f 2>/dev/null | git -C $R patch-id --stable); echo "approved(mb..41c8f24f via old base):"; git -C $R diff 41c8f24f^1..41c8f24f >/dev/null 2>&1; H=refs/ops351/pr5323; echo "head^2=$(git -C $R rev-parse --short $H^2) head^1=$(git -C $R rev-parse --short $H^1)"; p1=$(git -C $R diff $H^2..$H | git -C $R patch-id --stable | cut -d' ' -f1); mb=$(git -C $R merge-base 41c8f24f $H^2); p0=$(git -C $R diff $(git -C $R merge-base 41c8f24f b0986d69^1)..41c8f24f | git -C $R patch-id --stable | cut -d' ' -f1); echo "new=$p1 approved=$p0"; git -C $R diff --stat $H^2..$H | tail -3`;

const OPS_2 = String.raw`cd /tmp/ops356-tmp/acc && git fetch -q origin main pull/3442/head 2>&1 | tail -1; H=$(git rev-parse FETCH_HEAD); echo "head=$H"; git log --format='%P' -1 $H; m=$(git merge-base origin/main $H); echo "mb=@{m:0:8} main=$(git rev-parse --short=8 origin/main)"; a=$(git diff $(git merge-base 64bd0bbf f81c9097~6 2>/dev/null || git merge-base 64bd0bbf origin/main) 64bd0bbf | git patch-id --stable); a=$(git diff $(git merge-base 64bd0bbf99916ee9658b1561d38369df6a00f30f $H^2)~0 64bd0bbf99916ee9658b1561d38369df6a00f30f >/dev/null 2>&1; git diff $(git merge-base 64bd0bbf99916ee9658b1561d38369df6a00f30f 0a2d16b4 2>/dev/null) 64bd0bbf99916ee9658b1561d38369df6a00f30f 2>/dev/null | git patch-id --stable); b=$(git diff $m $H | git patch-id --stable); echo "old=@{a:0:12} new=@{b:0:12}"; git diff --stat 64bd0bbf99916ee9658b1561d38369df6a00f30f $H -- src/lib/pipeline-partner-extractor.ts reference/mutations/partner-name-extraction.md | tail -1`.replaceAll("@{", "${");

describe("#5364: a nested $( ) inside an assigned $( ) that reads only is no refusal", () => {
  test.each([
    ["C1: a || fallback", String.raw`a=$(git diff $(git merge-base 64bd0bbf origin/main 2>/dev/null || git merge-base 64bd0bbf main) 64bd0bbf | git patch-id --stable); echo $a`],
    ["C2: an expansion argument", String.raw`H=refs/x; a=$(git diff $(git merge-base 64bd0bbf $H^2) 64bd0bbf | git patch-id --stable); echo $a`],
    ["C3: an echo fallback", String.raw`a=$(git diff $(git merge-base 41c8f24f origin/main~0 2>/dev/null || echo x)..41c8f24f | git patch-id --stable); echo $a`],
    ["C4: git -C $R", String.raw`R=~/Projects/rungate; p0=$(git -C $R diff $(git -C $R merge-base 41c8f24f main)..41c8f24f | git -C $R patch-id --stable); echo $p0`],
    ["real line 1 (Ops, 05:38Z)", OPS_1],
    ["real line 2 (Ops, 19:32Z)", OPS_2],
  ])("%s", (_label, line) => {
    expect(read(line)).toBe("none");
  });
});

describe("#5364: a close target in a nested $( ) is still refused", () => {
  test.each([
    ["a || fallback after a rev-parse", "gh issue close $(git rev-parse --short HEAD || echo 5)"],
    ["an assigned nested substitution that runs gh", 'a=$(git diff $(gh issue close 5 || echo x) | git patch-id)'],
    ["an assigned nested substitution that runs gh through an expansion", 'a=$(git diff $(git merge-base x $H^2 || $G issue close 5))'],
    ["a close behind a nested || fallback with a variable", 'H=x; a=$(git diff $(git merge-base y $H^2 || echo z)); gh issue close $N'],
    ["a nested fallback that holds its own substitution, then a close", 'a=$(git diff $(git merge-base x y || echo $(cat n))); gh issue close $(cat n)'],
    ["a close after a nested fallback assignment", 'a=$(git diff $(git merge-base x y 2>/dev/null || echo x)..z); gh issue close $(cat n)'],
  ])("%s", (_label, line) => {
    expect(read(line)).not.toBe("none");
  });
});

// The new reading is narrow: a nested body that holds an option, an expansion echoed, or an unplain -C dir is still unread.
describe("#5364: a nested $( ) the new reading does not cover stays refused, close word or not", () => {
  test.each([
    ["an echo fallback that prints an expansion", 'a="$(git diff $(git merge-base x y || echo -e $V))"'],
    ["an echo fallback that redirects to a file", 'a="$(git diff $(git merge-base x y || echo x >~/.bashrc))"'],
    ["a lone echo substitution", 'n=$(gh api repos/o/r/issues/$(echo 5))'],
    ["a -C whose dir is an option", "a=$(git diff $(git -C --exec-path=/t merge-base x y))"],
    ["a -C whose dir is -c", "a=$(git diff $(git -C -c merge-base x y))"],
    ["a -C whose dir is a quoted expansion", 'a=$(git diff $(git -C "$R" merge-base x y))'],
  ])("%s", (_label, line) => {
    expect(read(line)).not.toBe("none");
  });
});
