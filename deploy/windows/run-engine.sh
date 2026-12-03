#!/bin/bash
# Radioclyde playout engine on the Windows host.
#
# Liquidsoap has no Windows build, so the engine runs in this Linux
# container and reads the host's OWN data directory. The scheduler on the
# host writes m3u playlists with Windows paths
# (C:\Users\...\sample-data\filler.m3u); this script rewrites those into
# /C:/Users/... on the fly, which is where the same Windows tree is mounted
# inside the container. One filesystem, two path dialects, no second copy
# of the library that could drift out of sync.
set -uo pipefail

export RADIOCLYDE_HOME=/engine

# sample-data is where the scheduler writes every playlist; /engine holds
# this install's config.json and this script only.
HOST_DATA=/C:/Users/admin/radioclyde/sample-data
PLAY_DIR=/playlists
POLL_SECONDS=2

mkdir -p "$PLAY_DIR"

# liquidsoap reads stdin and treats EOF as "stop the station": with stdin on
# /dev/null it quits cleanly about 40 s after start, which looks exactly like
# a crash in the logs. A FIFO opened read+write never reaches EOF, so the
# engine stays up.
mkfifo -m 600 /run/liq.in 2>/dev/null || true
exec 9<>/run/liq.in


# Restart loop: the engine is a long-lived process that the station cannot
# live without, so a crash retries instead of leaving the container dead
# (restart: unless-stopped already covers daemon restarts).
while true; do
  echo "[engine] $(date -Is) starting liquidsoap"
  # allow_root lives inside radio.liq (liquidsoap -c is --check, so passing
  # it on the command line ran the script in check mode and it never played).
  liquidsoap 'C:/Users/admin/radioclyde/liquidsoap/radio.liq' <&9 &
  LIQ_PID=$!   # the pipeline's last command; pgrep below tracks the engine itself

  echo "[engine] pid $LIQ_PID; watching $HOST_DATA for *.m3u"

  # The scheduler rewrites these playlists constantly; the engine re-reads
  # one only when it is reloaded, so each playlist that CHANGED (content
  # hash -- Windows mtime resolution on a bind mount is too coarse) gets
  # rewritten in place at its Wine path.
  declare -A seen
  while kill -0 "$LIQ_PID" 2>/dev/null; do
    for src in "$HOST_DATA"/*.m3u "$HOST_DATA"/imaging/*.m3u; do
      [ -f "$src" ] || continue
      hash=$(sha1sum "$src" | cut -d' ' -f1)
      if [ "${seen[$src]:-}" = "$hash" ]; then continue; fi
      rel="${src#"$HOST_DATA"/}"
      dst="$PLAY_DIR/$rel"
      mkdir -p "$(dirname "$dst")"
      : > "$dst.tmp"
      grep -v '^[[:space:]]*$' "$src" | while IFS= read -r line; do
        # Windows -> container path: C:\a\b -> /C:/a/b, and the annotate:
        # prefix survives ("...:C:\a\b" -> "...:/C:/a/b"). Done by hand
        # rather than with winepath, which lowercases the drive and answers
        # /wine/dosdevices/c:/..., a different path from the real mount.
        printf '%s\n' "${line//\\//}" | sed -E 's#(^|:)C:/#\1/C:/#g' >> "$dst.tmp"
      done
      mv "$dst.tmp" "$dst"
      # Only remember a playlist once it actually translated; a half-read
      # source (scheduler mid-rewrite) is retried on the next tick instead
      # of being frozen at zero tracks.
      if [ -s "$dst" ]; then seen[$src]="$hash"; fi
      echo "[engine] $(date -Is) translated $src -> $dst ($(wc -l < "$dst") track(s))"
    done
    sleep "$POLL_SECONDS"
  done

  wait "$LIQ_PID"
  echo "[engine] $(date -Is) liquidsoap exited ($?), restarting in 5s"
  sleep 5
done
