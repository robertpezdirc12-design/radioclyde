# Radioclyde playout engine for the Windows host.
#
# Liquidsoap publishes official binaries only for Linux, so the engine runs
# in this container. The host's scheduler writes m3u playlists with Windows
# paths, so the same host tree is also mounted at /C: and every playlist
# line goes through winepath (run-engine.sh) -- see that script for why.
FROM docker.io/library/ubuntu:24.04

# liquidsoap 2.2.4-1 (noble/universe) is the box's own engine version --
# radio.liq is written against it, and dj_transitions.liq stays gated off
# below 2.4.6 exactly as it does on the reference install.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends liquidsoap ffmpeg ca-certificates curl wine64 zip && rm -rf /var/lib/apt/lists/*

COPY run-engine.sh /engine/run-engine.sh
RUN chmod +x /engine/run-engine.sh

WORKDIR /
ENTRYPOINT ["/engine/run-engine.sh"]
