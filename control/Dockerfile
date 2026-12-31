# The control container: isobot's runner on Linux (docs/control.md). Built from the repository root.
# Mac-only work (Xcode, simulators, ASO's tracker, Herdr, Scrawl, App Store uploads) never runs here: those duties
# stay in the `main` lane on the Macs, and Apple checks reach a Mac through the relay.
FROM node:26-bookworm-slim
# bubblewrap + socat: Claude Code's sandbox on Linux, which the runner's agents (triage, chat, reviews) require.
# ffmpeg: frames from a reporter's screen recording, for the builder (runner/src/evidence.ts).
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep python3 util-linux procps curl \
     bubblewrap socat jq ffmpeg \
  && rm -rf /var/lib/apt/lists/*
# Keep these versions in step with sandbox/Dockerfile.
RUN npm install --global @anthropic-ai/claude-code@2.1.318 @openai/codex@0.167.0 pnpm@11.29.0
# Tools the cloud-lane duties call (docs/control.md): asc (App Store Connect: analytics, crashes, betas, pricing,
# production, triage's reviews, chat), osv-scanner and gitleaks (security). Pinned to the Macs' versions, checksummed.
RUN set -eu; cd /tmp \
  && curl -fsSLo asc https://github.com/rudrankriyam/App-Store-Connect-CLI/releases/download/5.9.2/asc_5.9.2_linux_amd64 \
  && echo "7cff19be7f29772181d9215cd5c72dd2179c0c0e5abbba2e3827fe595029af35  asc" | sha256sum -c - \
  && curl -fsSLo osv-scanner https://github.com/google/osv-scanner/releases/download/v2.7.1/osv-scanner_linux_amd64 \
  && echo "fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8  osv-scanner" | sha256sum -c - \
  && curl -fsSLo gitleaks.tgz https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz \
  && echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  gitleaks.tgz" | sha256sum -c - \
  && tar -xzf gitleaks.tgz gitleaks \
  && install -m 0755 asc osv-scanner gitleaks /usr/local/bin/ \
  && rm -f asc osv-scanner gitleaks gitleaks.tgz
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
