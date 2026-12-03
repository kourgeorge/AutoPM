#!/usr/bin/env bash
# Update the live engine on the server: pull, install packages if needed, build, restart, check.
# A git pull alone does not update a running `node dist/...` engine; this script does the rest.
#
# The script detaches itself from the terminal, so closing the ssh session mid-deploy does not
# stop it, and it starts the engine as a plain background process (no tmux), so the engine and
# web interface keep running after you log out.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/deploy.sh [--no-pull] [--foreground] [--help]

Updates the running autotrade engine to the code in this folder:
  1. refuses if tracked files have uncommitted changes
  2. checks there is at least 2 GB free disk space
  3. git pull --ff-only (skipped with --no-pull, when you already pulled)
  4. npm ci, only when package.json / package-lock.json changed or node_modules is missing
  5. npm run build (if it fails, the running engine is left untouched)
  6. restarts the engine: systemd unit "autotrade" if it exists, else as a background
     process ("npm run start:engine+web") that keeps running after you log out.
     The old engine (from logs/engine.pid, or an old tmux session "autotrade") is
     stopped first; a second copy is never started.
  7. waits until http://127.0.0.1:${ENGINE_PORT:-8788}/api/status answers

The deploy itself runs detached from your terminal: you see its output live, and
you can close the ssh session at any time without breaking the deploy.

Files:
  logs/deploy.log  output of every deploy
  logs/engine.log  output of the engine and web interface
  logs/engine.pid  process id of the running engine
                   (stop it with: kill -TERM -- -$(cat logs/engine.pid))

Options:
  --no-pull     skip the git pull step
  --foreground  run in this terminal without detaching (stops if the session closes)
  -h, --help    show this help and exit

Environment:
  AUTOTRADE_SERVICE    systemd unit name / old tmux session name (default: autotrade)
  ENGINE_PORT          engine API port to check (default: 8788)
  AUTOTRADE_START_CMD  command that starts the engine (default: npm run start:engine+web)
EOF
}

PULL=1
FOREGROUND=0
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --no-pull) PULL=0 ;;
    --foreground) FOREGROUND=1 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

SERVICE="${AUTOTRADE_SERVICE:-autotrade}"
PORT="${ENGINE_PORT:-8788}"
START_CMD="${AUTOTRADE_START_CMD:-npm run start:engine+web}"
MIN_FREE_KB=$((2 * 1024 * 1024))

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SELF="$ROOT/scripts/$(basename "${BASH_SOURCE[0]}")"
LOG_DIR="$ROOT/logs"
DEPLOY_LOG="$LOG_DIR/deploy.log"
ENGINE_LOG="$LOG_DIR/engine.log"
PID_FILE="$LOG_DIR/engine.pid"
cd "$ROOT"
mkdir -p "$LOG_DIR"

# Run a command in a new session, away from this terminal, immune to the hang-up signal sent
# when ssh closes. Uses setsid when installed (Linux), else perl's POSIX::setsid (macOS).
detach() {
  if command -v setsid >/dev/null 2>&1; then
    setsid nohup "$@"
  else
    nohup perl -e 'use POSIX (); if (fork()) { exit 0 } POSIX::setsid(); exec @ARGV or die "exec: $!"' "$@"
  fi
}

# Default: re-run this script detached and follow its log here. Closing ssh then only stops
# the log view, never the deploy.
if [ "$FOREGROUND" -eq 0 ] && [ -z "${DEPLOY_DETACHED:-}" ]; then
  run_id="$$.$(date +%s)"
  exit_file="$LOG_DIR/deploy.$run_id.exit"
  child_pid_file="$LOG_DIR/deploy.$run_id.pid"
  rm -f "$exit_file" "$child_pid_file"
  touch "$DEPLOY_LOG"
  start_byte=$(($(wc -c < "$DEPLOY_LOG") + 1))
  DEPLOY_DETACHED=1 DEPLOY_EXIT_FILE="$exit_file" DEPLOY_PID_FILE="$child_pid_file" \
    detach bash "$SELF" "$@" >> "$DEPLOY_LOG" 2>&1 < /dev/null &
  tail -c "+$start_byte" -f "$DEPLOY_LOG" &
  tail_pid=$!
  trap 'kill "$tail_pid" 2>/dev/null || true' EXIT
  waited=0
  while [ ! -f "$exit_file" ]; do
    sleep 1
    waited=$((waited + 1))
    # The detached run records its pid first thing; if it has vanished without an exit code, stop waiting.
    if [ -f "$child_pid_file" ]; then
      if ! kill -0 "$(cat "$child_pid_file")" 2>/dev/null && [ ! -f "$exit_file" ]; then
        sleep 1
        [ -f "$exit_file" ] || { echo "The detached deploy stopped without reporting a result; see $DEPLOY_LOG." >&2; exit 1; }
      fi
    elif [ "$waited" -ge 20 ]; then
      echo "The detached deploy did not start; see $DEPLOY_LOG." >&2
      exit 1
    fi
  done
  sleep 1 # let tail print the last lines
  code="$(cat "$exit_file" 2>/dev/null || echo 1)"
  rm -f "$exit_file" "$child_pid_file"
  exit "${code:-1}"
