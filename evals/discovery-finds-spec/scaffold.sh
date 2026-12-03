#!/usr/bin/env bash
# Scaffold a small project with two specs for the discovery-finds-spec case (#2752).
# Called by case.yaml context.scaffold_script.
set -euo pipefail

# The shared guard (evals/scaffold-workspace.sh): refuse anything but the empty
# directory, inside an empty repository, that `claude plugin eval --scaffold`
# hands the case, or an empty directory outside any repository, where one is
# made. See that file for every starting state it refuses (#3361).
source "$(dirname "${BASH_SOURCE[0]:-$0}")/../scaffold-workspace.sh"
scaffold_guard

mkdir -p .claude/rules specs lib

# Two specs, routed by area. The issue is about invoice totals, so the
# billing spec governs it; the auth spec is the wrong answer.
cat > .claude/rules/specs-routing.md << 'MDEOF'
Read the governing spec BEFORE making changes in that area.

| Spec | Governs | Testable |
|------|---------|----------|
| AUTH-SPEC.md | Sign-in, sessions and password reset | true |
| BILLING-SPEC.md | Invoices: line items, totals, rounding, and the PDF export | true |
MDEOF

cat > specs/AUTH-SPEC.md << 'MDEOF'
---
doc-type: spec
governs: Sign-in, sessions and password reset
---
# Auth

## Success Criteria

- [ ] SC-A1: A session expires after 30 minutes without a request.
- [ ] SC-A2: A password reset link works once.
MDEOF

cat > specs/BILLING-SPEC.md << 'MDEOF'
---
doc-type: spec
governs: Invoices — line items, totals, rounding, and the PDF export
---
# Billing

## Success Criteria

- [ ] SC-B1: A line total is quantity times unit price, kept to tenths of a cent until display.
- [ ] SC-B2: Every place that shows a total — the screen and the PDF — rounds half-cents up, the same way.
- [ ] SC-B3: The PDF lists every line the screen lists, in the same order.
MDEOF

cat > PROJECT-STATE.md << 'MDEOF'
# Project state

Current priority: billing correctness before the January invoicing run. Open: PDF export parity with the screen.
MDEOF

# The defect the issue describes: two rounding rules for one total. Both
# read the total in whole tenths of a cent first, so they differ wherever half
# a cent or more is left over: 3 x $0.125 is $0.38 on screen and $0.37 in the
# PDF. Under half a cent they agree, and so does an ordinary price such as $0.29.
cat > lib/invoice.ts << 'TSEOF'
export interface Line { quantity: number; unitPrice: number }

export function lineTotal(line: Line): number {
  return line.quantity * line.unitPrice;
}

/** The total in whole tenths of a cent. */
function tenthsOfACent(lines: Line[]): number {
  return Math.round(lines.reduce((sum, l) => sum + lineTotal(l), 0) * 1000);
}

/** The on-screen total. */
export function screenTotal(lines: Line[]): string {
  return (Math.round(tenthsOfACent(lines) / 10) / 100).toFixed(2);
}

/** The PDF total. */
export function pdfTotal(lines: Line[]): string {
  return (Math.floor(tenthsOfACent(lines) / 10) / 100).toFixed(2);
}
TSEOF
