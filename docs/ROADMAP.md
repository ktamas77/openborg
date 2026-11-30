# Implementation roadmap

The first vertical slice is available through Docker Compose. The checklist below tracks remaining verification and the path to the full MVP.

## 1. Remote computer

1. Stand up Compose with the web/API, runtime manager and PostgreSQL. Add single-owner bootstrap login, migrations, health checks and session authentication. Use the same images for local and VPS deployments.
2. Add create, start, stop, restart, readiness, and recovery for one worker per agent. Build the Debian/XFCE image and mount persistent home, workspace, and profile volumes. Add an interactive xterm.js PTY over a gated WebSocket.
3. Start headed Chromium and display the desktop through noVNC. Implement selectable desktop resolution, screenshot capture, observation and input leases. Keep guest ports private.
4. Provide official ChatGPT and Claude in Chrome install links inside the agent browser. Verify installation and account authorization on vendor-supported browser builds before offering a preconfigured add-on image.

**Acceptance:** On local Docker and a fresh Linux VPS, create a computer, use the desktop and terminal, create a file and sign in to a controlled website, and verify both survive stop, restart and host reboot. Reject unauthenticated streams and unexpected WebSocket origins. Exercise the image on Linux amd64 and Docker Desktop arm64, including Chromium sandbox behavior. CI covers live viewing, takeover, terminal commands, passkey sign-in with single-use challenges, and isolated workspaces in Chromium. The Compose checks verify browser sessions survive restarts and remain isolated between agents. CI also drives a guest browser through the touch keyboard in phone-sized Chromium and WebKit viewports. The 1.0 rehearsals below cover Safari on a physical iPhone and Chrome on a physical Android phone. Record connection time, input-to-frame latency, CPU and memory with one and two viewers on the pilot host. Start with a provisional p95 input-to-frame target of 250 ms at 80 ms round-trip network latency for routine browser and terminal interactions. Compare Selkies on the same workload if noVNC misses the target.

The Compose smoke test verifies that private takeover disconnects existing viewers, rejects new viewers, and permits watching again after release. A released control lease cannot reconnect.

## 2. Claude vertical slice

1. The first slice uses the direct Anthropic Messages API with a fixed tool list and no provider key inside the guest. Keep the Agent SDK as an adapter candidate and evaluate its native tool isolation before adding it.
2. Wire persistent conversations and runs, live events, history, bounded worker tools and cancellation. Add navigation and page inspection against the selected profile. Expose desktop screenshots, pointer coordinates, clicks, typing and key combinations so the agent can drive visible applications across the full desktop.
3. Exercise takeover during an active run and resume with a new turn from durable history. Extend the workspace file and artifact views in Phase 3.

**Acceptance:** Create an agent → launch its remote computer → watch its desktop → ask Claude to open a controlled website and save a factual result to the workspace → observe Chromium and verify the result in the desktop, run history, and filesystem. Have Claude operate an XFCE application through desktop input and verify its visible state change. Repeat with the browser tab closed and reconnect to the live or completed run. CI exercises the real worker and application using a local protocol-compatible Claude fixture and test site. A live-provider smoke run requires an operator-supplied Anthropic API key.

## 3. Multiple agents, profiles, and vault

1. Named profiles, safe profile switching, manual run bindings, and top-level file transfers are implemented. Automations bind to a profile explicitly. Expand per-agent settings and permissions, persistent memory, and workspace directory navigation.
2. Anthropic, OpenAI, xAI, Gemini, OpenRouter, and operator-configured OpenAI-compatible Responses endpoints are implemented. The model picker uses refreshed provider catalogs. Concurrent Claude and OpenAI runs passed on separate worker computers. Verify OpenRouter and Ollama model compatibility.
3. Profile → Billing records provider-reported tokens per call and shows per-agent and installation totals, filters, run detail, and estimated costs. Extend cancellation and retry accounting tests as durable retries are added. Add optional daily, weekly, and monthly spending limits in Profile → Billing, independently for each agent and for the whole installation. Allow limits to be turned off, show remaining budget and reset time, and account for concurrent runs and providers with unavailable pricing.
4. Encrypted storage, grants, revocation, and audit trails are implemented. Doppler and OpenBao references work for GitHub, Slack, DigitalOcean, Cloudflare, and New Relic. Selected Google connectors use operator-supplied OAuth credentials. Extend brokering to model-provider keys, website logins, SSH and environment variables, and add managed key and bootstrap-token rotation.

