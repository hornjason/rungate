/**
 * parseHookInput must not leave its stdin timer running (#4511).
 *
 * A hook that reads its input through the helper and returns without
 * process.exit stays alive until the 2 s timer fires, unless the helper
 * clears it. Each case spawns a real bun process against the real helper.
 */
import { describe, expect, test, setDefaultTimeout } from 'bun:test';
import { join } from 'node:path';

setDefaultTimeout(30_000);

const HELPER = join(import.meta.dir, '..', '..', 'hooks', 'lib', 'parseStdin.ts');

async function run(
  stdin: string | 'open',
  timeoutArg: string,
): Promise<{ out: string; ms: number }> {
  const script = `
    import { parseHookInput } from ${JSON.stringify(HELPER)};
    const v = await parseHookInput(${timeoutArg});
    console.log(JSON.stringify(v));
    ${stdin === 'open' ? 'process.exit(0); // an open stdin pipe would keep the process alive for reasons unrelated to the timer' : ''}
  `;
  const start = performance.now();
  const proc = Bun.spawn(['bun', '-e', script], {
    stdin: stdin === 'open' ? 'pipe' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const ms = performance.now() - start;
  if (stdin === 'open') proc.stdin?.end();
  return { out: out.trim(), ms };
}

describe('parseHookInput timer', () => {
  test('a JSON payload is parsed and the process ends without waiting out the 2 s timer', async () => {
    const { out, ms } = await run(JSON.stringify({ tool_name: 'Bash' }), '');
    expect(JSON.parse(out)).toEqual({ tool_name: 'Bash' });
    expect(ms, `the process took ${Math.round(ms)} ms: the 2 s stdin timer kept it alive`).toBeLessThan(1500);
  });

  test('empty stdin reads null and ends as quickly', async () => {
    const { out, ms } = await run('', '');
    expect(JSON.parse(out)).toBeNull();
    expect(ms, `the process took ${Math.round(ms)} ms: the 2 s stdin timer kept it alive`).toBeLessThan(1500);
  });

  test('control: a stdin left open still reads null once a 300 ms timer fires', async () => {
    const { out } = await run('open', '300');
    expect(JSON.parse(out)).toBeNull();
  });
});