fi

if [ -n "${DEPLOY_DETACHED:-}" ]; then
  [ -n "${DEPLOY_PID_FILE:-}" ] && echo "$$" > "$DEPLOY_PID_FILE"
  if [ -n "${DEPLOY_EXIT_FILE:-}" ]; then
    trap 'echo "$?" > "$DEPLOY_EXIT_FILE"' EXIT
  fi
  echo "=== deploy started $(date '+%Y-%m-%d %H:%M:%S') (pid $$, detached from the terminal) ==="
fi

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

# True while the old tmux pane's shell still has a child process (the engine).
pane_busy() {
  local pid
  for pid in $(tmux list-panes -t "$SERVICE" -F '#{pane_pid}' 2>/dev/null); do
    if pgrep -P "$pid" >/dev/null 2>&1; then return 0; fi
  done
  return 1
}

# True while any process of the engine's process group is alive.
group_alive() {
  kill -0 -- "-$1" 2>/dev/null || kill -0 "$1" 2>/dev/null
}

# True when something accepts connections on the engine port.
port_in_use() {
  (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null
}

# Stop the engine recorded in the pid file (the whole process group: npm, node and children).
stop_pid_file_engine() {
  [ -f "$PID_FILE" ] || return 0
  local pid
  pid="$(tr -dc '0-9' < "$PID_FILE")"
  if [ -z "$pid" ] || ! group_alive "$pid"; then
    echo "Engine from $PID_FILE is not running."
    rm -f "$PID_FILE"
    return 0
  fi
  echo "Stopping the engine (process group $pid)..."
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  local waited=0
  while group_alive "$pid"; do
    if [ "$waited" -ge 30 ]; then
      echo "The engine (pid $pid) did not stop within 30 s; not starting a second copy. Stop it by hand: kill -KILL -- -$pid" >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  rm -f "$PID_FILE"
  echo "Engine stopped."
}

# One-time move away from tmux: stop an engine still running in the old tmux session, then
# remove the session so only the background engine runs.
stop_old_tmux_engine() {
  command -v tmux >/dev/null 2>&1 || return 0
  tmux has-session -t "$SERVICE" 2>/dev/null || return 0
  if pane_busy; then
    echo "Stopping the engine in the old tmux session $SERVICE..."
    tmux send-keys -t "$SERVICE" C-c
    local waited=0
    while pane_busy; do
      if [ "$waited" -ge 30 ]; then
        echo "The engine in tmux session $SERVICE did not stop within 30 s; not starting a second copy. Check 'tmux attach -t $SERVICE'." >&2
        exit 1
      fi
      sleep 1
      waited=$((waited + 1))
    done
  fi
  tmux kill-session -t "$SERVICE" 2>/dev/null || true
  echo "Removed the old tmux session $SERVICE; the engine now runs in the background instead."
}

if has_systemd_unit; then
  echo "Restarting systemd service $SERVICE..."
  sudo systemctl restart "$SERVICE"
  systemctl status "$SERVICE" --no-pager --lines=5 || true
else
  stop_pid_file_engine
  stop_old_tmux_engine
  if port_in_use; then
    echo "Refusing: something is still listening on port $PORT after stopping the engine, so another copy may be running. Find it with 'lsof -i :$PORT' (or 'ss -ltnp') and stop it first." >&2
    exit 1
  fi
  echo "Starting the engine in the background: $START_CMD"
  rm -f "$PID_FILE"
  # The inner shell records its own pid (= the new session and process group id), then
  # becomes the start command.
  DEPLOY_PID_OUT="$PID_FILE" DEPLOY_START_CMD="$START_CMD" \
    detach bash -c 'echo "$$" > "$DEPLOY_PID_OUT"; exec $DEPLOY_START_CMD' \
    >> "$ENGINE_LOG" 2>&1 < /dev/null &
  waited=0
  while [ ! -s "$PID_FILE" ]; do
    if [ "$waited" -ge 50 ]; then
      echo "The engine did not record its pid in $PID_FILE; see $ENGINE_LOG." >&2
      exit 1
    fi
    sleep 0.2
    waited=$((waited + 1))
  done
  echo "Engine started (pid $(cat "$PID_FILE")), output goes to $ENGINE_LOG."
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
  echo "Engine is not answering on $url after 60 s. See $ENGINE_LOG." >&2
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
if ! has_systemd_unit; then
  echo "The engine keeps running after you log out."
  echo "  Engine log:  $ENGINE_LOG   (follow it with: tail -f $ENGINE_LOG)"
  echo "  Deploy log:  $DEPLOY_LOG"
  echo "  To stop it:  kill -TERM -- -\$(cat $PID_FILE)"
fi
