# The first stage installs the browser driver. Its npm cache stays out of the desktop image.
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS tools
WORKDIR /opt/openborg
RUN npm install --no-save --omit=dev playwright-core@1.65.1

FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
# Lets an upgrade remove the OpenBorg images it replaced, and no others.
LABEL org.openborg.image=agent
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium ca-certificates curl dbus-x11 git imagemagick procps socat tini \
    x11-utils x11vnc xauth xdotool xfce4 xfce4-terminal xsel xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 1100 workspace \
    && useradd -u 1101 -m -g workspace -s /bin/bash borgdesk \
    && useradd -u 1102 -M -g workspace -s /bin/bash borgtool \
    && install -d -o borgdesk -g workspace -m 2770 /workspace /shared /home/borgdesk/.config \
    && install -d -o borgtool -g workspace -m 700 /home/borgtool \
    && touch /workspace/.keep /shared/.keep \
    && mkdir /opt/openborg
WORKDIR /opt/openborg
COPY --from=tools /opt/openborg/node_modules ./node_modules
RUN ln -s /opt/openborg/node_modules/.bin/playwright-core /usr/local/bin/playwright
COPY infrastructure/agent-image/desktop.sh infrastructure/agent-image/browser.mjs infrastructure/agent-image/exit-reason.mjs infrastructure/agent-image/workspace-files.mjs ./
COPY infrastructure/agent-image/browser-addons.json /etc/chromium/policies/managed/openborg-addons.json
USER borgdesk
ENTRYPOINT ["tini", "--", "/opt/openborg/desktop.sh"]
