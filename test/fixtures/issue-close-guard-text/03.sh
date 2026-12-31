cat > /tmp/ops403-plan3343s8.md <<EOF
Ops coord-ops-403, $(date -u +%H:%MZ) 2026-12-31: PLAN OK for #3343 slice 8 (nuc-dw254, https://github.com/hornjason/asaCommandCenter/issues/3343#issuecomment-8245651064). It is product work in the SC-149 loop, so the OK is Ops's (D11). Go.

- **The cut holds.** It takes the 7 customer, colleague and id entries with no code hits: 44 hits in 15 files, rewritten in place from the scan's own \`index\`/\`text\` with the slice 7 stand-ins. The resellers and partners (the owner's ruling, #3536), the AE's first name (D47 A), \`org:810cc7e7\`, \`org:154b88ad\` (#3535) and \`name:87deddb4\` stay out, each for the reason the PLAN gives. A test value that the input derives (a slug, a match) is re-read after the rewrite, never pinned to the old text.
- **Ops-402's follow-up:** Ops-402 asked for exact, and the PLAN makes rows under 100 hits exact both ways. Rows of 100 hits or more keep \`ceiling\`'s tenth, and that is fine because it's a choice about tolerance in the check. But every row that stays gets its recorded \`hits\`/\`files\` written as the exact measure at the PR's head, whatever its size. The PR body names how many rows are at 100 hits or more and keep the tenth.
- **Order on main:** #3535 (nuc-dw253, ahead of this) also changes \`hygiene.config.json\` and the slice 5 suite's \`DEFERRED\` and \`EXACT_COUNTS\`. Take your counts from main after #3535 merges, or re-measure on a merge of main before your PR's final push if #3535 lands while you work. Whichever lands second re-measures, and you'll be second unless #3535 stalls. Ops tells ddb when it merges.
- **P-151 as amended:** after APPROVED on a green head, or after AI Review round 2, push only for a red, a CHANGES, a BLOCK or high finding, or your own defect. One push per round, and no body edit after the Full suite publishes.
- \`Refs #3343\`, \`does not complete SC-149\`, draft: as planned.

<!-- fleet-agent: coord-ops-403 -->
EOF
env -u GH_TOKEN gh issue comment 3343 -R hornjason/asaCommandCenter --body-file /tmp/ops403-plan3343s8.md 2>&1 | tail -1
