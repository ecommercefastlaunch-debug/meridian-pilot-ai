#!/usr/bin/env bash
# Install, update or remove the Ads Autopilot worker as an always-on service on this Mac.
# Run it on the Mac mini only: one worker per environment.
#
#   bash scripts/mac-worker/install.sh staging          # install or update
#   bash scripts/mac-worker/install.sh staging --remove # stop and remove the service
#
# Needs: gh (signed in to GitHub), vercel (signed in to the account that owns the project),
# Node 22+, ffmpeg. Ask Ads Pilot answers with the Claude Code CLI (`claude`, signed in to RD's
# subscription); this script only checks that it runs and never installs it or signs in. The code is checked out outside Google Drive; settings are pulled from the
# Vercel project into ~/.config/meta-ads-autopilot (readable only by you) and never committed.
set -euo pipefail

ENV_NAME="${1:-}"
case "$ENV_NAME" in
  staging) PROJECT=meta-ads-autopilot-staging; PORT=8787 ;;
  production) PROJECT=meta-ads-autopilot; PORT=8788 ;;
  *) echo "usage: $0 staging|production [--remove]"; exit 1 ;;
esac
REPO=ecommercefastlaunch-debug/meridian-pilot-ai
SCOPE=ecommercefastlaunch-2584s-projects
APP_DIR="$HOME/.local/share/meta-ads-autopilot-worker/$ENV_NAME"
CONF_DIR="$HOME/.config/meta-ads-autopilot"
ENV_FILE="$CONF_DIR/$ENV_NAME.env"
RUNNER="$CONF_DIR/run-$ENV_NAME.sh"
LABEL="com.rdmorales.meta-ads-autopilot-worker.$ENV_NAME"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/meta-ads-autopilot-worker-$ENV_NAME.log"

# Stop the service and wait until its worker has exited. On SIGTERM the worker lets running jobs finish
# their step for up to 10 seconds and keeps its port meanwhile; a new worker started before then crashes
# with EADDRINUSE while the old one still answers the health check.
WORKER_MATCH="$APP_DIR/node_modules/"
stop_service() {
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  for _ in $(seq 1 30); do
    pgrep -u "$(id -u)" -f "$WORKER_MATCH" >/dev/null || return 0
    sleep 1
  done
  echo "The old $ENV_NAME worker did not stop within 30 seconds; stopping it now."
  pkill -TERM -u "$(id -u)" -f "$WORKER_MATCH" || true
  sleep 3
  pkill -KILL -u "$(id -u)" -f "$WORKER_MATCH" || true
  sleep 1
}

if [ "${2:-}" = "--remove" ]; then
  stop_service
  rm -f "$PLIST" "$RUNNER"
  echo "Removed the $ENV_NAME worker service. Settings stay in $ENV_FILE; code stays in $APP_DIR."
  exit 0
fi

for cmd in git gh node npm vercel ffmpeg ffprobe curl; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd. Install it first (see docs/deployment.md)."; exit 1; }
done
node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' || { echo "Node 22 or newer is needed."; exit 1; }

# Ask Ads Pilot runs the local Claude CLI. Only checked: a missing CLI does not stop the install.
CLAUDE_DIR=""
if command -v claude >/dev/null && claude --version >/dev/null 2>&1; then
  CLAUDE_DIR="$(dirname "$(command -v claude)")"
  echo "Claude CLI: $(claude --version 2>/dev/null | head -1)"
else
  echo "Claude CLI not found. Ask Ads Pilot needs it on this Mac to answer chat: install Claude Code, run \`claude\` once to sign in, then run this again. Plan approval still works without it."
fi

echo "1/5 Code: main branch into $APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
  # follow the repo if it moved (meta-ads-autopilot became meridian-pilot-ai on 2026-12-11)
  git -C "$APP_DIR" remote set-url origin "https://github.com/$REPO.git"
  git -C "$APP_DIR" fetch -q origin main
  git -C "$APP_DIR" reset -q --hard origin/main
else
  mkdir -p "$(dirname "$APP_DIR")"
  gh repo clone "$REPO" "$APP_DIR" -- -q --branch main
fi
cd "$APP_DIR"
npm ci --no-audit --no-fund --loglevel=error

echo "2/5 Settings from Vercel project $PROJECT"
mkdir -p "$CONF_DIR"; chmod 700 "$CONF_DIR"
if ! vercel link --yes --project "$PROJECT" --scope "$SCOPE" >/dev/null 2>&1; then
  echo "Could not open Vercel project $PROJECT. Run \`vercel login\` with the account that owns it, then run this again."
  exit 1
fi
TMP="$(mktemp "$CONF_DIR/.pull.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
vercel env pull "$TMP" --environment=production --yes >/dev/null 2>&1
UNPOOLED="$(grep '^DATABASE_URL_UNPOOLED=' "$TMP" | cut -d= -f2- || true)"
[ -n "$UNPOOLED" ] || { echo "The Vercel project has no DATABASE_URL_UNPOOLED. Is the Neon database connected?"; exit 1; }
umask 077
{
  grep -vE '^(DATABASE_URL|NODE_ENV|PORT|WORKER_[A-Z_]+)=' "$TMP"
  echo "DATABASE_URL=$UNPOOLED"   # the worker holds long transactions: use the direct connection
  echo "NODE_ENV=production"
  echo "WORKER_ID=\"$(scutil --get LocalHostName 2>/dev/null || hostname -s)-$ENV_NAME\""
  echo "WORKER_CONCURRENCY=2"
  echo "PORT=$PORT"
  echo "WORKER_HEALTH_HOST=127.0.0.1"   # health check reachable from this Mac only
  echo "APP_VERSION=$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

echo "3/5 Database migrations"
( set -a; . "$ENV_FILE"; set +a; npx tsx scripts/migrate.ts )

echo "4/5 Service $LABEL"
TOOL_PATH="$(dirname "$(command -v node)"):$(dirname "$(command -v ffmpeg)"):/usr/bin:/bin:/usr/sbin:/sbin"
[ -n "$CLAUDE_DIR" ] && TOOL_PATH="$CLAUDE_DIR:$TOOL_PATH"   # chat runs `claude` from the worker's PATH
cat > "$RUNNER" <<EOF
#!/bin/bash
set -a; . "$ENV_FILE"; set +a
export PATH="$TOOL_PATH"
cd "$APP_DIR"
# caffeinate keeps the Mac awake (not the display) while the worker runs
exec /usr/bin/caffeinate -is ./node_modules/.bin/tsx src/worker/main.ts
EOF
chmod 700 "$RUNNER"
mkdir -p "$(dirname "$PLIST")"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$RUNNER</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
EOF
stop_service
if HOLDER="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | tail -n +2)" && [ -n "$HOLDER" ]; then
  echo "Port $PORT is still in use, so the worker cannot start. Stop this process, then run this again:"
  echo "$HOLDER"
  exit 1
fi
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo "5/5 Health check on http://127.0.0.1:$PORT/healthz"
VERSION="$(git -C "$APP_DIR" rev-parse --short HEAD)"
for _ in $(seq 1 30); do
  # only the worker just started counts: it reports the commit it runs
  if out="$(curl -fsS "http://127.0.0.1:$PORT/healthz" 2>/dev/null)" && [[ "$out" == *"\"version\":\"$VERSION\""* ]]; then
    echo "Worker $VERSION is running: $out"
    echo "Log: $LOG"
    exit 0
  fi
  sleep 2
done
echo "Worker $VERSION did not answer within 60 seconds${out:+ (last answer: $out)}. Last lines of $LOG:"
tail -20 "$LOG" || true
exit 1
