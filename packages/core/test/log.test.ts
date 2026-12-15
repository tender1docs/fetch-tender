import { afterEach, describe, expect, it, vi } from 'vitest';
import { logEvent } from '../src/log';

afterEach(() => vi.restoreAllMocks());

describe('logging', () => {
  it('writes one JSON line per event, with the time and the fields', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    logEvent('step.failed', { runId: 'r1', error: new Error('boom') });
    const line = JSON.parse(out.mock.calls[0]![0] as string);
    expect(line).toMatchObject({ event: 'step.failed', runId: 'r1', error: 'boom' });
    expect(typeof line.time).toBe('string');
  });
});
