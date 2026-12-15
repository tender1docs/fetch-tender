// Reads the code in a captcha picture with the trained model, and gives a wrong code a fresh picture instead of
// losing the file. Nobody is watching a collection run, so this is the only way a file behind a captcha arrives.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CaptchaRejectedError, SessionExpiredError, type DocumentRef } from '@tender/connectors';
import { config } from '@tender/core';

const SOLVER_SCRIPT = fileURLToPath(new URL('../../../scripts/solve_captcha.py', import.meta.url));
/** A stuck solver must not hold up a whole site's run. */
const SOLVER_TIMEOUT_MS = 20_000;
/** How long to wait before another picture, growing each time. Hundreds of tries per second looks like an attack. */
const RETRY_PAUSE_MS = 500;
const MAX_PAUSE_MS = 4_000;
/** Session refreshes are free: the website's doing, not a wrong answer. The cap only bounds requests. */
export const SESSION_RETRIES = 3;

/** No file could be read at all. The caller uses this to stop asking a website that will not answer. */
export class CodeReadingFailedError extends Error {}

export interface CodeAnswer {
  text: string;
  confidence: number;
  /** False when the answer was not six characters, which this website always uses. */
  lengthOk: boolean;
}

// The reader is started once and kept running: loading its model takes far longer than reading a picture.
let reader: ChildProcessWithoutNullStreams | undefined;
let waiting: ((line: string | undefined) => void) | undefined;
let queue: Promise<unknown> = Promise.resolve();

function startReader() {
  const proc = spawn(config.CAPTCHA_SOLVER_PYTHON, [SOLVER_SCRIPT, '--serve']);
  let out = '';
  proc.stdout.on('data', (data: Buffer) => {
    out += data.toString();
    for (let end = out.indexOf('\n'); end >= 0; end = out.indexOf('\n')) {
      const line = out.slice(0, end);
      out = out.slice(end + 1);
      if (reader === proc) waiting?.(line);
    }
  });
  const gone = () => {
    if (reader !== proc) return;
    reader = undefined;
    waiting?.(undefined);
  };
  // A broken solver writes to stderr; the download simply falls back to a person.
  proc.stderr.on('data', () => undefined);
  proc.stdin.on('error', () => undefined);
  proc.on('error', gone);
  proc.on('close', gone);
  // An idle reader must not keep the program alive. It ends by itself when its input closes.
  proc.unref();
  for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) (pipe as unknown as { unref(): void }).unref();
  return proc;
}

function ask(image: Buffer): Promise<CodeAnswer | undefined> {
  return new Promise((resolve) => {
    const finish = (line: string | undefined) => {
      clearTimeout(timer);
      waiting = undefined;
      try {
        const answer = JSON.parse(line!);
        resolve(answer.text ? { text: answer.text, confidence: answer.confidence, lengthOk: answer.length_ok } : undefined);
      } catch {
        resolve(undefined);
      }
    };
    // A stuck reader is thrown away; the next picture starts a new one.
    const timer = setTimeout(() => {
      reader?.kill('SIGKILL');
      reader = undefined;
      finish(undefined);
    }, SOLVER_TIMEOUT_MS);
    waiting = finish;
    reader ??= startReader();
    reader.stdin.write(`${image.toString('base64')}\n`);
  });
}

/** Returns undefined when the model is missing or gives nothing usable. Pictures are read one at a time. */
export async function solveCaptcha(image: Buffer): Promise<CodeAnswer | undefined> {
  const next = queue.then(() => ask(image));
  queue = next.catch(() => undefined);
  return next;
}

/** Only what the retry needs, so it can be tested without a website or a database. */
export interface CodeSession {
  captcha(ref: DocumentRef): Promise<{ image: Buffer }>;
  downloadWithCaptcha(ref: DocumentRef, answer: string, maxBytes: number): Promise<Buffer>;
}

export interface CodeDownload {
  data: Buffer;
  /** How many pictures it took. More than one means the model nearly cost a file. */
  attempts: number;
}

/**
 * Downloads a file behind a picture. A refused code is retried with a new picture, because the picture is the
 * cheap part. Anything else is passed straight up: a website outage is not something a new code can fix.
 */
export async function downloadBehindCode(
  session: CodeSession, ref: DocumentRef, maxBytes: number,
  options: {
    attempts?: number;
    solve?: (image: Buffer) => Promise<CodeAnswer | undefined>;
    pauseMs?: number;
  } = {},
): Promise<CodeDownload> {
  const attempts = options.attempts ?? config.CAPTCHA_ATTEMPTS;
  const solve = options.solve ?? solveCaptcha;
  const pause = options.pauseMs ?? RETRY_PAUSE_MS;
  let lastMessage = 'the code was not read correctly';
  let refusals = 0;
  let pictures = 0;

  for (; pictures < attempts + SESSION_RETRIES; ) {
    pictures += 1;
    const picture = await session.captcha(ref);
    const answer = await solve(picture.image);
    if (!answer?.text) throw new Error('the code reader is not giving an answer; the picture needs a person');
    try {
      return { data: await session.downloadWithCaptcha(ref, answer.text, maxBytes), attempts: pictures };
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        // The answer belonged to a session that no longer exists. That is not a wrong code, so it costs no attempt.
        lastMessage = error.message;
      } else if (error instanceof CaptchaRejectedError) {
        lastMessage = error.message;
        refusals += 1;
        if (refusals >= attempts) break;
      } else {
        // A website outage is not something a new picture can fix.
        throw error;
      }
      // A wrong code deserves a longer pause each time; a lost session does not.
      await new Promise((done) => setTimeout(done, Math.min(pause * 2 ** Math.max(refusals - 1, 0), MAX_PAUSE_MS)));
    }
  }
  // The file is not lost: the run leaves the tender unmarked, so the next run comes back for it.
  throw new CodeReadingFailedError(`${lastMessage} (tried ${pictures} pictures)`);
}
