import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('starts the worker again after it is killed or crashes, and stops when it ends normally', () => {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
  const counter = join(dir, 'runs');
  writeFileSync(counter, '0');
  // Dies hard twice (like the watchdog's kill and a crash), then ends normally.
  const fake = join(dir, 'fake.sh');
  writeFileSync(fake, `#!/bin/bash\nn=$(( $(cat ${counter}) + 1 )); echo $n > ${counter}\n[ $n -eq 1 ] && kill -9 $$\n[ $n -eq 2 ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const out = execFileSync('bash', ['scripts/run-worker.sh'], { env: { ...process.env, WORKER_COMMAND: fake, FIRST_DELAY: '0' }, timeout: 20_000 }).toString();
  expect(readFileSync(counter, 'utf8').trim()).toBe('3');
  expect(out.match(/worker\.restarting/g)).toHaveLength(2);
});
