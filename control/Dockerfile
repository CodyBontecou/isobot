# The control container: isobot's runner on Linux (docs/control.md). Built from the repository root.
# Mac-only work (Xcode, simulators, ASO's tracker, Herdr, Scrawl, App Store uploads) never runs here: those duties
# stay in the `main` lane on the Macs, and Apple checks reach a Mac through the relay.
FROM node:26-bookworm-slim
# bubblewrap + socat: Claude Code's sandbox on Linux, which the runner's agents (triage, chat, reviews) require.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep python3 util-linux procps curl \
     bubblewrap socat jq \
  && rm -rf /var/lib/apt/lists/*
# Keep these versions in step with sandbox/Dockerfile.
RUN npm install --global @anthropic-ai/claude-code@2.1.318 @openai/codex@0.167.0 pnpm@11.29.0
RUN git config --system user.name isobot \
  && git config --system user.email isobot@users.noreply.github.com \
  && git config --system advice.detachedHead false
WORKDIR /opt/isobot
COPY runner/package.json runner/package-lock.json runner/
RUN npm ci --prefix runner
COPY runner runner
RUN npm run build --prefix runner && npm prune --omit=dev --prefix runner
COPY control/boot.mjs /opt/isobot/control/boot.mjs
# The runner's state: rebuilt from the store mirror on a fresh disk (docs/runner.md#store-mirror).
ENV HOME=/home/isobot ISOBOT_HOME=/home/isobot/state NODE_ENV=production
RUN useradd --create-home --home-dir /home/isobot --shell /bin/bash isobot && mkdir -p /home/isobot/state && chown -R isobot /home/isobot
USER isobot
CMD ["node", "/opt/isobot/control/boot.mjs"]
