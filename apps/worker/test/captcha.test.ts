// A file behind a picture must arrive without anybody typing. These are the paths through that.
import { describe, expect, it } from 'vitest';
import { CaptchaRejectedError, OutageError, SessionExpiredError, type DocumentRef } from '@tender/connectors';
import { CodeReadingFailedError, SESSION_RETRIES, downloadBehindCode, type CodeSession } from '../src/captcha';

/** Three in the tests so the counts stay easy to follow; the real number comes from settings. */
const ATTEMPTS = 3;

const ref = { externalDocId: 'dc', fileName: 'work_1.zip', description: 'BOQ', sizeText: '12 KB', download: {} } as DocumentRef;

/** A website that refuses the first `refusals` answers and then hands over a zip. */
function session(refusals: number, options: { outageOnFirst?: boolean; expireTimes?: number } = {}) {
  const counts = { pictures: 0, answers: 0 };
  const built: CodeSession = {
    captcha: async () => {
      counts.pictures += 1;
      return { image: Buffer.from('png') };
    },
    downloadWithCaptcha: async (_ref, answer) => {
      counts.answers += 1;
      expect(answer).toBe('Ab12Cd');
      if (options.outageOnFirst && counts.answers === 1) throw new OutageError('website is down');
      if (counts.answers <= (options.expireTimes ?? 0)) throw new SessionExpiredError('the website ended the session');
      if (counts.answers - (options.expireTimes ?? 0) <= refusals) throw new CaptchaRejectedError('the code was not read correctly; try a new one');
      return Buffer.from('PK');
    },
  };
  return { built, counts };
}

const solve = async () => ({ text: 'Ab12Cd', confidence: 0.93, lengthOk: true });

describe('downloading a file behind a captcha picture', () => {
  it('takes a fresh picture when the code is refused', async () => {
    const { built, counts } = session(2);
    const result = await downloadBehindCode(built, ref, 1_000_000, { solve, pauseMs: 0, attempts: ATTEMPTS });
    expect(result.data.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(result.attempts).toBe(3);
    expect(counts).toEqual({ pictures: 3, answers: 3 });
  });

  it('does not ask for another picture when the website is down', async () => {
    const { built, counts } = session(0, { outageOnFirst: true });
    await expect(downloadBehindCode(built, ref, 1_000_000, { solve, pauseMs: 0 })).rejects.toThrow('website is down');
    expect(counts).toEqual({ pictures: 1, answers: 1 });
  });

  it('takes a new picture when the website ends the session mid-way', async () => {
    const { built, counts } = session(0, { expireTimes: 1 });
    const result = await downloadBehindCode(built, ref, 1_000_000, { solve, pauseMs: 0 });
    expect(result.data.toString()).toBe('PK');
    expect(result.attempts).toBe(2);
    expect(counts).toEqual({ pictures: 2, answers: 2 });
  });

  it('does not spend the three code attempts on the website ending the session', async () => {
    // Three expiries in a row still leaves the full three tries for the code itself.
    const { built, counts } = session(0, { expireTimes: 3 });
    const result = await downloadBehindCode(built, ref, 1_000_000, { solve, pauseMs: 0, attempts: ATTEMPTS });
    expect(result.data.toString()).toBe('PK');
    expect(result.attempts).toBe(4);
    expect(counts.pictures).toBe(4);
  });

  it('stops asking when the website keeps ending the session', async () => {
    const { built, counts } = session(0, { expireTimes: 99 });
    await expect(downloadBehindCode(built, ref, 1_000_000, { solve, pauseMs: 0, attempts: ATTEMPTS }))
      .rejects.toBeInstanceOf(CodeReadingFailedError);
    // Bounded on purpose: a website that will not keep a session must not be asked forever.
    expect(counts.pictures).toBe(ATTEMPTS + SESSION_RETRIES);
  });

  it('stops after a few pictures and says how many it tried', async () => {
    const { built, counts } = session(99);
    await expect(downloadBehindCode(built, ref, 1_000_000, { solve, pauseMs: 0, attempts: ATTEMPTS }))
      .rejects.toThrow(`the code was not read correctly; try a new one (tried ${ATTEMPTS} pictures)`);
    expect(counts.pictures).toBe(ATTEMPTS);
  });

  it('fails clearly when the code reader gives nothing', async () => {
    const { built, counts } = session(0);
    await expect(downloadBehindCode(built, ref, 1_000_000, { solve: async () => undefined, pauseMs: 0 }))
      .rejects.toThrow('the code reader is not giving an answer');
    expect(counts).toEqual({ pictures: 1, answers: 0 });
  });
});
