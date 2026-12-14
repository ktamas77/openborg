# Implementation roadmap

OpenBorg 1.0.0 is published and later releases build on it. Sections 1 to 5 record what each phase delivered and the verification still open. The sections after the 1.0 sign-off cover follow-on work, both shipped and planned.

Version 1.6 adds permanent agent deletion to the workspace, owner API, and scoped MCP access. The Compose checks cover confirmation, isolated cleanup of a worker and both volumes, and retained installation billing.

## 1. Remote computer

1. Compose runs the web/API, runtime manager and PostgreSQL with single-owner bootstrap login, migrations, health checks and session authentication. Local and VPS deployments use the same images.
2. Each agent has one worker with create, start, stop, restart, readiness, and recovery. The Debian/XFCE image mounts persistent home and workspace volumes, and browser profiles live in the home volume. The web workspace provides an interactive xterm.js PTY over a gated WebSocket.
3. Headed Chromium runs on the desktop and is displayed through noVNC, with selectable desktop resolution, screenshot capture, and observation and input leases. Guest ports stay private.
4. The agent browser includes managed bookmarks to the official ChatGPT and Claude in Chrome install pages. Verify installation and account authorization on vendor-supported browser builds before offering a preconfigured add-on image.

**Acceptance:** On local Docker and a fresh Linux VPS, create a computer, use the desktop and terminal, create a file and sign in to a controlled website, and verify both survive stop, restart and host reboot. Reject unauthenticated streams and unexpected WebSocket origins. Exercise the image on Linux amd64 and Docker Desktop arm64, including Chromium sandbox behavior. CI covers live viewing, takeover, terminal commands, passkey sign-in with single-use challenges, and isolated workspaces in Chromium. The Compose checks verify browser sessions survive restarts and remain isolated between agents. CI also drives a guest browser through the touch keyboard in phone-sized Chromium and WebKit viewports. The 1.0 rehearsals below cover Safari on a physical iPhone and Chrome on a physical Android phone. The 1.0 sign-off below records input-to-frame latency, CPU and memory with one and two viewers. Connection time is still to be recorded on the pilot host. Start with a provisional p95 input-to-frame target of 250 ms at 80 ms round-trip network latency for routine browser and terminal interactions. Compare Selkies on the same workload if noVNC misses the target.

The Compose smoke test verifies that private takeover disconnects existing viewers, rejects new viewers, and permits watching again after release. A released control lease cannot reconnect.

## 2. Claude vertical slice

1. Claude runs through the direct Anthropic Messages API with no provider key inside the guest. Each turn’s tool list is built from the agent’s grants and connectors. Keep the Agent SDK as an adapter candidate and evaluate its native tool isolation before adding it.
2. Conversations and runs are persistent, with live events, history, bounded worker tools and cancellation. The agent can navigate and inspect pages in the selected profile. Desktop screenshots, pointer coordinates, clicks, typing and key combinations let it drive visible applications across the full desktop.
3. Taking over during an active run cancels it, and a new turn resumes from durable history. Workspace artifact views remain open.

**Acceptance:** Create an agent → launch its remote computer → watch its desktop → ask Claude to open a controlled website and save a factual result to the workspace → observe Chromium and verify the result in the desktop, run history, and filesystem. Have Claude operate an XFCE application through desktop input and verify its visible state change. Repeat with the browser tab closed and reconnect to the live or completed run. CI exercises the real worker and application using a local protocol-compatible Claude fixture and test site. A live-provider smoke run requires an operator-supplied Anthropic API key.

## 3. Multiple agents, profiles, and vault

1. Named profiles, safe profile switching, manual run bindings, and top-level file transfers are implemented. Automations bind to a profile explicitly. Expand per-agent settings and permissions, persistent memory, and workspace directory navigation.
2. Anthropic, OpenAI, xAI, Gemini, OpenRouter, and operator-configured OpenAI-compatible Responses endpoints are implemented. The model picker uses refreshed provider catalogs. Concurrent Claude and OpenAI runs passed on separate worker computers. Verify OpenRouter and Ollama model compatibility.
3. Account → Billing records provider-reported tokens per call and shows per-agent and installation totals, filters, run detail, and estimated costs. Extend cancellation and retry accounting tests as durable retries are added. Optional daily, weekly, and monthly limits in Account → Billing apply independently to the installation and each agent. Limits can be disabled. Billing shows the remaining estimate and reset time, and reservations account for concurrent calls.
4. Encrypted storage, grants, revocation, and audit trails are implemented. Doppler and OpenBao references work for GitHub, Slack, DigitalOcean, Cloudflare, and New Relic. Selected Google connectors use operator-supplied OAuth credentials. Extend brokering to model-provider keys, website logins, SSH and environment variables, and add managed key and bootstrap-token rotation.

