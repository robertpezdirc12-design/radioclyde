# Radioclyde web server + scheduler + playout engine (Linux paths).
#
# Node and Liquidsoap agree on ONE filesystem (the data dir is mounted at
# /app/sample-data), so the m3u playlists the scheduler writes are readable
# by the engine -- the reason this runs in a container at all, since the
# host is Windows and Liquidsoap has no Windows build.
FROM radioclyde-engine:latest

# espeak-ng is autoRadio.voice.edgeFallback -- the no-network safety net under
# the Sl-SI-RokNeural Edge voice, so a network blip degrades the voice, not the
# whole show.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends xz-utils espeak-ng && rm -rf /var/lib/apt/lists/*
ARG NODE_VERSION=24.22.0
RUN curl -fsSL https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz && node --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY deploy/windows/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 3000 8001
ENTRYPOINT ["/entrypoint.sh"]
