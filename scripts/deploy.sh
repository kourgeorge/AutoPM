#!/usr/bin/env bash
# Update the live engine on the server: pull, install packages if needed, build, restart, check.
# A git pull alone does not update a running `node dist/...` engine; this script does the rest.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/deploy.sh [--no-pull] [--help]

Updates the running autotrade engine to the code in this folder:
  1. refuses if tracked files have uncommitted changes
  2. checks there is at least 2 GB free disk space
  3. git pull --ff-only (skipped with --no-pull, when you already pulled)
  4. npm ci, only when package.json / package-lock.json changed or node_modules is missing
  5. npm run build (if it fails, the running engine is left untouched)
  6. restarts the engine: systemd unit "autotrade" if it exists, else the tmux
     session "autotrade" (started fresh if it does not exist)
  7. waits until http://127.0.0.1:${ENGINE_PORT:-8788}/api/status answers

Options:
  --no-pull   skip the git pull step
  -h, --help  show this help and exit

Environment:
  AUTOTRADE_SERVICE  systemd unit / tmux session name (default: autotrade)
  ENGINE_PORT        engine API port to check (default: 8788)
EOF
}

PULL=1
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --no-pull) PULL=0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

SERVICE="${AUTOTRADE_SERVICE:-autotrade}"
PORT="${ENGINE_PORT:-8788}"
START_CMD="npm run start:engine+web"
MIN_FREE_KB=$((2 * 1024 * 1024))

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
echo "Deploying from $ROOT"

# 1. Clean working tree (tracked files only; untracked files are fine).
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Refusing: tracked files have uncommitted changes (see 'git status'). Commit or undo them first." >&2
  exit 1
fi
echo "Working tree is clean."

# 2. Free disk space (the engine copies a large trajectories file on start).
free_kb="$(df -Pk "$ROOT" | awk 'NR==2 {print $4}')"
if [ -z "$free_kb" ] || [ "$free_kb" -lt "$MIN_FREE_KB" ]; then
  echo "Refusing: only $((${free_kb:-0} / 1024)) MB free on the disk holding $ROOT; at least 2048 MB is needed." >&2
  exit 1
fi
echo "Free disk space: $((free_kb / 1024)) MB."

# 3. Pull.
old_commit="$(git rev-parse HEAD)"
if [ "$PULL" -eq 1 ]; then
  echo "Pulling the latest code (fast-forward only)..."
  git pull --ff-only
else
  echo "Skipping git pull (--no-pull)."
fi
new_commit="$(git rev-parse HEAD)"
if [ "$old_commit" = "$new_commit" ]; then
  echo "Code unchanged at $(git rev-parse --short HEAD)."
else
  echo "Code moved $(git rev-parse --short "$old_commit") -> $(git rev-parse --short "$new_commit"):"
  git log --oneline "$old_commit..$new_commit"
fi

# 4. Packages.
if [ ! -d node_modules ]; then
  echo "node_modules is missing; installing packages (npm ci)..."
  npm ci
elif [ "$old_commit" != "$new_commit" ] && ! git diff --quiet "$old_commit" "$new_commit" -- package.json package-lock.json; then
  echo "package.json or package-lock.json changed; installing packages (npm ci)..."
  npm ci
else
  echo "Packages unchanged; skipping npm ci."
fi

# 5. Build.
echo "Building (npm run build)..."
if ! npm run build; then
  echo "Build failed; the running engine was NOT restarted." >&2
  exit 1
fi
echo "Build finished."

# 6. Restart.
has_systemd_unit() {
  command -v systemctl >/dev/null 2>&1 &&
    systemctl list-unit-files "$SERVICE.service" --no-legend 2>/dev/null | grep -q "^$SERVICE\.service"
}

# True while the tmux pane's shell still has a child process (the engine).
pane_busy() {
  local pid
  for pid in $(tmux list-panes -t "$SERVICE" -F '#{pane_pid}' 2>/dev/null); do
    if pgrep -P "$pid" >/dev/null 2>&1; then return 0; fi
  done
  return 1
}

if has_systemd_unit; then
  echo "Restarting systemd service $SERVICE..."
  sudo systemctl restart "$SERVICE"
  systemctl status "$SERVICE" --no-pager --lines=5 || true
elif command -v tmux >/dev/null 2>&1 && tmux has-session -t "$SERVICE" 2>/dev/null; then
  echo "Stopping the engine in tmux session $SERVICE..."
  tmux send-keys -t "$SERVICE" C-c
  waited=0
  while pane_busy; do
    if [ "$waited" -ge 30 ]; then
      echo "The engine did not stop within 30 s; not starting a second copy. Check 'tmux attach -t $SERVICE'." >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  echo "Engine stopped; starting it again in tmux session $SERVICE..."
  tmux send-keys -t "$SERVICE" "cd '$ROOT' && $START_CMD" Enter
elif command -v tmux >/dev/null 2>&1; then
  echo "No tmux session $SERVICE; starting a new one..."
  tmux new-session -d -s "$SERVICE" -c "$ROOT" "$START_CMD; exec bash"
else
  echo "Neither a systemd unit nor tmux was found; cannot restart the engine." >&2
  exit 1
fi

# 7. Health check.
url="http://127.0.0.1:$PORT/api/status"
echo "Waiting for the engine to answer on $url..."
sleep 3
deadline=$((SECONDS + 60))
body=""
while [ "$SECONDS" -lt "$deadline" ]; do
  if body="$(curl -fsS --max-time 5 "$url" 2>/dev/null)"; then break; fi
  body=""
  sleep 2
done
if [ -z "$body" ]; then
  echo "Engine is not answering on $url after 60 s." >&2
  exit 1
fi
engine_commit="$(printf '%s' "$body" | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try {
      const e = JSON.parse(s).engine || {};
      const c = (e.commits || [])[0];
      process.stdout.write(c ? c.hash + " " + c.subject : (e.headNow || ""));
    } catch { /* not JSON: print nothing */ }
  });' 2>/dev/null || true)"
if [ -n "$engine_commit" ]; then
  echo "Engine OK, running $engine_commit."
else
  echo "Engine OK."
fi
