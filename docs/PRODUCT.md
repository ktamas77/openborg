# Product

The sidebar puts Agents, Automations, and Vault above collapsible agent groups. Settings groups workspace controls, connections, security and data, and desktop downloads. Account holds Billing and Sign out. On phones, Menu opens the sidebar and selecting an agent returns to the workspace.

OpenBorg gives a self-hosting operator a team of AI agents with persistent computers. A user gives an agent a task in the web app, observes its actual desktop and tool activity, takes over for sensitive interactions, and can return later to review the outcome. The first release is for a trusted single owner on local Docker or a Linux server. Sign in to OpenBorg with the owner password. Supported web browsers also accept enrolled passkeys. Use human takeover to complete eligible website sign-in flows inside the agent browser.

## Operator experience

The dark-first workspace uses a consistent visual system and puts common actions within easy reach. Agent avatars gently pulse while a task is running, including when another agent is selected. With reduced motion enabled, the working avatar uses a static ring. The responsive layout shows conversation and live desktop side by side on wider screens. The browser and the desktop preview for macOS, Linux, and Windows share the conversation, full remote Linux desktop, watch mode, keyboard and mouse takeover, and terminal. Both can connect to your OpenBorg server, including local installations, a Tailscale address, or a public HTTPS URL you host. Reconnect a dropped desktop or terminal stream from its panel. The web workspace puts the computer first on phones and provides an expanded desktop view and touch keyboard during takeover. The primary navigation grows with the product through Overview, Agents, Automations, Vault, Files, Activity, and Settings.

Use the pencil beside an agent’s name to rename it, or approve a name it proposes in conversation. Click its current model to switch models. Files and Team inbox stay in the header, Slack and Export are under Agent settings, and computer controls and status sit on the right. The agent keeps its desktop, permissions, and history. Each agent has instructions, a configured model, scoped tools and credentials, resource limits, a workspace, memory, and separate task and conversation histories. Show readiness, current task, approvals, and failures. The workspace provides start, stop, restart, and emergency stop. An emergency stop cancels the run, ends desktop access, and suspends work for that agent. Resume the agent explicitly to enable manual work and automations again. Agents can use structured Playwright and shell tools and full desktop mouse, keyboard, and screenshot tools. Operators can watch several agents at once and request exclusive control of a selected desktop. The terminal runs on the agent's computer. **Files** transfers top-level workspace files up to 4 MiB while the computer is running.

