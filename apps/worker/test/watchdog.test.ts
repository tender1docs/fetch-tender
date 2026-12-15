import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const run = (mode: string) => new Promise<{ code: number | null; signal: string | null; seconds: number; stderr: string }>((resolve) => {
  const started = Date.now();
  let stderr = '';
  const child = spawn('node', ['--import', 'tsx', 'apps/worker/test/fixtures/watchdog-child.ts', mode], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (c) => (stderr += c));
  child.on('exit', (code, signal) => resolve({ code, signal, seconds: (Date.now() - started) / 1000, stderr }));
});

describe('the hang watchdog', () => {
  it('kills a worker whose job stops showing signs of life, even when its main thread is blocked', async () => {
    const out = await run('hang');
    expect(out.signal).toBe('SIGKILL');
    expect(out.stderr).toContain('worker.stalled');
  }, 30_000);
  it('leaves a worker alone while it keeps showing signs of life', async () => {
    expect(await run('busy')).toMatchObject({ code: 0, signal: null });
  }, 30_000);
  it('does not watch a worker that has no job running', async () => {
    expect(await run('idle')).toMatchObject({ code: 0, signal: null });
  }, 30_000);
});
