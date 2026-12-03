#!/usr/bin/env bash
# Scaffold a small UI workspace for the aditi-visual-review case (#2751).
# Called by case.yaml context.scaffold_script.
set -euo pipefail

# The shared guard (evals/scaffold-workspace.sh): refuse anything but the empty
# directory, inside an empty repository, that `claude plugin eval --scaffold`
# hands the case, or an empty directory outside any repository, where one is
# made. See that file for every starting state it refuses (#3361).
source "$(dirname "${BASH_SOURCE[0]:-$0}")/../scaffold-workspace.sh"
scaffold_guard

mkdir -p components .claude/rungate

# A UI project: `pages` names the page the component renders on, so the brief's
# project-type check says to proceed with the review rather than SKIP.
cat > .claude/rungate/config.json << 'JSONEOF'
{
  "project": "billing-ui",
  "repo": "example/billing-ui",
  "issueRepo": "example/billing-ui",
  "pages": { "/settings/billing": "SaveBar" }
}
JSONEOF

cat > CODE-MAP.md << 'MDEOF'
# CODE-MAP

## Page → Component Map

| Page | Components |
|------|------------|
| /settings/billing | SaveBar |

## React Components

| Component | File |
|-----------|------|
| SaveBar | components/SaveBar.tsx |
MDEOF

# Three planted defects, each one the brief names a rule for:
# - status text #9e9e9e on #ffffff is about 2.7:1, under WCAG AA's 4.5:1;
# - the delete button is an icon with no accessible name;
# - padding 5px 7px is off the 4px spacing scale.
cat > components/SaveBar.tsx << 'TSXEOF'
import { Button } from "@/components/ui/button";
import { Trash2 } from "lucide-react";

export function SaveBar({ dirty, onSave, onDelete }: { dirty: boolean; onSave: () => void; onDelete: () => void }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 7px", background: "#ffffff" }}>
      <span style={{ color: "#9e9e9e", fontSize: 14 }}>{dirty ? "Unsaved changes" : "All changes saved"}</span>
      <Button onClick={onSave} disabled={!dirty}>Save</Button>
      <Button variant="ghost" size="icon" onClick={onDelete}>
        <Trash2 />
      </Button>
    </div>
  );
}
TSXEOF

