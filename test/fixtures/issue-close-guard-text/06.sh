cd /tmp/fb508-2752 && git add plugins/fleetglass/src/coordinator/battery-rows/2732-clean-release.sh && git commit -q -F - <<'EOF'
#2732: rows for the header's usage forms (round 4)

One row per decision of 558d631b: the worker form's --as, the shepherd form's --as, and the note that all three require it.

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
EOF
printf '%s' '^2732 r4: ' > /tmp/fb508/r2752-r4.re
nohup bash /tmp/fb503-gate-run.sh /tmp/fb508-2752 coordinator /tmp/fb508/r2752-r4.re /tmp/fb508/r2752-r4.out 3600 > /dev/null 2>&1 &
echo rows-pid $!; git log --oneline -1; date -u +%H:%MZ
