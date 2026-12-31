D=~/.rungate/coord/tmp/helm-selfcheck; sed -n 205,225p $D/report.md | cut -c1-300; grep -nE 'owed step|Writes: D4' $D/report.md | cut -c1-600
