FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY apps ./apps
COPY infrastructure/agent-image/chromium-seccomp.json infrastructure/agent-image/LICENSE.seccomp infrastructure/agent-image/NOTICE.md ./infrastructure/agent-image/
RUN npm run build && npm prune --omit=dev

FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
# Lets an upgrade remove the OpenBorg images it replaced, and no others.
LABEL org.openborg.image=control
WORKDIR /app
COPY --from=build /app /app
# A new volume takes its owner from this folder, so the services that do not run as root can write the system log.
RUN mkdir -p /var/log/openborg && chown node:node /var/log/openborg
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "apps/control/api.ts"]
