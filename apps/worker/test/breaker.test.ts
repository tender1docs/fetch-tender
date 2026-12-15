import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpSession } from '../../../packages/connectors/src/http';
import { OutageError, type ConnectorSession } from '@tender/connectors';
import { Breaker, CircuitOpenError, connectDb, disconnectDb, FAILURES_TO_OPEN, FIRST_PAUSE_MS, guard, LONGEST_PAUSE_MS } from '@tender/core';
import { BadAnswer } from '@tender/llm';
import { guardProvider, guardSession, isDriveOutage } from '../src/guards';

beforeAll(async () => {
  const db = await connectDb(process.env.TEST_MONGO_URL ?? 'mongodb://127.0.0.1:27017/tender_test_breaker');
  await db.dropDatabase();
});
beforeEach(async () => { await Breaker.deleteMany({}); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterAll(disconnectDb);

let now = new Date('2026-11-30T10:00:00Z');
const clock = () => now;
const later = (ms: number) => { now = new Date(now.getTime() + ms); };
let calls = 0;
const call = (outcome: 'ok' | 'down' | 'odd') => guard('svc', async () => {
  calls++;
  if (outcome === 'down') throw new Error('down');
  if (outcome === 'odd') throw new Error('odd page');
  return 'ok';
}, (e) => (e as Error).message === 'down', clock);
const fail = async (times: number) => { for (let i = 0; i < times; i++) await call('down').catch(() => {}); };

describe('circuit breaker', () => {
  it('opens after five failures in a row and then makes no calls', async () => {
    calls = 0;
    await fail(FAILURES_TO_OPEN);
    await expect(call('ok')).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(FAILURES_TO_OPEN);
  });

  it('starts counting again after a success, or an answer that was merely wrong', async () => {
    await fail(FAILURES_TO_OPEN - 1);
    await call('ok');
    await fail(FAILURES_TO_OPEN - 1);
    await call('odd').catch(() => {});
    await fail(FAILURES_TO_OPEN - 1);
    await expect(call('ok')).resolves.toBe('ok');
  });

  it('lets one test call through after the pause, and closes when it works', async () => {
    await fail(FAILURES_TO_OPEN);
    later(FIRST_PAUSE_MS + 1000);
    calls = 0;
    const together = await Promise.allSettled([call('ok'), call('ok'), call('ok')]);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(together.some((r) => r.status === 'fulfilled')).toBe(true);
    await expect(call('ok')).resolves.toBe('ok');
    expect(await Breaker.countDocuments()).toBe(0);
  });

  it('pauses longer each time the test call fails, up to a limit', async () => {
    await fail(FAILURES_TO_OPEN);
    const pause = async () => (await Breaker.findById('svc').lean())!.retryAt!.getTime() - now.getTime();
    expect(await pause()).toBe(FIRST_PAUSE_MS);
    later(FIRST_PAUSE_MS + 1);
    await fail(1);
    expect(await pause()).toBe(FIRST_PAUSE_MS * 2);
    for (let i = 0; i < 12; i++) { later((await pause()) + 1); await fail(1); }
    expect(await pause()).toBe(LONGEST_PAUSE_MS);
  });

  it('only one of several callers is the test while the service is still down', async () => {
    await fail(FAILURES_TO_OPEN);
    later(FIRST_PAUSE_MS + 1000);
    calls = 0;
    await Promise.allSettled([call('down'), call('down'), call('down'), call('down')]);
    expect(calls).toBe(1);
  });

  it('pauses one website without touching another', async () => {
    const session = (error?: Error) => ({ list: async () => { if (error) throw error; return []; } }) as unknown as ConnectorSession;
    const down = guardSession('a', session(new OutageError('timed out')));
    for (let i = 0; i < FAILURES_TO_OPEN; i++) await down.list('current').catch(() => {});
    await expect(down.list('current')).rejects.toBeInstanceOf(CircuitOpenError);
    await expect(guardSession('b', session()).list('current')).resolves.toEqual([]);
  });

  it('does not count an unusable AI answer, or one missing Drive file', async () => {
    const ai = guardProvider({ name: 'x', model: 'x', capabilities: { fileInput: false, maxInlineFileBytes: 0 }, generateJson: async () => { throw new BadAnswer('nonsense'); } });
    for (let i = 0; i < 8; i++) await expect(ai.generateJson({ system: '', parts: [], jsonSchema: {} })).rejects.toThrow('nonsense');
    expect(isDriveOutage({ status: 404 })).toBe(false);
    expect(isDriveOutage({ status: 403 })).toBe(true);
    expect(isDriveOutage(new Error('network'))).toBe(true);
  });
});

describe('what counts as a website being down', () => {
  const failure = async (status: number) => {
    vi.stubGlobal('fetch', async () => new Response('', { status }));
    const error = await new HttpSession('https://example.invalid/', 0, 0).request('x').catch((e) => e);
    vi.unstubAllGlobals();
    return error;
  };
  it('counts server errors, rate limits and refusals, but not a missing page', async () => {
    for (const status of [500, 503, 429, 403]) expect(await failure(status)).toBeInstanceOf(OutageError);
    expect(await failure(404)).not.toBeInstanceOf(OutageError);
  });
});