**Acceptance:** Two live agents using different model providers have distinct browser state and workspaces, even against the same origin. Switching named profiles within an agent preserves both sessions. Changing or revoking a grant affects the next request. An injected web instruction cannot grant access to credentials or another agent's browser.

## 4. Automations

1. Manual, cron, one-time, and authenticated webhook triggers are implemented. Schedules use durable occurrence keys, an IANA time zone and a missed-run policy.
2. Desktop preparation retries, failure history, a run condition, pause/resume and cancellation are implemented. Slack notifications use a durable outbox. Add more delivery targets as needed.
3. Compose CI verifies a scheduled occurrence across API, dispatcher, and database restarts. It also kills the dispatcher during a Slack send, checks that the agent computer stops, and verifies that reviewing the result does not resend it. Repeat these checks across a full reboot on a fresh VPS and extend them to approved writes as connectors add them.
4. The [first-class connectors](ARCHITECTURE.md#vault-connectors-and-mcp) provide scoped reads for GitHub, Slack, DigitalOcean, Cloudflare, New Relic, and Google. The web workspace supports Google OAuth consent with the operator's configured client. Verify the setup against live accounts and expand reads. Agent-authored Slack messages support an exact, single-use owner approval. Sheets updates use the same approval and review lifecycle. Extend this pattern to email and calendar writes. Add Cloudflare traffic analytics. Remote MCP tools use per-tool grants and reviewed contracts. Add sandboxed stdio and OAuth support.

**Acceptance:** Schedule recurring work in a named browser profile, close the browser, and return to the result and its notification. Restart the host across a scheduled occurrence and verify recovery, profile continuity, and duplicate prevention. Compose CI verifies a scheduled workflow that reads a spreadsheet range, updates the approved values, and sends a separately approved Slack summary. The live release rehearsal repeated this against a dedicated test spreadsheet and private Slack channel. Use the opt-in live release check for concurrent Claude and OpenAI runs and external vault verification. Verify each connector’s scope and revocation and test custom MCP grant enforcement with a controlled server.

## 5. Release and production readiness

- Compose install and single-command Droplet and EC2 provisioning are implemented. Releases also publish multi-platform images to Docker Hub with a Compose file that runs them. The image workflow installs from the built images and completes an agent task on amd64 and arm64 before pushing, then installs from Docker Hub on both. Cloud provisioning still builds from the pinned commit. CI rehearses upgrades from an earlier published commit and backup-based rollback. The release rehearsals below verified provisioning, repeat deployment, and host reboot on fresh Droplet and EC2 instances. Cloudflare Tunnel and private Tailscale Serve ingress are available with Compose.
- Pilot managed deployments against the same isolation acceptance checks. App Platform needs a remote worker VM and persistent database. An ECS Fargate worker pilot needs sandboxed Chromium under the supported task options and per-agent EFS paths. A native Cloudflare pilot needs browser and workspace recovery across both container sleep and replacement. [App Platform limits](https://docs.digitalocean.com/products/app-platform/details/limits/) · [Fargate task limits](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html) · [Cloudflare Container lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)
- Keep the current Electron desktop client for macOS, Linux, and Windows. The web workspace links to the latest published installers. The native Linux test verifies desktop and terminal reconnect after a dropped connection. Desktop package CI opens the workspace and signs in against a test server using the generated macOS DMG on both architectures and the installed Windows package. It also rehearses Linux detached signing and Windows Authenticode on installer copies with temporary keys, then checks that both platforms reject modified bytes. Verify scaling and reconnect on each platform and with remote servers. Stable releases include notarized macOS installers, a Linux package with a detached signature, and an unsigned Windows installer that passes install and launch checks. The hosted signing rehearsals passed for macOS and Linux. Tauri is an optional later migration once it passes the desktop [compatibility checks](ARCHITECTURE.md#desktop-clients).
- Exercise XFS project quotas on the supported Linux host. The OpenBao check uses a disposable TLS server and a read-only KV token, and checks that rotation takes effect on the next read. Compose CI checks quota behavior on a temporary filesystem and probes direct reachability from a worker to a peer and the API. It also checks provider-key redaction across streamed chunks and the omission of unapproved resource IDs in Vault audits. The 1.0 VPS rehearsal below verifies quota enforcement while a second worker remains available. Sustained load testing with concurrent workers and standardized latency and resource measurements on a VPS remain open. Compose CI records an emergency stop with the runtime manager offline, restarts the API, and checks the recovered stop against the Docker guest and a second agent.
- Base, database, and ingress images use pinned digests. The release rehearsal checks a native Linux ARM64 install, sandboxed Chromium, and migrations during an upgrade from 0.20.0. Also rehearse the upgrade from the previous stable release: an upgrade from 1.6.0 through 1.9.0 skipped later columns until 1.17.1, and the rehearsal from 0.20.0 could not catch it. Keep dependency and image attribution current. Document HTTPS, health checks, structured logs, backup/restore, upgrades and rollback. CI exercises backup and restore of the database and agent volumes, then uses the restored browser login, workspace file, and OAuth credential. The cloud rehearsals below also checked restore with the original vault key.
- Vault audit expiration is opt-in. Compose CI verifies which audit records survive a dispatcher and database restart under a configured retention period.


## 1.0 sign-off

- Fresh local ARM64 installation, full Ubuntu VM reboot, and the pinned Compose upgrade and rollback passed. A scheduled occurrence completed once after reboot and reused its original browser session and workspace.
- The locked CLI restored 105 runs and 144 agent volumes on a disposable Ubuntu ARM64 clone. The original Chromium session, workspace report, and encrypted OAuth credential worked after restore. With that restored state, a one-time Sheets-to-Slack fixture became due while the VM was off and ran once after boot. Separate owner approvals produced both fixture receipts. [Recovery rehearsal](https://github.com/ktamas77/openborg/pull/22)
- The live release check passed on a disposable Ubuntu 24.04 ARM64 installation at commit `3d04933`. Claude Sonnet 4.6 (`claude-sonnet-4-6`) and OpenAI (`gpt-6.2-sol`) overlapped on separate Linux desktops. Both visited Example Domain, wrote their own workspace file through the shell, and recorded provider-reported token usage in Billing. The check confirmed that neither workspace listed the other file.
- On a disposable Ubuntu ARM64 installation, OpenBorg read a synthetic credential from the live Doppler API using a short-lived, read-only development token. The local Slack fixture accepted the original and restored values and rejected the test's deliberately invalid rotation. Removing the temporary Doppler config disabled the connection. The Vault API omitted the service token and secret value.
- The same installation verified a real OpenBao KV v2 credential over TLS through the owner API. The read-only token allowed the configured path and denied a sibling path containing the same synthetic value. The vault-only release check verified the external stores independently of model runs.
- A DigitalOcean pilot on Ubuntu 24.04 amd64 passed first boot, repeat deployment, public certificate issuance, and authenticated viewing, takeover, and terminal access. A scheduled fixture ran once after the dispatcher restarted following a VM reboot. Same-host restore into an empty database and new agent volumes recovered the run, browser profile, workspace file, and credential.
- An EC2 pilot on a `t3.medium` running Ubuntu 24.04 amd64 passed first boot, repeat deployment on the same instance, and public HTTPS checks for desktop viewing, takeover, and terminal access. A scheduled fixture ran exactly once after the dispatcher restarted following a host reboot.
- The EC2 backup restored to a separate local Ubuntu 24.04 ARM64 VM. The restored agent retained its run history, Chromium session, and workspace file. The connector API decrypted the original test credential with the restored deployment's vault key.
- The Droplet owner API resolved a temporary read-only Doppler reference and applied rotation on the next use. The broker on the Droplet verified scoped KV reads and rotation against a disposable OpenBao server over TLS.
- On a disposable local Ubuntu ARM64 deployment, a scheduled Claude agent read a dedicated live Google spreadsheet, proposed a one-row update, and wrote it after separate owner approval. The Google Sheets API independently confirmed the updated values. A second one-time schedule used live Google Sheets and Slack in the same run. Claude read the test range, received separate approvals for the exact Sheets update and Slack message, and recorded both receipts. Google Sheets showed the approved total and the private Slack channel showed exactly one matching bot message.
- On a disposable Ubuntu ARM64 Docker worker with 80 ms of added round-trip delay, x11vnc takeover tuning reduced p95 from 250 ms to 216 ms across 30 tests that changed two frames. The single-frame test measured 152 ms before tuning and 150 ms after tuning. A separate local rehearsal used 25 guest Chromium navigations per configuration. With 80 ms of added round-trip delay on the desktop stream, the time from issuing the navigation over SSH to its visible frame was 516 ms p95 for one viewer and 632 ms for two. In eight samples per configuration, median agent container CPU was about 46% of one core and memory peaked at 445 MiB with one viewer and 518 MiB with two.
- Local Developer ID builds passed signature verification, virtual passkey sign-in, watch, takeover, guest keyboard input, and desktop and terminal reconnect against an Ubuntu ARM64 worker. The Apple Silicon test ran from the mounted DMG. The Intel test under Rosetta exceeded the two-minute test timeout from the mounted DMG and completed in 155 seconds on retry from the signed app bundle with a longer test timeout. The iPhone simulator passed Safari sign-in, viewing, and takeover. Both local preview DMGs and their embedded apps subsequently passed notarization, stapling, and Gatekeeper checks. Both notarized DMGs passed the desktop and terminal suite against a Linux worker. The Intel retry used a four-minute test window under Rosetta and finished in 138 seconds.

- GitHub Actions built both macOS architectures using Developer ID and Apple notarization. The downloaded DMGs and their apps independently passed signature, stapling, Gatekeeper, and architecture checks. Linux GitHub Actions produced a signed Debian package. The downloaded signature matched the configured OpenPGP fingerprint and rejected modified bytes. [macOS signing rehearsal](https://github.com/ktamas77/openborg/actions/runs/46410870117) · [Linux signing rehearsal](https://github.com/ktamas77/openborg/actions/runs/46413224220)

- The exact 1.0.0 candidate at `a3ab075` passed main CI, a clean install and upgrade and rollback rehearsal, and the desktop distribution rehearsal. The downloaded Apple Silicon and Intel DMGs passed Developer ID and notarization checks. The downloaded Linux package passed detached-signature verification, and Windows passed install and launch tests with an unsigned installer. All four candidate downloads passed checksum verification. [Main CI](https://github.com/ktamas77/openborg/actions/runs/46424439972) · [Install, upgrade, and rollback](https://github.com/ktamas77/openborg/actions/runs/46424443206) · [Desktop distribution rehearsal](https://github.com/ktamas77/openborg/actions/runs/46424448328)

- On a fresh DigitalOcean Droplet in Frankfurt running Ubuntu 24.04 amd64 (4 vCPUs, 8 GiB RAM), the `a3ab075` candidate enforced separate 1 GiB XFS project quotas across each agent’s browser home and workspace. An over-quota write failed while the second agent could still write. Two emulated mobile web sessions watched and took over separate desktops concurrently. Each session navigated its guest Chromium to a distinct local fixture and received 60 expected framebuffer updates over roughly 24 seconds. The two first visible updates followed the Enter action by 628 ms and 677 ms over the SSH tunnel. These are individual measurements from that run.

- On the exact `a3ab075` candidate over private Tailscale HTTPS, the owner verified password sign-in, live desktop viewing, touch takeover, remote keyboard input in Chromium, and release of control using Safari on a physical iPhone. The owner enrolled an iPhone passkey and signed back in with it. The signed Apple Silicon 1.0.0 installer also recovered the desktop and terminal after dropping each connection. The installer check used a virtual passkey.

- On the exact `a3ab075` candidate through a temporary HTTPS tunnel, the owner verified password sign-in, live desktop viewing, touch takeover, remote keyboard input in Chromium, and release of control using Chrome on a physical Android phone. The test used a fresh database with synthetic data.

### Published 1.0.0

OpenBorg 1.0.0 was published from `b276ad3`. The exact commit passed main CI, the install, upgrade, and rollback rehearsal, and all four installer jobs. The installed Windows client recovered both desktop and terminal connections and stopped a real Linux worker. The regression test delayed an older ownership response until after shutdown. The installed Linux client also passed desktop and terminal reconnect. The notarized Mac installers passed reconnect against a Linux worker with the updated workspace. The Intel installer ran under Rosetta for that check. [Main CI](https://github.com/ktamas77/openborg/actions/runs/46473562788) · [Install, upgrade, and rollback](https://github.com/ktamas77/openborg/actions/runs/46473576637) · [Desktop release build](https://github.com/ktamas77/openborg/actions/runs/46476355794)

Public downloads matched the published SHA-256 manifest. Both Mac installers passed Developer ID and notarization verification, the Linux package passed detached-signature verification against the release key, and the Windows installer was confirmed unsigned. [Release downloads](https://github.com/ktamas77/openborg/releases/tag/v1.0.0)

The first release targets the local Docker and single-host VPS paths. Managed container deployment pilots and native mobile apps remain tracked separately.

## Optional MCP access for OpenBorg agents

Owners can issue a revocable Streamable HTTP key for one agent, selected agents, or all agents, including future agents. Every key can list its agents and read their conversations, with paging through saved chat. Optional permissions cover sending messages, renaming agents, cancelling runs, starting, stopping, and restarting computers, reading and writing the desktop clipboard, pausing and resuming an agent’s work, and reading routine history. Agents, conversation turns, and sent messages link to the web workspace. Pausing work holds the agent’s queued runs and schedules. An all-agents key can also create stopped agents from owner-approved templates. Tasks continue after disconnect, and retried submissions reuse the original run. A key that can send messages can continue a task that stopped at its turn or time limit. The web workspace remains the place for manual takeover and credential management. [MCP setup](DEPLOYMENT.md#connect-an-mcp-client-to-openborg)

- Add resource limits for agents created from templates.
- Add OAuth for clients that need browser-based authorization. Keep bearer keys usable over a private Tailscale route.

**Acceptance:** Compose CI creates an agent from a granted template, exercises pause, resume, and restart, checks the links MCP returns, and verifies that retries create one run, cross-agent access is denied, and revoking a key blocks its next call. The browser test opens a link of that form while signed out and reaches the linked turn after sign-in. Still to exercise: delegate a task to the template-created agent, disconnect and read the result on reconnect, and cancel a run through MCP.

## Slack workspace administration

Owners register one or more Slack workspaces in global Settings. The bot token and signing secret stay in the encrypted vault. OpenBorg verifies the Slack team ID from the bot token and binds the webhook to that installation. The per-agent Slack settings let the owner choose one registered workspace, one allowed channel, and which members can invoke and stop that agent. Thread history, native status, reactions, and attachments are scoped to the selected installation and channel. Outbound workspace file shares stay behind approval.

Next, show readable channel names when the installation has permission to list them. The channel setting currently takes a Slack channel ID.

Planned: let the owner scope the agent in Slack, both who can talk to it and what those members can have it do, such as which tools, files, and connections their tasks may use. Today the owner chooses the members who can invoke and stop the agent. A task from an allowed member runs on the agent’s computer with its files and notes, under the same tool grants and write approvals as any other task.

## One timeline per agent

Web, mobile web, and desktop use the same agent timeline. Scoped MCP clients can read recent turns with source attribution. Owners can opt into publishing new chat turns to one Slack channel per agent. Slack receives a starting message and a threaded result for longer tasks. The model reads one conversation per agent as well: a task’s context is the agent’s recent tasks from the workspace, MCP, routines, other agents, and every Slack thread, and all of them except routines can use the agent’s team. Through 1.15 a Slack thread read only its own thread, a shared conversation started a separate history, and only workspace tasks could use the team. Those limits were dropped because OpenBorg assumes one person runs an agent and reaches it through the workspace, MCP, and Slack. Limits for a channel with several members are planned under [Slack workspace administration](#slack-workspace-administration). The web workspace can load earlier pages of its saved conversation. MCP can page through saved chat. Separate key grants permit computer power, pausing new work, and reading routine runs. Owners can authorize individual templates for an all-agent key.

## Agent Activity

The agent list shows which agents are working with a subtle avatar animation. Reduced-motion settings use a static indicator.

The Activity tab sits alongside the live computer and terminal. It shows the selected agent’s routines, next run, pause and resume controls, and recent execution results. One-time and daily scheduling use the existing scheduler and its time zone handling.

An agent can propose a routine from a conversation. The owner reviews the task, browser profile, and schedule before enabling it. Approval and routine management are available with the agent’s desktop stopped. Chat scheduling lets an agent find and propose edits to its own routines, including a one-off date, a recurring schedule, weekday or weekend timing, renaming, task changes, and pause or resume. The owner reviews each proposal.

Activity lists recent pull requests linked to the agent’s runs. GitHub verifies the open, closed, or merged status at link time and on owner refresh, through the same scoped repository grant.

## Long tasks

Each agent has its own turn and time limits, with server defaults, and either limit can be removed. A task that reaches a limit shows as stopped. Continue it with **Continue**, with `continue_task` over MCP, or with a follow-up in the same conversation. For work with several steps the agent keeps a checklist, and a continued task reads it. A model may call several tools in one turn, so it updates the checklist together with its next action. With OpenAI’s `gpt-6.2-sol`, a five-step task made nine tool calls in four model calls. [Task limits](DEPLOYMENT.md#task-limits)

The agent keeps what later tasks should know in a notes file in its workspace, and reads it with a tool call when a task starts. Loading the file into the model’s instructions was considered and left out, so that its text reaches the model as a file it opened and not as instructions. Tasks from the agent’s Slack channel keep and read the same file. Through 1.14 an agent with a channel kept no notes, to keep the owner’s notes out of the channel’s reach. That exception is gone: whoever can give an agent tasks, in the workspace, over MCP, or in its Slack channel, works with the same agent on the same computer. A notes store outside the workspace, with a tool only the owner’s tasks are given, was considered and left out for the same reason. Nothing checks the notes or keeps them current. [Agent notes](DEPLOYMENT.md#agent-notes)

When the agent cannot go on without the owner’s decision, it ends the task with one question and two to four answers to choose from, in the workspace, Slack, and MCP. The answer is an ordinary next request, so nothing waits. A task asks one question at a time with text answers. Several questions at once, multiple choice, and answer buttons in Slack are not built. [Questions from the agent](DEPLOYMENT.md#questions-from-the-agent)

A continued task receives the stopped task’s request, the reply text it had written, and its checklist. It does not receive that task’s tool calls and their results. Replaying them was considered and left out, because the checklist carries the progress in far less model context. Every turn still sends the task’s conversation so far to the model, so a long task costs more with each turn. Two things limit that. A task keeps its newest five to nine screenshots and replaces older ones with a note, for every provider. With Claude models the conversation is marked for prompt caching, so the part already read is billed at the cached rate. A measured task of 24 model calls and 12 screenshots with Claude Sonnet 4.6 cost $0.18, down from $0.82.

Prompt caching is marked for Anthropic only. OpenAI, xAI, and Gemini cache a repeated prefix on their own, and what they report shows under Account → Billing. The same task with OpenAI’s `gpt-6.2-sol` took 25 model calls and cost $0.09. OpenAI reported 83% of the input as read from its cache, and the input of one model call fell from about 13,100 tokens to 8,400 when the old screenshots were dropped. xAI, Gemini, OpenRouter, and OpenAI-compatible servers have not been measured, and screenshot dropping for them is covered by tests against local servers only. Text that tools return, such as page content and command output, is not trimmed, so a task that reads many long pages still grows.

## Desktop app updates

The desktop packages workflow can sign the Windows installer through Azure Artifact Signing once a signing account is configured, and CI rehearses Authenticode signing with temporary keys. Published Windows installers remain unsigned. Set up Windows Public Trust signing when project adoption or a sponsor justifies the cost.

Add native desktop passkey sign-in once the signed apps can use platform authenticators on owner-supplied server URLs. Verify macOS Touch ID with the required signing entitlement and provisioning profile, Windows Hello on Windows, and the available authenticators on Linux. Browser passkeys are available in 1.0.

Since 1.24.0, the first release with it, the installed macOS, Windows, and Linux clients check the official OpenBorg releases, show the newer version with a link to its release notes, download and install it only when the user chooses **Update**, and ask before restarting. Each download must carry OpenBorg’s own Ed25519 signature, made in the release workflow and checked by the app with the public key it was built with, on every platform. The release’s SHA-512 digest is checked as well, and each platform installs through its own mechanism. Saved server addresses and sessions stay, and remote agents keep running.

Still open:

- Owner decision 2026-12-09: verify updates with OpenBorg’s own release key on every platform rather than wait for a Windows certificate. Sign the Windows installer later, through SignPath Foundation or Azure Artifact Signing, to remove the unknown-publisher warning on first install.
- Show the release notes in the app instead of linking to them.

**Acceptance:** Start from a prior release on each supported platform. Verify that the app detects a newer compatible version, waits for user approval, and updates successfully. Exercise interrupted downloads and invalid packages and confirm that the current app remains usable.

**Evidence so far:** CI rehearses a whole update on Apple Silicon and Intel Macs, Ubuntu 24.04 and Windows Server 2025 with unsigned builds, a local release signed with a test key, and each system’s own installer. It refuses a damaged, an interrupted and an unsigned download before it installs the signed one. No platform has updated from one published release to the next yet, because v1.24.0 is the first published release that can; 1.22.0 and 1.23.0 shipped inside it and were not released on their own. Its four installers carry update signatures that verify against the built-in key. Record the first update from 1.24.0 on macOS, Windows, and Linux here.

## Desktop model keys

Owner decision 2026-12-10: OpenBorg gets model keys three ways. OpenBorg Cloud keeps them for the machines it runs, the desktop app keeps them for an OpenBorg in Docker on its own computer, and an OpenBorg on its own, controlled through the browser, reads them from `.env`. The first two hold the keys outside OpenBorg and use the same settings and relay routes. Moving the keys to the desktop app removes them from `.env`.

Since 1.26.0 the desktop app keeps the keys, lets the owner choose one per agent, and relays the model calls of the local OpenBorg. Since 1.27.0 it stays in the tray while it keeps keys, can open at login, and keeps OpenAI-compatible keys with their endpoints. Since 1.28.0 it logs each relayed call, can cap a key's requests per day, can ask for Touch ID on a Mac before keys change, and asks before keeping keys unencrypted on Linux. A Windows Hello or Linux equivalent waits for an Electron API.

Owner decision 2026-12-11: the desktop app is the easy way to run OpenBorg locally. Since 1.31.0 its launcher's **Start OpenBorg** makes and runs an OpenBorg in Docker with no `.env` file, address or password, keeps its secrets with the model keys, and keeps agents' computers on. Installing with Docker or from source keeps the `.env` file and every setting for those who want them.

**Evidence so far:** `tests/desktop.test.mjs` adds a key in the app, moves an installation's keys, chooses the key in the workspace and runs a task through the app, then gives the keys back. CI runs it on Linux against the installed `.deb`. It also checks the usage log, stops a task at a key's daily limit, refuses a change that Touch ID denies (macOS, with the prompt stubbed), and runs a compatible model fixture on the host through the app with every window closed, and turns **Open at login** on and off. On 2026-12-10 it passed on macOS with OrbStack, including a live run with a real Anthropic key that completed through the app.

## Native iOS and Android apps

Build native clients for iOS and Android. Start with workspace sign-in, the shared agent timeline, live Linux desktop viewing, touch takeover, the soft keyboard, and reconnect. Verify both apps on physical devices. Add mobile notifications and voice once the core client flows are stable.

## Server addresses across clients

Keep every web and app client usable with an owner-supplied OpenBorg URL. Support localhost for local Docker and HTTPS for remote self-hosted servers, including private Tailscale addresses. The desktop app currently remembers the last server address. Desktop and native mobile clients should retain a small list of recently used servers and keep sign-in state separate by origin. Later, let the same clients connect to an owner’s managed instance on `openborg.cloud`. Self-hosted sign-in and remote control must work without a managed account.

## Workspace sync and disaster recovery

The host CLI can preview and sync selected files to an existing private GitHub or Gitea repository. It can also back up a single agent or the installation to an encrypted restic repository. CI checks the archive checksums, restores an isolated agent, and rehearses full recovery, including the original vault credential and a saved browser profile.

Next, add workspace controls for repository setup and review, directory selection, and operator-configured retention and scheduling. Evaluate secret-free versioning of deployment manifests and compare off-site recovery time across hosts.

## Transactional email

Add agent email sends through SepiaSend and Resend. Verify their shared send contract, then use one connector flow with provider-specific endpoints and vault credentials. Preview the exact recipients, sender, message, and attachments for approval. Retain a delivery receipt and use idempotency keys where supported. Both providers expose MCP as an optional integration path. Grant only the required tool and sending permissions. [SepiaSend MCP](https://sepiasend.com/mcp-server) · [Resend MCP](https://resend.com/docs/mcp-server) · [Resend send API](https://resend.com/docs/api-reference/emails/send-email)

## Coordinating and organizing agents

Owners can create and reorder sidebar sections, assign agents to sections, and designate one coordinator. Explicit sender-to-recipient grants gate informational messages and task delegation. Team inboxes show the sender, recipient, message, task status, and result. Delegation uses the existing run queue, with at most two handoffs and two sub-tasks per task. The coordinator uses the same grants and audit trail as other agents. The owner can share new conversation turns across the web workspace, Slack, and MCP.

## Shared folder

Shipped in 1.19.0: one folder of the installation that every agent reads at `/shared`, a setting that lets one agent change it or takes it from that agent, a switch under Settings and in MCP that turns the folder off for all agents, **Files** access, and a place in installation backups. Owner decision: the folder is on for all agents by default, and one switch turns it off. Write access stays a choice for each agent, because an agent that writes there reaches every agent that reads. Compose CI checks each access level, the read-only mount, the switch with a running computer for a workspace task and for a routine, the MCP permission, and backup and restore. A host folder behind the volume was checked by hand on a Linux file system. A live check with `claude-sonnet-4-6` and `gpt-6.2-sol` on a disposable installation passed all five cases for each model: handing a file over through the folder without being told where, picking one up, saying that a read-only folder cannot be changed, treating an order inside a shared file as data, and saying that there is no folder when the agent has none. Its first run is why an agent without the folder is told so: told nothing, a model made a folder named `shared` in its workspace and reported success.

Still open:

- Several shared folders, each with its own list of agents. Subfolders separate files today, not access.
- Upload to the shared folder from **Files** without giving an agent write access. Uploads go through the computer of an agent that may change the folder today.
- Set one agent’s access through MCP. MCP sets the switch for all agents today.
- Browse subfolders in **Files**. It lists and transfers the top level, as it does for a workspace.
- A size limit for the folder. Per-agent quotas do not count it.

## System log

Shipped in 1.18.0: the three services record starts, stops, crashes, sign-ins, the owner’s requests, changes through MCP keys, computer and task activity, and errors to rotated files, and **Settings → System log** reads and searches them. Compose CI checks the entries of a sign-in, a task, and a computer that keeps exiting.

Still open:

- Record where a sign-in came from. This needs a setting that names the trusted proxy, because behind one OpenBorg sees only the proxy’s address.
- Let the operator set the days kept and the size limit.
- Show the reason from the log in the workspace when a computer does not start, instead of **Starting desktop** without an end.

## Computer load

Shipped in 1.32.0: a computer nobody has used for the owner's time, 30 minutes unless changed under **Settings → Idle computers**, stops and stays off until a task or the owner needs it. Compose CI checks that an idle computer stops and stays off, that one under owner control or used within the time keeps running, and that the time counts from when control ends; the browser test checks the setting with the keyboard and on a narrow screen. Since 1.24.0 computers stop when OpenBorg stops, restart by themselves only when their desktop fails, and carry their installation and agent on their containers and volumes. Shipped in 1.20.0: the workspace shows a running computer’s processor and memory use against its limit and says when a computer started again by itself and why. **Settings → System load** lists the running computers and OpenBorg’s own services. `OPENBORG_COMPUTER_MEMORY_MB` and `OPENBORG_COMPUTER_CPUS` set what every computer gets. Compose CI checks the figures, the notice, and that a new limit reaches a computer that exists without replacing it. The browser test fills a computer’s memory with a program that keeps using it and checks the warning in both views and the single log entry. A live check with `claude-sonnet-4-6` on a disposable installation passed all three cases: the model called `read_system_load` to say which computers run, read its byte figures as bytes, and said correctly that no computer was almost full.

Still open:

- Keep processor and memory use over time, so that a slow hour can be looked at afterwards. 1.20.0 shows the use of the moment and writes `computer.memory` to the system log when a computer is almost full.
- Decide whether a computer should get more than 1,536 MB by default. Two tabs of one large site filled it on the test machine. More memory for each computer lowers how many run on a small host. Since 1.21.0 the owner gives the agents that need it more, so the default can stay small. Live check: `claude-sonnet-4-6` set 3,072 MB and went back to the default over MCP, 5 of 5 with the load questions.
- Let one agent’s computer have its own processors. 1.21.0 lets the owner choose one agent’s memory in **Agent settings → Computer memory** and over MCP. Processors still apply to every computer.
- Show swap. A computer at its memory limit swaps before it runs out, and the figures do not say so.
- Start a stopped computer when the owner sends a task from the workspace, as routines and messages from Slack, MCP and other agents do. Since 1.32.0 idle computers stop, so the owner chooses **Start** more often.
- Start a computer only when Docker has the memory for it, and start several one after another. A Docker virtual machine smaller than the computers that run at once ends their browsers, and they keep starting again.

## Architecture follow-ups

The [architecture](ARCHITECTURE.md) describes four behaviors that the current release handles more simply.

- Move run status, tool activity, and the working indicator onto the event stream. Reply text streams today, and the workspace polls saved run state for the rest.
- Cap concurrent desktop and terminal streams. The gateway bounds their message size and buffered data today, and only the reply stream is limited per session.
- Allow a model override for a single task. Each run uses its agent’s provider and model today.
- Store computer leases durably before running more than one runtime manager. Leases live in the manager’s memory today.

## Later — Voice conversations

Add continuous full-duplex voice conversations in desktop web, mobile web, and the native desktop apps. Let users speak and listen concurrently, interrupt a spoken reply naturally, and switch back to typing. The owner can choose a voice for each agent from multiple masculine and feminine variations. Keep voice transcripts in the agent’s conversation and provide clear controls for microphone use and audio retention.

## Stretch goal — Sites behind a human check

Many sites, job boards among them, put a human check such as Cloudflare Turnstile in front of their pages, and it stops an agent’s browser. The owner can take over the agent’s desktop and complete the check by hand. Whether the site then lets the agent continue has not been verified.

Stretch goal: let agents get work done on these sites. Start by having the agent recognize a human check, stop instead of retrying, and ask the owner to take over, then continue in the same browser profile once the check has passed. Record which sites and checks still block the agent after that.
