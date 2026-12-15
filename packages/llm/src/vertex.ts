import { readFileSync } from 'node:fs';
import { JWT } from 'google-auth-library';
import { googleProvider } from './gemini';
import type { LlmProvider, LlmSettings } from './types';

export function vertexUrl(project: string, location: string, model: string): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

/** Gemini through Google Cloud Vertex AI, signed in with a service account file. */
export function vertexProvider({ model, credentialsFile, location = 'global' }: LlmSettings): LlmProvider {
  let credentials: { type?: string; project_id?: string; client_email?: string; private_key?: string };
  try {
    credentials = JSON.parse(readFileSync(credentialsFile!, 'utf8'));
  } catch {
    // The parse error is dropped on purpose: it can quote the file, which holds a private key.
    throw new Error('could not read the credentials file named in LLM_CREDENTIALS_FILE');
  }
  const project = credentials.project_id;
  if (credentials.type !== 'service_account' || !project) throw new Error('LLM_CREDENTIALS_FILE must be a service account file');
  const auth = new JWT({
    email: credentials.client_email, key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  return googleProvider(model, {
    name: 'vertex',
    url: vertexUrl(project, location, model),
    headers: async () => ({ Authorization: `Bearer ${(await auth.getAccessToken()).token}` }),
  });
}
