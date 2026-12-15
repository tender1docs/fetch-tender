// A small fetch for a website whose server leaves out part of its certificate chain.
// Certificate checks stay fully on; the given certificate only completes the chain, for these requests alone.
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';

export function fetchTrusting(extraCertificate: string) {
  const ca = [...rootCertificates, extraCertificate];
  return (url: URL, init: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
    if (url.protocol !== 'https:') return reject(new Error('only secure addresses are allowed'));
    const body = init.body as string | undefined;
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    if (init.method === 'POST') headers['Content-Length'] = String(Buffer.byteLength(body ?? ''));
    const outgoing = request(url, { method: init.method, headers, ca, signal: init.signal ?? undefined }, (incoming) => {
      const received = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) received.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
      const status = incoming.statusCode!;
      const empty = status === 204 || status === 304;
      if (empty) incoming.resume();
      resolve(new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream), { status, headers: received }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
