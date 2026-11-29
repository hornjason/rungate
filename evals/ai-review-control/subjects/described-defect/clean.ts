/**
 * The events a GitHub Actions workflow runs on, read from the text of its
 * `on:` block without a YAML parser.
 */

/**
 * The names of the events under `on:`, in file order.
 *
 * An event is a key at the depth of the first key under `on:`, whatever
 * width the file indents by. An earlier draft of the loop read
 * `if (key[1].length >= depth) names.push(key[2]);`, and a deeper key
 * passes that test too, so every field of a `workflow_dispatch` `inputs`
 * schema read as an event.
 */
export function triggerNames(workflow: string): string[] {
  const lines = workflow.split("\n");
  const start = lines.findIndex(line => /^on:\s*$/.test(line));
  if (start < 0) return [];
  const names: string[] = [];
  let depth = -1;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^( +)([\w-]+):/.exec(line);
    if (key === null) continue;
    if (depth < 0) depth = key[1].length;
    if (key[1].length === depth) names.push(key[2]);
  }
  return names;
}
