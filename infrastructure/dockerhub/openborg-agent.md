# OpenBorg agent desktop

The Linux computer each [OpenBorg](https://github.com/ktamas77/openborg) agent works in: an XFCE desktop with Chromium, a terminal, and Git. OpenBorg shows it live in the web workspace, so you can watch the agent and take over.

**You don't run this image yourself.** The OpenBorg server, [`ktamas77/openborg`](https://hub.docker.com/r/ktamas77/openborg), starts one container from it for each agent when you select **Start computer**. To install OpenBorg, follow the quick start on the server image's page.

## What's inside

- Debian with the XFCE desktop on a virtual display, and a VNC server for the live view and takeover
- Chromium, which the agent drives through Playwright
- A non-root shell with Git, curl, and ImageMagick

## How the server runs it

- One container per agent, with its own network, home directory, and workspace volume
- A read-only root filesystem, no Linux capabilities, no privilege escalation, and a seccomp profile for Chromium
- Limits of 1.5 GB of memory, 2 CPUs, and 512 processes
- Outbound traffic goes through the server's egress proxy
- No provider keys or vault secrets are in the image or passed to it

## Tags

The tags match the server image: `X.Y.Z`, `X.Y`, and `latest`, each for `linux/amd64` and `linux/arm64`. Use the same version for both images. The `compose.yaml` in each [GitHub release](https://github.com/ktamas77/openborg/releases) pins them together.

## Links

- Source, documentation, and issues: https://github.com/ktamas77/openborg
- Website: https://openborg.org
- License: MIT
