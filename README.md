<p align="center">
  <img src="apps/web/public/brand/port-mascot.png" alt="Port, the OpenBorg octopus in an astronaut helmet" width="140" />
</p>

<h1 align="center">OpenBorg</h1>

<p align="center"><strong>Your agents. Their computers. Your infrastructure.</strong></p>
<p align="center">An open-source, self-hosted alternative to Grokbot. Give Claude, GPT, Grok, Gemini, or an OpenRouter model a real Linux computer, watch it work, and take over whenever you need to.</p>

<p align="center">
  <a href="https://github.com/ktamas77/openborg/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ktamas77/openborg/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://openborg.org"><img alt="Website" src="https://img.shields.io/badge/website-openborg.org-111827" /></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue.svg" /></a>
</p>
<p align="center">
  <a href="https://openborg.org">openborg.org</a> · <a href="#quick-start">Quick start</a> · <a href="#deploy-on-your-server">Deploy</a> · <a href="#roadmap">Roadmap</a>
</p>

[![OpenBorg agent workspace with grouped navigation, a task composer, and its live Chromium desktop](docs/screenshots/workspace.png)](docs/screenshots/workspace.png)

## Every agent gets its own computer

**Run two agents side by side, each signed in to the same site with a different account.** Each agent gets a dedicated Linux container with its own desktop, network, terminal, workspace, and Chromium data. Cookies and local storage stay with that agent. Within one agent, switch between named Chromium profiles to keep work and personal logins separate. CI verifies that browser sessions survive restarts and stay isolated across agents and named profiles. [Security model](docs/SECURITY.md)

