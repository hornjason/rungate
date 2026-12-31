cd /tmp/fb508-2752 && git add plugins/fleetglass/src/coordinator/battery-rows/2732-clean-release.sh && git commit -q -m "#2732: battery rows for park's real account (r5); the --as row re-pointed at \${as}

Three rows, one per decision of e2ae6768: dispatchOnce hands park workerAccount's login, the release command prints only with an
account, and the note says release needs the login when there is none. Row 34 anchored on the old \`\${a.as || \"<worker account>\"}\`
and now anchors on \`--as \${as}\`.

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>" && git log --oneline -1 && cat > /tmp/fb509/r2752.sh <<'EOF'
#!/usr/bin/env bash
cd /tmp/fb508-2752 || exit 1
echo "head $(git rev-parse --short HEAD)"
bash plugins/fleetglass/src/coordinator/mutation-battery.sh --only '2732 r5:|refusal names release without --as'
echo "battery exit $?"
for b in coordinator steward health; do echo "== $b dead-only"; bash plugins/fleetglass/src/$b/mutation-battery.sh --dead-only 2>&1 | tail -3; done
echo "ALL DONE"
EOF
chmod +x /tmp/fb509/r2752.sh