**Acceptance:** Two live agents using different model providers have distinct browser state and workspaces, even against the same origin. Switching named profiles within an agent preserves both sessions. Changing or revoking a grant affects the next request. An injected web instruction cannot grant access to credentials or another agent's browser.

## 4. Automations

1. Manual, cron, one-time, and authenticated webhook triggers are implemented. Schedules use durable occurrence keys, an IANA time zone and a missed-run policy.
2. Desktop preparation retries, failure history, a run condition, pause/resume and cancellation are implemented. Slack notifications use a durable outbox. Add more delivery targets as needed.
3. Compose CI verifies a scheduled occurrence across API, dispatcher, and database restarts. It also kills the dispatcher during a Slack send, checks that the agent computer stops, and verifies that reviewing the result does not resend it. Repeat these checks across a full reboot on a fresh VPS and extend them to approved writes as connectors add them.
4. The [first-class connectors](ARCHITECTURE.md#vault-connectors-and-mcp) provide scoped reads for GitHub, Slack, DigitalOcean, Cloudflare, New Relic, and Google. The web workspace supports Google OAuth consent with the operator's configured client. Verify the setup against live accounts and expand reads. Agent-authored Slack messages support an exact, single-use owner approval. Sheets updates use the same approval and review lifecycle. Extend this pattern to email and calendar writes. Add Cloudflare traffic analytics. Remote MCP tools use per-tool grants and reviewed contracts. Add sandboxed stdio and OAuth support.

**Acceptance:** Schedule recurring work in a named browser profile, close the browser, and return to the result and its notification. Restart the host across a scheduled occurrence and verify recovery, profile continuity, and duplicate prevention. Compose CI verifies a scheduled workflow that reads a spreadsheet range, updates the approved values, and sends a separately approved Slack summary. The live release rehearsal repeated this against a dedicated test spreadsheet and private Slack channel. Use the opt-in live release check for concurrent Claude and OpenAI runs and external vault verification. Verify each connector’s scope and revocation and test custom MCP grant enforcement with a controlled server.

## 5. Release and production readiness

- Compose install and single-command Droplet and EC2 provisioning are implemented. CI rehearses upgrades from an earlier published commit and backup-based rollback. The release rehearsals below verified provisioning, repeat deployment, and host reboot on fresh Droplet and EC2 instances. Cloudflare Tunnel and private Tailscale Serve ingress are available with Compose.
- Pilot managed deployments against the same isolation acceptance checks. App Platform needs a remote worker VM and persistent database. An ECS Fargate worker pilot needs sandboxed Chromium under the supported task options and per-agent EFS paths. A native Cloudflare pilot needs browser and workspace recovery across both container sleep and replacement. [App Platform limits](https://docs.digitalocean.com/products/app-platform/details/limits/) · [Fargate task limits](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html) · [Cloudflare Container lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)
- Keep the current Electron desktop client for macOS, Linux, and Windows. The web workspace links to the latest published installers. The native Linux test verifies desktop and terminal reconnect after a dropped connection. Desktop package CI opens the workspace and signs in against a test server using the generated macOS DMG on both architectures and the installed Windows package. It also rehearses Linux detached signing and Windows Authenticode on installer copies with temporary keys, then checks that both platforms reject modified bytes. Verify scaling and reconnect on each platform and with remote servers. Stable releases include notarized macOS installers, a Linux package with a detached signature, and an unsigned Windows installer that passes install and launch checks. The hosted signing rehearsals passed for macOS and Linux. Tauri is an optional later migration once it passes the desktop [compatibility checks](ARCHITECTURE.md#desktop-clients).
- Exercise XFS project quotas on the supported Linux host. The OpenBao check uses a disposable TLS server and a read-only KV token, and checks that rotation takes effect on the next read. Compose CI checks quota behavior on a temporary filesystem and probes direct reachability from a worker to a peer and the API. It also checks provider-key redaction across streamed chunks and the omission of unapproved resource IDs in Vault audits. The 1.0 VPS rehearsal below verifies quota enforcement while a second worker remains available. Sustained load testing with concurrent workers and standardized latency and resource measurements on a VPS remain open. Compose CI records an emergency stop with the runtime manager offline, restarts the API, and checks the recovered stop against the Docker guest and a second agent.
- Base, database, and ingress images use pinned digests. The release rehearsal checks a native Linux ARM64 install, sandboxed Chromium, and migrations during an upgrade from 0.20.0. Keep dependency and image attribution current. Document HTTPS, health checks, structured logs, backup/restore, upgrades and rollback. CI exercises backup and restore of the database and agent volumes, then uses the restored browser login, workspace file, and OAuth credential. The cloud rehearsals below also checked restore with the original vault key.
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

Owners can issue a revocable Streamable HTTP key for one agent, selected agents, or all agents, including future agents. A key can list its agents and read their recent conversations. Additional permissions enable chat, rename, and cancellation of conversation runs. Tasks continue after disconnect, and retried submissions reuse the original run. The web workspace remains the place for manual takeover and credential management. [MCP setup](DEPLOYMENT.md#connect-an-mcp-client-to-openborg)

- Add paginated conversation and run history with links to the corresponding web workspace.
- Add separate grants for starting, stopping, and restarting computers and for pausing and resuming queued work and schedules.
- Add creation from owner-approved templates with its own grant and resource limits.
- Add OAuth for clients that need browser-based authorization. Keep bearer keys usable over a private Tailscale route.

**Acceptance:** Create an isolated agent from a granted template, delegate a task, disconnect, and read the result on reconnect. Exercise pause, resume, and cancellation. Verify that retries create one run, cross-agent access is denied, and revoking a key blocks its next call.

## Slack workspace administration

Register one or more Slack workspaces in global Settings. Keep the bot token and signing secret in the encrypted vault. Verify the Slack team ID from the bot token and bind the webhook to that installation. The per-agent Slack settings let the owner choose one registered workspace, one allowed channel, and which members can invoke and stop that agent. Show readable channel names when the installation has permission to list them. Scope thread history, native status, reactions, and attachments to the selected installation and channel. Keep outbound workspace file shares behind approval.

## One timeline per agent

Web, mobile web, and desktop use the same agent timeline. The timeline includes Slack tasks and replies, and scoped MCP clients can read recent conversation runs. Extend Slack and MCP to resume the full shared timeline across clients. Keep the timeline durable and ordered by server events, with explicit source attribution, reconnection cursors, and idempotent Slack deliveries. Show the channel audience before connecting it and require a separate owner decision about publishing existing history. Keep connection credentials, approval details, and diagnostic logs outside the timeline. Verify that a task started from any client appears on the others and can be continued or stopped without submitting it twice.

## Agent Activity

The agent list shows which agents are working with a subtle avatar animation. Reduced-motion settings use a static indicator.

The Activity tab sits alongside the live computer and terminal. It shows the selected agent’s routines, next run, pause and resume controls, and recent execution results. One-time and daily scheduling use the existing scheduler and its time zone handling.

An agent can propose a routine from a conversation. The owner reviews the task, browser profile, and schedule before enabling it. Approval and routine management are available with the agent’s desktop stopped. Chat scheduling lets an agent find and propose edits to its own routines, including a one-off date, a recurring schedule, weekday or weekend timing, renaming, task changes, and pause or resume. The owner reviews each proposal.

Activity lists recent pull requests linked to the agent’s runs. GitHub verifies the open, closed, or merged status at link time and on owner refresh, through the same scoped repository grant.

## Desktop app updates

Set up Windows Public Trust signing when project adoption or a sponsor justifies the cost.

Add native desktop passkey sign-in once the signed apps can use platform authenticators on owner-supplied server URLs. Verify macOS Touch ID with the required signing entitlement and provisioning profile, Windows Hello on Windows, and the available authenticators on Linux. Browser passkeys are available in 1.0.

Have the installed macOS, Windows, and Linux clients check for newer compatible versions from official OpenBorg releases. Show the version and release notes when an update is available. Download and install it only when the user chooses **Update**, then ask before restarting the app.

Verify publisher signatures and package integrity before installation. Use the platform's update mechanism, including package-manager approval for Linux packages where required. Keep saved server addresses and sessions and let remote agents continue running during the update.

**Acceptance:** Start from a prior release on each supported platform. Verify that the app detects a newer compatible version, waits for user approval, and updates successfully. Exercise interrupted downloads and invalid packages and confirm that the current app remains usable.

## Native iOS and Android apps

Build native clients for iOS and Android. Start with workspace sign-in, the shared agent timeline, live Linux desktop viewing, touch takeover, the soft keyboard, and reconnect. Verify both apps on physical devices. Add mobile notifications and voice once the core client flows are stable.

## Server addresses across clients

Keep every web and app client usable with an owner-supplied OpenBorg URL. Support localhost for local Docker and HTTPS for remote self-hosted servers, including private Tailscale addresses. Desktop and native mobile clients should retain a small list of recently used servers and keep sign-in state separate by origin. Later, let the same clients connect to an owner’s managed instance on `openborg.cloud`. Self-hosted sign-in and remote control must work without a managed account.

## Per-agent workspace sync and backups

- **Sync selected files.** Let the owner connect an existing private GitHub or Gitea repository or create one from the agent’s workspace settings. Pick files or folders explicitly, preview the first sync, and broker the narrow repository grant. Check that the destination is still private before sending files. Keep browser profiles, credentials, and raw run history outside this sync.
- **Back up the whole agent.** Evaluate restic for encrypted, versioned snapshots to an owner-controlled S3-compatible bucket or SFTP server. Capture the agent’s persistent home and workspace together with its configuration, timeline, and automation records. Keep the snapshot key separate, re-grant vault access after restore, and verify an isolated restore on a fresh host. [restic design](https://github.com/restic/restic/blob/master/doc/design.rst)

## Installation-wide disaster recovery

Extend the existing database-and-volume backup with scheduled encrypted off-site copies, retention, and restore verification. Restore the global database and required agent volumes together on a fresh host. Keep the original vault key and deployment secrets separately in an owner-controlled recovery store and verify that saved passkeys still work at the original sign-in origin. Version deployment manifests and secret-free configuration templates in a private GitHub or Gitea repository.

## Transactional email

Add agent email sends through SepiaSend and Resend. Verify their shared send contract, then use one connector flow with provider-specific endpoints and vault credentials. Preview the exact recipients, sender, message, and attachments for approval. Retain a delivery receipt and use idempotency keys where supported. Both providers expose MCP as an optional integration path. Grant only the required tool and sending permissions. [SepiaSend MCP](https://sepiasend.com/mcp-server) · [Resend MCP](https://resend.com/docs/mcp-server) · [Resend send API](https://resend.com/docs/api-reference/emails/send-email)

## Coordinating and organizing agents

The first teamwork release will use explicit directed grants and bounded delegation through the existing run queue. The coordinator designation identifies an agent in the workspace. An owner chooses its outbound grants.

- Let agents send messages and delegate tasks to other agents through explicit owner grants. Keep sender attribution, task status, and limits on delegation depth and concurrency.
- Let the owner designate a coordinating agent, choose which agents it can direct, and change or remove that designation. Coordination uses the same grants, audit trail, and approval rules as direct tasks.
- Let the owner create and reorder named agent sections in the web sidebar, such as Marketing, Coding, and Jobs. Sections organize the workspace without changing permissions.

## Later — Voice conversations

Add continuous full-duplex voice conversations in desktop web, mobile web, and the native desktop apps. Let users speak and listen concurrently, interrupt a spoken reply naturally, and switch back to typing. The owner can choose a voice for each agent from multiple masculine and feminine variations. Keep voice transcripts in the agent’s conversation and provide clear controls for microphone use and audio retention.
