import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
dotenv.config({ path: ROOT + '.env', quiet: true });

const schema = z.object({
  MONGO_URL: z.string().default('mongodb://127.0.0.1:27017/tender'),
  STORAGE_DIR: z.string().default(ROOT + 'storage'),
  /** Database backups go here when Google Drive is not set up. */
  BACKUP_DIR: z.string().default(ROOT + 'backups'),
  LLM_PROVIDER: z.string().default('gemini'),
  LLM_MODEL: z.string().default(''),
  LLM_API_KEY: z.string().default(''),
  /** Optional stronger model that gives a final decision on passages the normal model was unsure about. */
  LLM_REVIEW_MODEL: z.string().default(''),
  /** "true" keeps new files and backups in Google Drive. Off (the default) keeps them on this machine. */
  DRIVE_ENABLED: z.enum(['true', 'false']).default('false'),
  /** The Drive key and folder, used when DRIVE_ENABLED is true and to read files saved there earlier. */
  DRIVE_CREDENTIALS_FILE: z.string().default(''),
  DRIVE_FOLDER_ID: z.string().default(''),
  /** Ceiling on tender pages and document sets fetched per site per run. The rest follow next run. */
  ENRICH_MAX_TENDERS_PER_RUN: z.coerce.number().int().positive().default(300),
  /** How many websites the worker fetches at the same time. Never two jobs for the same website. */
  /** A running job that shows no sign of life for this long is stopped, and continues after the worker restarts. */
  WORKER_STALL_MINUTES: z.coerce.number().positive().default(20),
  WORKER_PARALLEL_JOBS: z.coerce.number().int().min(1).max(8).default(1),
  JWT_SECRET: z.string().default(''),
  /** When "true", the captcha endpoint also returns a ddddocr guess of the code (off by default). */
  CAPTCHA_AUTO_SOLVE: z.enum(['true', 'false']).default('true'),
  /** Python interpreter with ddddocr installed. Needed only when CAPTCHA_AUTO_SOLVE=true (the default). */
  CAPTCHA_SOLVER_PYTHON: z.string().default('python3'),
  /** Pictures read per file before the run moves on. The next run tries the file again. */
  CAPTCHA_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
  PORT: z.coerce.number().default(4000),
  /** Address the dashboard listens on. Keep 127.0.0.1 when a web server sits in front. */
  HOST: z.string().default('127.0.0.1'),
  /** "true" when the dashboard is served over HTTPS. */
  COOKIE_SECURE: z.enum(['true', 'false']).default('false'),
  TIMEZONE: z.string().default('Asia/Kolkata'),
  LLM_CREDENTIALS_FILE: z.string().default(''),
  LLM_LOCATION: z.string().default('global'),
  /** Most document characters sent for one tender (about 4 characters per token). */
  LLM_TEXT_BUDGET: z.coerce.number().int().positive().default(600_000),
  /** Times each batch of passages is labelled. Fewer is cheaper, but with 1 nothing is ever flagged "unsure". */
  AI_LABEL_VOTES: z.coerce.number().int().min(1).max(5).default(3),
  /** Stop reading one tender with the AI after this long, so a huge document cannot block the worker for hours. */
  AI_TENDER_DEADLINE_MS: z.coerce.number().int().positive().default(600_000),

  // MyHE single sign-on. The dashboard accepts a MyHE assertion at /sso/callback and signs the user in as a
  // local user (auto-provisioned). MYHE_CLIENT_SECRET must equal the secret registered for this app in MyHE.
  SSO_ENABLED: z.enum(['true', 'false']).default('true'),
  MYHE_SSO_ISSUER: z.string().default('https://myhe.in'),
  /** Left blank, these are derived from the issuer (/.well-known/jwks.json and /api/sso/token). */
  MYHE_SSO_JWKS_URL: z.string().default(''),
  MYHE_SSO_TOKEN_URL: z.string().default(''),
  MYHE_CLIENT_ID: z.string().default('tendermonitor'),
  MYHE_CLIENT_SECRET: z.string().default('tendermonitor-dev-secret-change-me'),
  /** The audience MyHE scopes the assertion to (this app's key in MyHE). */
  MYHE_SSO_AUDIENCE: z.string().default('tendermonitor'),
});

export const config = schema.parse(process.env);