Grok Bot’s current documentation describes one cloud computer per user, with browser sessions and files shared by the user’s Bots. [Grok Bot computer and apps](https://docs.x.ai/grok-bot/computer-and-apps)

## Give your AI a computer

Ask your agent to research a site and save a report. Follow along in the live desktop, take the keyboard for a sign-in, and hand it back when you’re ready. Close your browser and return later to the same conversation, browser profile, and files. Use **Emergency stop** to halt an agent and its automations until you explicitly resume it.

- **Give agents teammates.** Organize the sidebar into sections, choose a coordinator, and grant selected agents permission to message or delegate. [Teamwork setup](docs/DEPLOYMENT.md#agent-teamwork)
- **Pick up where you left off.** Conversation history, browser sessions, and workspace files survive restarts. Agent replies appear as the model writes them and show readable tables, links, lists, and code.
- **Hands-on whenever you need it.** See the agent’s click targets while watching, then switch to private keyboard and mouse takeover. Send text to the desktop’s clipboard or copy text out of it. Open an interactive shell from the same workspace. On phones, expand the remote desktop and use the touch keyboard.
- **Hand off files.** Upload inputs or download reports through **Files** in the agent workspace. Each agent keeps its own copies. All agents also share one [shared folder](docs/DEPLOYMENT.md#shared-folder), so a file they all need goes up once. New agents can read and change it; make one agent read-only, take the folder from it, or turn it off for all.
- **Choose the model per agent.** Use Claude, eligible GPT and Codex models, Grok, Gemini, models from OpenRouter, or an OpenAI-compatible endpoint you run. They can use bundled Playwright, desktop input, screenshots, and a bounded shell. [Claude models](https://platform.claude.com/docs/en/models/overview) · [OpenAI models](https://developers.openai.com/api/docs/models) · [Grok models](https://docs.x.ai/developers/models) · [Gemini models](https://aistudio.google.com/docs/models) · [OpenRouter catalog](https://openrouter.ai/models)
- **Find the official browser add-ons.** The agent browser’s **OpenBorg add-ons** bookmark folder includes ChatGPT and Claude in Chrome. Install and authorize them within a supported browser profile. [Browser add-ons](docs/DEPLOYMENT.md#browser-add-ons)
- **See what happened.** **Settings → System log** shows sign-ins, changes, computer and task activity, and errors, with a search. It says why a computer did not start.
- **See what it costs your host.** The workspace shows each running computer’s processor and memory use against its limit, warns when its memory is almost full, and says when a computer started again by itself and why. Computers stop when OpenBorg stops and do not come back on their own when Docker restarts. **Settings → System load** adds up the whole installation. Give an agent that works on large sites more memory under **Agent settings → Computer memory**, or with **More memory** when its computer is almost full. A running computer gets it at once. Set `OPENBORG_COMPUTERS_MEMORY_MB` to cap the memory of all running computers together, so a small host or Docker VM never runs out: a computer that does not fit is not started, and a routine for it waits until another computer stops. [Computer limits](docs/DEPLOYMENT.md#computer-limits)
- **Host it yourself.** Run on your laptop or a Linux server with Docker Compose. Your agent computers, browser state, files, and conversation history stay on your host. The configured model API processes task messages and tool results.

| Live desktop takeover | Remote terminal |
| --- | --- |
| [![OpenBorg live desktop with keyboard and mouse control enabled](docs/screenshots/remote-control.png)](docs/screenshots/remote-control.png) | [![OpenBorg remote terminal running Linux commands in the agent workspace](docs/screenshots/remote-terminal.png)](docs/screenshots/remote-terminal.png) |
| Use the actual desktop for sign-ins or to pick up a task yourself. | Work in the same persistent filesystem as the agent. |

## Desktop app

Use OpenBorg in your browser or install the desktop app for macOS, Linux, or Windows. In the web workspace, choose **Settings → Desktop app** for the installers from the latest stable release, with checksums and release notes. The **OpenBorg Launcher** leads with **Start OpenBorg**: once a model key is in its **Key vault**, it makes an OpenBorg on this computer in Docker and opens it signed in, with no address, port, password or `.env` file, and opens it again the next time. It says when Docker Desktop or OrbStack is not running. **Connect to another server…** takes your server's HTTPS address, or an OpenBorg you installed yourself in Docker, such as `http://localhost:4080`; the app starts that one when it is stopped and signs in to it with the password from its `.env` in one click. It tells you when a newer version is out and updates itself when you choose **Update**. The **Key vault** keeps your provider keys for a local OpenBorg, several per provider and OpenAI-compatible endpoints too, so you choose a key for each agent and the installation holds none. Installing OpenBorg yourself with Docker or from source keeps the `.env` file, the owner password and every setting in your hands. It then stays in the tray and can open at login, logs each model call, can cap a key's requests per day, and can ask for Touch ID before keys change. OpenBorg's **Settings** say whether the keys come from OpenBorg Cloud, the desktop app, or `.env`. Both clients open the same workspace with full Linux desktop viewing, keyboard and mouse takeover, and the terminal. The macOS installers are notarized, the Linux package includes an OpenPGP signature, and the Windows installer is unsigned. [Latest stable download](https://github.com/ktamas77/openborg/releases/latest) · [Setup and platform notes](docs/DEPLOYMENT.md#desktop-app)

## Quick start

Install Docker Engine 28 or newer with Compose and Chromium-compatible user namespaces. Then pull the published images and start them. They run on Intel and ARM machines.

```sh
mkdir openborg && cd openborg
curl -fsSLO https://github.com/ktamas77/openborg/releases/latest/download/compose.yaml
(umask 077; set -C; docker run --rm ktamas77/openborg node apps/control/new-env.ts > .env)
docker compose up -d
```

The second command downloads the latest release’s Compose file, which pins that release’s images. The third writes private settings with a generated owner password. It creates `.env` readable only by you and refuses to replace an existing one. [Install from Docker Hub](docs/DEPLOYMENT.md#install-from-docker-hub) covers servers, HTTPS, and upgrades.

To build from source instead, clone the repository and run the local installer. It generates the same settings and builds the images on your machine.

```sh
git clone https://github.com/ktamas77/openborg.git
cd openborg

bin/openborg install
```

1. Open **http://localhost:4080** and sign in with `OPENBORG_PASSWORD` from `.env`. Use **Settings → Passkeys** after signing in to enroll passwordless access on localhost or HTTPS.
2. Create an agent and select **Start computer**. Try **Take over** or **Terminal**. Both work before you set up a model.
3. Set your provider’s API key in `.env` using `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY` and run `docker compose up -d dispatcher`. Choose a provider and a model from its catalog when creating an agent, or click an existing agent’s current model to change it. Use **↻** beside the dropdown to refresh it on demand.
4. Give the agent a task like *Open example.com, tell me the page title, and save it to /workspace/report.txt.* A task can make up to 40 model calls and run for up to five minutes by default. Change or remove either limit for an agent in **Agent settings → Task limits**, and choose **Continue** on a task that reached one. For longer work the agent keeps a checklist you can follow in the conversation. [Task limits](docs/DEPLOYMENT.md#task-limits) It keeps what later tasks should know in `/workspace/NOTES.md`. [Agent notes](docs/DEPLOYMENT.md#agent-notes) When it needs a decision from you, it ends the task with a question and answers to choose from. [Questions from the agent](docs/DEPLOYMENT.md#questions-from-the-agent)

Open **Account → Billing**. It shows recorded tokens and USD costs per agent and across the installation, using standard-rate estimates for Anthropic, OpenAI, and supported Gemini models and reported request costs for xAI and OpenRouter where available. Filter by period, provider, or model, and expand **Recent runs** for details. Calls with missing usage or prices are flagged. Long tasks cost less than their length suggests: OpenBorg uses Anthropic’s prompt caching for Claude, and for every provider sends only a task’s newest screenshots. In **Spending limits**, set optional daily, weekly, or monthly USD limits per agent and for the installation. See how much remains and when each limit resets. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) · [OpenAI pricing](https://developers.openai.com/api/docs/pricing) · [xAI usage costs](https://docs.x.ai/developers/cost-tracking) · [Gemini pricing](https://aistudio.google.com/docs/pricing) · [OpenRouter request usage](https://openrouter.ai/docs/api/api-reference/responses/create-a-response)

To connect an OpenAI-compatible Responses endpoint, set `OPENBORG_COMPATIBLE_BASE_URL` and select **OpenAI-compatible** with a model from the endpoint’s catalog. For private local inference, see the [endpoint setup guide](docs/DEPLOYMENT.md#openai-compatible-endpoints).

## Connect GitHub

Create a GitHub App with the read permissions you need for repository metadata, issues, or pull requests. Install it on the repositories you want to share. In **Vault**, add a **GitHub App** credential with the app client ID, installation ID, private key, and allowed repositories. Grant access to one or more agents. OpenBorg requests a short-lived token scoped to the repository and read operation each time an agent uses the connection. [GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)

The vault works when the server has a 32-byte hex `OPENBORG_VAULT_KEY`. If you’re upgrading an existing installation, generate one with `openssl rand -hex 32`, save it in `.env`, and recreate the API and dispatcher. Back up that key separately from the database. GitHub, Slack, and monitoring connections can keep their secrets in the built-in vault, Doppler, or a self-hosted OpenBao KV v2 vault. OpenBorg reads external values when a granted connector needs them. [External vault setup](docs/DEPLOYMENT.md#external-secret-stores) · [Vault security](docs/SECURITY.md)

Operators can verify configured Doppler and OpenBao test credentials with the standalone vault check. It needs an owner session and the test credential IDs. [Live release checks](docs/DEPLOYMENT.md#live-release-checks)

An agent can link a pull request from a granted repository to its work. **Activity** shows the latest linked requests and their open, closed, or merged status. Use **Refresh status** to check again. [GitHub Activity setup](docs/DEPLOYMENT.md#github-activity)

## Connect monitoring

Add a **DigitalOcean**, **Cloudflare**, or **New Relic** credential in **Vault**, enter the allowed resource IDs, and grant the agents that should use it. Agents can check Droplet status and CPU counters, Cloudflare zone status, and New Relic transaction counts, error rate, and latency. [Permissions and supported reads](docs/DEPLOYMENT.md#monitoring-connectors)

## Connect Google

Connect a Google account through browser consent using your own Google OAuth client. Give selected agents read access to Gmail labels, Sheets ranges, Drive folder listings, Calendar events, Google Analytics, AdSense, and Search Console. Keep each credential scoped to the resources the agent needs. Google Sheets can also update a named range after you review the exact cells in the conversation. [Google setup and scopes](docs/DEPLOYMENT.md#google-connectors)

Use the signed-in agent browser to open and edit Google Docs.

## Manage agent state

Rename an agent from its workspace, or ask it to suggest its own name and approve the suggestion in the conversation. Renaming preserves its computer and history. To remove an agent permanently, open **Agent settings → Delete agent** and type its current name. Export it first if you need its files or history. [Agent deletion](docs/DEPLOYMENT.md#delete-an-agent)

Download a stopped agent’s persistent state from **Agent settings → Export**, or export the installation database from **Settings → Export settings**. Both downloads are `.tar.gz` files with checksums. The host CLI saves encrypted restic snapshots and syncs selected workspace files to a private GitHub or Gitea repository. [Backup and restore](docs/DEPLOYMENT.md#back-up-and-restore) · [Off-site backups](docs/DEPLOYMENT.md#encrypted-off-site-backups) · [Selected-file sync](docs/DEPLOYMENT.md#sync-selected-files)

## Connect a local assistant to OpenBorg

Open **Settings → MCP keys** to create a key for one agent, a selection, or all agents. Every key can read conversations and browse earlier messages, and each result links to that agent or turn in the web workspace. Every key can also read the system load. Give it only the other permissions the client needs: **Send messages**, **Rename agents**, **Delete agents permanently**, **Cancel runs**, **Start and stop computers and choose their memory**, **Read and write desktop clipboards**, **Pause and resume work**, **Read routine history**, and for a key for all agents **Turn the shared folder on and off**. A key for all agents can also create agents from templates you select. A key that sends messages can continue a task that stopped at its limit. Resume any conversation from the web workspace, and revoke a key at any time. [MCP access setup](docs/DEPLOYMENT.md#connect-an-mcp-client-to-openborg)

## Connect a custom MCP tool

Allowlist a trusted HTTPS MCP server, inspect its tool contract in **Vault**, and grant a selected tool to the agents that need it. OpenBorg checks the approved contract again before each call. [Custom MCP setup](docs/DEPLOYMENT.md#custom-mcp)

## Run work in the background

Open **Activity** next to an agent’s live desktop to see its routines, pause or resume them, and check recent runs. Choose **Manage routines** to add a one-time, daily, custom cron, or webhook-triggered task for that agent. You can also ask the agent to manage its routines in chat. Try “Run this on weekdays at 9 AM in New York” or “Pause my weekend digest.” Review the task and timing in the conversation, then approve the change.

Open **Automations**, choose an agent and browser profile, and enter a task. Use a one-time date, a recurring cron schedule, a webhook, or **Run now**. Scheduled work can start a stopped computer and runs without an open browser tab. Pause schedules, cancel runs, and see recent outcomes in execution history. OpenBorg retries transient desktop startup failures before it contacts the model. If a task is interrupted or a Slack send is unconfirmed, **Needs review** holds that automation until you check the result.

Add a **Slack bot** credential in Vault, allow automation notifications, and grant it to the agent. A configured automation can post run status to an allowed channel. The same credential supports reads of allowed channels when the bot has history access. Enable **Allow agent messages with approval** to review a draft and its destination in the conversation before sending. [Slack setup](docs/DEPLOYMENT.md#slack)

A scheduled agent can read a granted Google Sheets range, propose an update, and send the result to a Slack channel. Review the exact sheet edit and message separately. The live release check verified the saved values, one Slack message, and one completed run. [Reproduce the live check](docs/DEPLOYMENT.md#live-release-checks)

A webhook uses its own Bearer token and an `Idempotency-Key` for each delivery. A repeated key returns the original run. The configured task and profile stay the same across webhook deliveries.

## Talk to agents in Slack

Add Slack workspaces in global Settings, then connect each agent to one workspace and channel. Allowed members can mention the bot, see when it’s working, stop the current task, and receive replies in the same thread. Exchange emoji reactions and attachments. Approve an exact workspace file before sharing it back to the thread. The agent has one conversation across the web, desktop, Slack, and MCP, so a task picks up from its recent ones wherever they were asked. Turn on sharing to also post new web and MCP turns in the channel. [Slack setup](docs/DEPLOYMENT.md#talk-to-an-agent-in-slack)

## Deploy on your server

Start with **2 vCPUs, 4 GiB RAM, and 50 GiB disk** for one active desktop. For two concurrent desktops, start with **4 vCPUs and 8 GiB RAM**. [DigitalOcean and AWS instance types and prices](docs/DEPLOYMENT.md#choose-a-vm-size)

Provision a Droplet or EC2 VM with `bin/openborg deploy droplet agents.example.com` or `bin/openborg deploy ec2 agents.example.com`. The [deployment guide](docs/DEPLOYMENT.md) covers prerequisites, DNS, backups, and recovery. Fresh DigitalOcean and EC2 deployments passed the [public HTTPS, reboot, and restore rehearsals](docs/ROADMAP.md#10-sign-off).

On an existing server, start with the same Compose stack, from a checkout or [from the published images](docs/DEPLOYMENT.md#install-from-docker-hub). Set `OPENBORG_ORIGIN` to the HTTPS URL you’ll use to sign in, then choose an ingress option. The commands below are for a checkout.

| Access | Setup |
| --- | --- |
| Direct HTTPS | Point your domain at the host, allow inbound ports 80 and 443, and set `OPENBORG_DOMAIN`. Run `docker compose -f docker-compose.yml -f infrastructure/deployment/compose.tls.yml up -d --build`. |
| Cloudflare Tunnel | Route your tunnel’s public hostname to `http://api:4080` and set `CLOUDFLARE_TUNNEL_TOKEN`. Run `docker compose -f docker-compose.yml -f infrastructure/deployment/compose.cloudflare.yml up -d --build`. [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) |
| Private Tailscale Serve | Enable MagicDNS and HTTPS certificates, then use the node’s `.ts.net` address as the origin. Set `TAILSCALE_AUTH_KEY` for unattended enrollment or follow the sign-in URL in the service logs. Set `TAILSCALE_HOSTNAME` to change the node name from `openborg`. Run `docker compose -f docker-compose.yml -f infrastructure/deployment/compose.tailscale.yml up -d --build`. [Tailscale Docker setup](https://tailscale.com/docs/features/containers/docker/docker-params) |

OpenBorg currently targets a trusted, single owner. Linux deployments can cap each agent’s browser and workspace storage and restrict outbound traffic to a list of hostnames. [Network and storage setup](docs/DEPLOYMENT.md#network-and-storage-limits) The agent has broad access to its own desktop and shell. Use accounts and data you can entrust to it, and use private takeover when entering website passwords. Releasing control clears the desktop clipboard. OpenBorg’s passkeys secure browser sign-in. The desktop app uses the owner password. Website passkeys on your local device stay on that device. [Security model](docs/SECURITY.md)

## Roadmap

**Today** — Persistent agent computers, browser and terminal access, live takeover, password sign-in, browser passkeys, Claude, OpenAI, Grok, Gemini, OpenRouter, and OpenAI-compatible endpoints, the per-agent and total usage meter with optional spending limits, named browser profiles, phone takeover, desktop apps for macOS, Linux, and Windows that start a local OpenBorg in one click, background automations and agent-proposed routines, the encrypted vault with scoped connectors for GitHub, Slack, Google, DigitalOcean, Cloudflare, and New Relic, Doppler and OpenBao references for supported connector credentials, Slack conversations and status notifications, scoped MCP keys for local assistants, agent teamwork, task limits with checklists, agent notes and questions, a folder all agents share, the system log, the processor and memory view with a memory budget for all computers, and encrypted off-site backups.

**Planned** — Broader connector operations and approvals, sandboxed stdio MCP, a signed Windows installer, desktop app updates, native mobile apps, and validation on managed container platforms. [Full roadmap](docs/ROADMAP.md) · [1.0 sign-off](docs/ROADMAP.md#10-sign-off)

## Tests

Changes to `main` go through a pull request. GitHub auto-merge waits for lint, TypeScript checks, unit tests, web and desktop builds, the Compose integration suite, and the install, upgrade, and rollback rehearsal. Address and resolve review threads, then use `bin/merge-reviewed-pr PR_NUMBER` once CodeMouse approves the current commit. The command records the approval as a required GitHub status. A pull request by anyone other than the repository owner also needs the owner’s approving review of its current commit before the command will merge it. GitHub deletes the source branch after merge. Pull requests build desktop installers when packaging or its integration inputs change. Release tags and manual runs also build installers. Documentation-only changes report the required desktop checks without building installers. Run `npm run lint`, `npm run check`, `npm test`, and `npm run build` locally.

Chromium checks passkeys and desktop takeover. Chromium and WebKit both exercise takeover and remote input in phone-sized viewports. The 1.0 rehearsals verified touch takeover in Safari on a physical iPhone and Chrome on a physical Android phone, plus passkey sign-in on the iPhone. The Compose smoke test uses local Anthropic, OpenAI, xAI, Gemini, and OpenRouter fixtures and a controlled website to verify tool execution, usage accounting, browser-session persistence, profile isolation, and that running computers stay within the memory budget while a routine waits for room. CI also starts an OpenBorg from the installed Linux package with **Start OpenBorg**, checks that it opens signed in without a `.env` file, and that the app opens it again on its next start. Checks with real models run outside CI with your own provider keys: `tests/live-shared-folder.mjs` asks Claude and GPT to use the shared folder, and `tests/live-mcp-load.mjs` has Claude read the system load over MCP. [Live release checks](docs/DEPLOYMENT.md#live-release-checks)

Run the browser checks from a fresh checkout on a disposable Docker host. The Compose test overlay starts the local provider and connector fixtures. The tests create demo agents and use fixed fixture accounts.

```sh
npm ci
npm exec -- playwright-core install chromium webkit
COMPOSE_FILE=docker-compose.yml:tests/compose.yml bin/openborg install
node --env-file=.env --test tests/browser.test.mjs
```

## Project docs

- [Product and MVP acceptance](docs/PRODUCT.md)
- [Architecture and deployment options](docs/ARCHITECTURE.md)
- [Open-source project research](docs/research/EXISTING_PROJECTS.md)
- [Changelog](CHANGELOG.md)

OpenBorg is licensed under the [MIT License](LICENSE).
