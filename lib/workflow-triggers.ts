/**
 * The events a GitHub Actions workflow runs on, read from the text of its
 * `on:` block without a YAML parser.
 */

/** The names of the events under `on:`, in file order. */
export function triggerNames(workflow: string): string[] {
  const lines = workflow.split("\n");
  const start = lines.findIndex(line => /^on:\s*$/.test(line));
  if (start < 0) return [];
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([\w-]+):/.exec(line);
    if (key) names.push(key[1]);
  }
  return names;
}