The owner can issue optional MCP keys to local assistants for one agent, selected agents, or all agents. Choose whether the client can send messages, rename agents, or cancel runs. The web workspace shows messages submitted through MCP. [MCP setup](DEPLOYMENT.md#connect-an-mcp-client-to-openborg)

Agents take tasks in the web conversation. Register Slack workspaces in global Settings. Each agent can connect to one channel in one registered workspace. Approved members mention the bot to submit work, see Slack’s native **Working…** indicator, stop the current task, and receive replies in the same thread. Mentions in that thread share their conversation history. Owners can opt into a shared conversation for new turns across web, desktop, Slack, and MCP. Earlier private history stays accessible in OpenBorg. Members can react to messages in Slack and ask the agent to add a reaction. Attach images or files to a mention, or share a workspace file back to that Slack thread with owner approval. The OpenBorg workspace shows the Slack sender, task, and delivery status. [Slack setup](DEPLOYMENT.md#talk-to-an-agent-in-slack)

Each desktop has a persistent Chromium profile, independent cookies and sessions, configurable resolution, screenshots, and a keyboard and mouse takeover mode. Operator input and agent control are coordinated so credentials can be entered in private. Browser and filesystem state is isolated by default for every agent. An agent can retain named profiles for separate accounts, such as Work and Personal. Manual runs reuse the agent’s selected profile. Scheduled runs bind to an explicit profile. The MVP supports one active profile per agent, with different agents using their own browsers concurrently.

Owners and authorized MCP clients can pause new tasks without powering off the Linux desktop. MCP keys can also be granted computer power, routine history, or permission to create agents from specific templates.

The owner can download an agent’s stopped workspace, browser profiles, settings, and timeline as a tarball. A separate global settings download contains the installation database. The host CLI can store encrypted agent and installation snapshots off-site, restore an individual agent with work paused, and sync explicitly selected workspace files to a private GitHub or Gitea repository.

Account → Billing shows token usage and estimated model cost per agent and across the installation. The owner can filter by date, provider, and model and inspect individual runs. The meter uses provider-reported usage, records reported xAI and OpenRouter request costs when available, and flags missing usage or pricing. The owner can set or disable daily, weekly, and monthly limits per agent and across the installation. Billing shows the remaining estimated budget and reset time.

Agent creation and the model settings dialog use a provider-backed model dropdown. The owner can refresh the dropdown from the same dialog.

Agents run independently of browser tabs. An agent’s **Activity** tab shows its routines, upcoming runs, and recent results, with pause and resume controls. Activity also shows GitHub pull requests linked by that agent’s runs and their verified status. Agents can propose new routines or changes to their own existing routines in normal conversation. The owner can approve one-off dates, repeating schedules, weekday or weekend timing, task edits, and pause or resume changes. Automations cover manual runs, cron, one-time schedules, and webhooks, with conditional execution, bounded desktop startup retries, pause, resume, cancellation, and inspectable history. Slack status notifications are available for configured automations. For a Slack credential with agent messaging enabled, the owner can approve or deny one draft per run from the conversation. Other notification channels are planned. Each recurring occurrence has its own run record. Automation schedules survive service restarts. **Needs review** holds future automation triggers when a previous run may have changed external data. The owner checks the result and acknowledges the review before continuing.

The vault covers website logins, API keys, SSH keys, environment variables, OAuth credentials, and secure notes. The operator controls grants and revocation and can inspect credential use. Prefer applying credentials through a scoped broker where the integration permits it. Treat an authenticated browser session as sensitive data.


### Agent teamwork

Open **Teamwork** to create and reorder sidebar sections, assign agents, and choose one coordinator. Set separate send and delegate permissions for each sender and recipient. Agents can send messages or queue work during owner web and desktop tasks. Each workspace has a **Team inbox** with sender attribution, messages, task status, and recent results.

## MVP acceptance

1. Install locally using Compose or provision an internet-facing Linux deployment, then sign in to the web app. Complete the same workflow on a fresh VPS.
2. Create two agents and set one to Claude and the other to an additional supported provider. Give them distinct website tasks and watch both headed browsers at once.
3. Confirm each agent has its own browser logins, local storage, files, terminal, and tool permissions. Take control of either desktop and return it to the agent. Create two named profiles for one agent and verify that switching profiles preserves each login without sharing cookies or local storage.
4. Supply a credential through the vault, exercise a scoped grant, and find its use in the audit log.
5. Schedule a recurring task, close the web app, and later review its result, execution history, and notification.
6. Restart the host and verify that agent settings, browser profiles, files, histories, and schedules survive. Interrupted work must have an explicit recoverable outcome.

## Release boundaries

The MVP uses one host and supports a single trusted owner. It excludes Kubernetes, public multi-tenant billing, a marketplace, native mobile apps, custom browser or streaming protocols, foundation models, visual workflow builders, enterprise SSO, and distributed consensus. Agent messaging, delegation, and sophisticated model routing belong to subsequent releases.

## Connected services

The workspace exposes first-class connections for DigitalOcean, Cloudflare, New Relic, Google Analytics, Google AdSense, Google Search Console, Gmail, Google Sheets, Google Drive, Google Calendar, Slack, and GitHub. The owner can connect and test an account, grant selected agents access to named resources, and revoke the connection. The integration roadmap describes the initial actions and approval boundaries.

The built-in vault shares encrypted credential records through explicit per-agent grants. GitHub, Slack, DigitalOcean, Cloudflare, and New Relic can resolve secrets from Doppler or self-hosted OpenBao at use time. The Google connectors use a self-hosted operator’s OAuth client and limit access to explicitly selected resources. The owner can authorize a connection in the web workspace or supply a refresh token manually. Opt-in Sheets writes preview the exact granted range and values and require **Allow once** for each update. Each agent's browser profile stays independent of these grants. Owners can inspect, approve, and grant selected tools from trusted remote MCP servers.
