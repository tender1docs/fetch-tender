#!/usr/bin/env bash
# Builds the dashboard and API into .vercel/output, ready for "vercel deploy --prebuilt".
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=.vercel/output
FUNC=$OUT/functions/api.func
rm -rf "$OUT"
mkdir -p "$OUT/static" "$FUNC/node_modules"

npm run build --workspace @tender/web
cp -r apps/web/dist/. "$OUT/static/"

# argon2 has a compiled part, so it is copied as it is instead of being bundled.
npx esbuild apps/api/src/vercel.ts --bundle --platform=node --target=node22 --format=esm \
  --outfile="$FUNC/index.mjs" --external:argon2 --log-level=warning \
  --banner:js="import { createRequire } from 'node:module'; import { fileURLToPath as __toPath } from 'node:url'; import { dirname as __dirOf } from 'node:path'; const require = createRequire(import.meta.url); const __filename = __toPath(import.meta.url); const __dirname = __dirOf(__filename);"
copy() {
  mkdir -p "$FUNC/node_modules/$(dirname "$1")"
  cp -r "node_modules/$1" "$FUNC/node_modules/$1"
}
copy argon2
for name in $(node -p "Object.keys(require('./node_modules/argon2/package.json').dependencies ?? {}).join(' ')"); do copy "$name"; done

cat > "$FUNC/.vc-config.json" <<'JSON'
{ "runtime": "nodejs22.x", "handler": "index.mjs", "launcherType": "Nodejs", "shouldAddHelpers": false, "maxDuration": 60, "regions": ["bom1"] }
JSON
cat > "$OUT/config.json" <<'JSON'
{ "version": 3, "routes": [
  { "src": "/(.*)", "continue": true, "headers": { "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Strict-Transport-Security": "max-age=31536000" } },
  { "src": "/api(/.*)?", "dest": "/api" },
  { "handle": "filesystem" },
  { "src": "/(.*)", "dest": "/index.html" }
] }
JSON
echo "built $OUT"
