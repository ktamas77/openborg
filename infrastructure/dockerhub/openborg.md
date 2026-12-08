# OpenBorg

**Your agents. Their computers. Your infrastructure.**

OpenBorg is an open-source, self-hosted app that gives each AI agent its own Linux computer. Give Claude, GPT, Grok, Gemini, or an OpenRouter model a real desktop with a browser and a terminal, watch it work, and take over whenever you need to.

This image is the OpenBorg server: the web workspace and API, the dispatcher that runs agent tasks, the runtime manager that creates agent computers, and the egress proxy. Each agent's desktop runs from a second image, [`ktamas77/openborg-agent`](https://hub.docker.com/r/ktamas77/openborg-agent), which the server starts for you.

## Quick start

You need Docker Engine 28 or newer with Compose.

```sh
mkdir openborg && cd openborg
curl -fsSLO https://github.com/ktamas77/openborg/releases/latest/download/compose.yaml
(umask 077; set -C; docker run --rm ktamas77/openborg node apps/control/new-env.ts > .env)
docker compose up -d
```

- The second command downloads the latest release's Compose file, which pins that release's images.
- The third writes a private `.env` with a generated owner password. It refuses to replace an existing one.

Then open http://localhost:4080 and sign in with `OPENBORG_PASSWORD` from `.env`. To give agents a model, add a provider key such as `ANTHROPIC_API_KEY` to `.env` and run `docker compose up -d dispatcher`.

For a server with HTTPS, upgrades, and backups, see [Install from Docker Hub](https://github.com/ktamas77/openborg/blob/main/docs/DEPLOYMENT.md#install-from-docker-hub).

## What runs

The Compose file starts this image four times with different commands, next to PostgreSQL.

| Service | Role |
|---|---|
| `api` | The web workspace and API on port 4080 |
| `dispatcher` | Runs agent tasks and calls the model providers |
| `runtime` | Creates and controls agent computers through the Docker socket |
| `egress` | The outbound proxy for agent computers |

## Tags

| Tag | Meaning |
|---|---|
| `X.Y.Z`, for example `1.7.0` | One release. Use it to pin a version. |
| `X.Y` | The newest patch release of that minor version |
| `latest` | The newest stable release |

Every tag is published for `linux/amd64` and `linux/arm64`. Each [GitHub release](https://github.com/ktamas77/openborg/releases) lists the image digests and carries the matching `compose.yaml`.

## Links

- Source, documentation, and issues: https://github.com/ktamas77/openborg
- Website: https://openborg.org
- License: MIT
