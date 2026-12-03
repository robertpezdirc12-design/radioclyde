#!/bin/bash
set -euo pipefail

# One container, two long-lived processes: the web server doubles as the
# scheduler (src/server/index.js), the engine plays what the scheduler
# writes into now_playing.m3u. The scheduler drives the engine over the
# telnet bridge on 1234, so the engine goes up first.
export RADIOCLYDE_HOME=/app

# liquidsoap treats stdin EOF as "stop the station"; under docker (no TTY)
# stdin is closed, so the engine quits cleanly seconds after start and the
# container restart-loops. A FIFO opened read+write never reaches EOF.
mkdir -p /run
mkfifo -m 600 /run/liq.in 2>/dev/null || true
exec 9<>/run/liq.in

echo '[entrypoint] starting liquidsoap'
# allow_root is set inside radio.liq: liquidsoap's -c is --check (evaluate
# and exit), so passing it on the command line ran the engine in check mode
# and it never streamed.
liquidsoap liquidsoap/radio.liq <&9 &
ENGINE_PID=$!

sleep 2
echo '[entrypoint] starting node web+scheduler'
node src/server/index.js &
WEB_PID=$!

# If either half dies the container restarts as a unit instead of leaving
# a half-radio running (web up, no playout, or the reverse).
EXITED_PID=''
wait -n -p EXITED_PID "$ENGINE_PID" "$WEB_PID" || true
if [ "$EXITED_PID" = "$ENGINE_PID" ]; then WHAT=liquidsoap; else WHAT=node; fi
echo "[entrypoint] $WHAT (pid $EXITED_PID) exited, stopping the other"
kill "$ENGINE_PID" "$WEB_PID" 2>/dev/null || true
wait || true
