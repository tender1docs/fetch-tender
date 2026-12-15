// Transparent proxy for government tender portals that drop this server's
// datacenter IP range (verified for GeM and Chhattisgarh: TCP connects from
// the VPS time out on every host, residential IPs connect instantly).
// Routes: /proxy/* -> https://bidplus.gem.gov.in/*
//         /cg/*    -> https://eproc.cgstate.gov.in/CHEPS/*
// Status, headers (including session cookies) and body are relayed unchanged,
// so the tender worker's session flows work through it untouched. The gem and
// cg sites' base URLs in the dashboard point at these paths.
const ROUTES: [string, string][] = [
  ['/proxy', 'https://bidplus.gem.gov.in'],
  ['/cg', 'https://eproc.cgstate.gov.in/CHEPS'],
];

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const route = ROUTES.find(([prefix]) => url.pathname === prefix || url.pathname.startsWith(prefix + '/'));
    if (!route) return new Response('proxy: use /proxy/<path> or /cg/<path>', { status: 404 });
    const [prefix, origin] = route;
    const originPath = new URL(origin).pathname.replace(/\/$/, '');
    const target = new URL(origin + url.pathname.slice(prefix.length) + url.search);
    const headers = new Headers(req.headers);
    headers.delete('host');
    if (headers.has('origin')) headers.set('origin', origin);
    const referer = headers.get('referer');
    if (referer) {
      try {
        const r = new URL(referer);
        const rel = r.pathname.startsWith(prefix) ? r.pathname.slice(prefix.length) : r.pathname;
        headers.set('referer', origin + rel + r.search);
      } catch { /* keep the original header */ }
    }
    const bodyBytes = req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(await req.arrayBuffer());
    // These portals often stall connections from Cloudflare for tens of seconds; failing fast and retrying on a fresh connection works far better than waiting.
    let resp: Response | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        resp = await fetch(target, {
          method: req.method,
          headers,
          body: bodyBytes,
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        });
        if (resp.status < 521) break;
        lastError = new Error(`origin status ${resp.status}`);
      } catch (error) {
        lastError = error;
      }
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
    if (!resp || resp.status >= 521) throw lastError ?? new Error('origin unreachable');
    const out = new Response(resp.body, resp);
    const loc = resp.headers.get('location');
    if (loc) {
      const abs = new URL(loc, origin);
      const rel = originPath && abs.pathname.startsWith(originPath) ? abs.pathname.slice(originPath.length) : abs.pathname;
      out.headers.set('location', `${url.origin}${prefix}${rel}${abs.search}`);
    }
    return out;
  },
};
