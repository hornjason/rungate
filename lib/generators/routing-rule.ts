/**
 * The always-loaded routing rule a scaffold writes into a consumer: one row
 * per documentation file the project routes agents to.
 */

/** The rule's text for the docs a project routes to. */
export function renderRoutingRule(docs: readonly string[]): string {
  const lines: string[] = [];
  lines.push("## Documentation routing");
  lines.push("");
  lines.push(`These ${docs.length} rows cover every doc the project routes.`);
  lines.push("");
  lines.push("| Read | When |");
  lines.push("|---|---|");
  for (const doc of docs) lines.push(`| \`${doc}\` | you work in the area it describes |`);
  return lines.join("\n") + "\n";
}
