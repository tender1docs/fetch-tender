#!/usr/bin/env bash
# Run this yourself, in your own terminal. It asks for the database address and a sign-in
# password, so that neither has to go through a chat. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."
VERCEL=(vercel --global-config "$HOME/.vercel-acc2")
NAME=admin
ENV_FILE=${ENV_FILE:-.env}
[ -f .vercel/project.json ] || { echo "The Vercel project is not linked yet."; exit 1; }

read -rsp "MongoDB address (paste and press Enter, it stays hidden): " URL; echo
[[ $URL =~ ^mongodb(\+srv)?:// ]] || { echo "That is not a MongoDB address."; exit 1; }
# Asked before anything changes, so a mistake here costs nothing.
read -rsp "Password for the '$NAME' sign-in (10 or more characters, or just Enter to have one made): " PASSWORD; echo
MADE=
if [ -z "$PASSWORD" ]; then PASSWORD=$(openssl rand -base64 15 | tr '+/' 'xy'); MADE=yes; fi
[ "${#PASSWORD}" -ge 10 ] || { echo "Too short. Run the setup again."; exit 1; }
# This app gets its own database, "tender", if the address names none.
if [[ ! $URL =~ ^mongodb(\+srv)?://[^/]+/[^/?]+ ]]; then
  BASE=${URL%%\?*}; QUERY=${URL#"$BASE"}; URL="${BASE%/}/tender$QUERY"
fi

STORED=$(mongosh "$URL" --quiet --eval 'db.tenders.countDocuments()')
if [ "$STORED" = 0 ]; then
  echo "Copying all tender data from this computer..."
  LOG=$(mktemp)
  npm run cli -- backup | tee "$LOG"
  FILE=$(grep -oP '(?<=backup saved to )\S+' "$LOG"); rm -f "$LOG"
  # --silent: npm would otherwise print the command, with the address and its password.
  npm run --silent cli -- restore --from "$FILE" --into "$URL"
else
  echo "The online database already has $STORED tenders, so nothing is copied."
fi

# This replaces the password of the copied local sign-in, so the simple one never works online.
MONGO_URL="$URL" TENDER_PASSWORD="$PASSWORD" npm run --silent user -- "$NAME" admin

printf '%s' "$URL" | "${VERCEL[@]}" env add MONGO_URL production --force
openssl rand -hex 32 | tr -d '\n' | "${VERCEL[@]}" env add JWT_SECRET production --force

bash scripts/vercel-build.sh
"${VERCEL[@]}" deploy --prebuilt --prod

# New tenders reach the website only if the scheduler here writes to the same database.
touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
{ grep -v '^MONGO_URL=' "$ENV_FILE" || true; printf "MONGO_URL='%s'\n" "$URL"; } > "$ENV_FILE.next"
chmod 600 "$ENV_FILE.next"; mv "$ENV_FILE.next" "$ENV_FILE"

printf '\n==============================\nSign in with the username: %s\n' "$NAME"
if [ -n "$MADE" ]; then printf 'Password: %s\nSave it now. It is not shown again.\n' "$PASSWORD"; else echo "and the password you typed."; fi
echo "=============================="
