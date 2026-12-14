# syntax=docker/dockerfile:1

# Ask Hiku brain (project-hello-hiku-brain, M047 S1).
#
#  - Node 22 (the same base family as app/api, pinned by digest) plus the Claude Code CLI installed from npm at
#    exactly the version in CLAUDE_CODE_VERSION. The build fails if that file is not a plain
#    x.y.z version or if the installed `claude --version` does not report it; at run time the
#    brain refuses to start on a mismatch too.
#  - Auto-updates are off in the image (DISABLE_UPDATES, DISABLE_AUTOUPDATER) and again in the
#    child environment the brain builds for every step.
#  - Runs as the non-root user hiku (uid/gid 10001). The directories the design names:
#      /home/hiku        HOME for the CLI: empty, root-owned, read-only (0555)
#      /run/hiku/empty   the CLI's working directory: empty, root-owned, read-only (0555)
#      /run/hiku/claude  CLAUDE_CONFIG_DIR: owned by hiku (0700), emptied by the brain at boot
#      /run/hiku/tmp     per-step system-prompt files: owned by hiku (0700)
#    The brain checks all four at start and refuses to start (exit 78) if one is wrong.
#  - No dependency beyond the CLI: the brain is plain Node (no package-lock, nothing to install).
#  - No secret is baked: HIKU_BRAIN_SECRET and CLAUDE_CODE_OAUTH_TOKEN are Fly secrets.

# Pinned by digest: the node:22-slim index CI resolved on 2026-12-14 (Quality run 49232627631,
# job quality-hiku-brain). Bump the digest on purpose, never by tag.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

ARG HIKU_BRAIN_BUILD=dev
ENV NODE_ENV=production \
    DISABLE_UPDATES=1 \
    DISABLE_AUTOUPDATER=1 \
    HIKU_BRAIN_BUILD=${HIKU_BRAIN_BUILD}

WORKDIR /app
COPY CLAUDE_CODE_VERSION ./
RUN set -eu; \
    version="$(tr -d '[:space:]' < CLAUDE_CODE_VERSION)"; \
    printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "CLAUDE_CODE_VERSION is not x.y.z" >&2; exit 1; }; \
    npm install --global --no-fund --no-audit --loglevel=error "@anthropic-ai/claude-code@${version}"; \
    npm cache clean --force; \
    reported="$(claude --version)"; \
    case "$reported" in "$version"|"$version "*) ;; *) echo "claude --version says '$reported', pinned $version" >&2; exit 1 ;; esac

RUN set -eu; \
    groupadd --gid 10001 hiku; \
    useradd --uid 10001 --gid 10001 --no-create-home --home-dir /home/hiku --shell /usr/sbin/nologin hiku; \
    mkdir -p /home/hiku /run/hiku/empty /run/hiku/claude /run/hiku/tmp; \
    chown root:root /home/hiku /run/hiku/empty; \
    chmod 0555 /home/hiku /run/hiku/empty; \
    chown hiku:hiku /run/hiku/claude /run/hiku/tmp; \
    chmod 0700 /run/hiku/claude /run/hiku/tmp

COPY package.json ./
COPY src ./src

USER 10001:10001
ENV HOME=/home/hiku
EXPOSE 8080
CMD ["node", "src/server.mjs"]
