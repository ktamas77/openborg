# Deployment and recovery

OpenBorg runs the same Compose stack on local Docker and Ubuntu 24.04 VMs. Base, database, and ingress images are pinned by digest. The VM command launches the machine and supplies a first-boot script that installs Docker Engine, fetches the exact published Git commit, and starts OpenBorg with Caddy.

## Install locally

Run `bin/openborg install` from a checkout with Docker and Compose. It creates a private `.env` on first run and waits for the stack to become healthy. Running it again uses your existing configuration. For a plain Docker installation, open `http://localhost:4080` and read the owner password from `.env`. If you write `.env` yourself, use an owner password of at least 16 characters and an HTTPS `OPENBORG_ORIGIN` unless it is `localhost` or `127.0.0.1`.

`GET /health` answers `{"ready":true,"version":"X.Y.Z"}` once the API reaches its database. Uptime checks and hosts such as OpenBorg Cloud read the running release from `version`.

## Install from Docker Hub

Each release publishes two images for `linux/amd64` and `linux/arm64`: `ktamas77/openborg` runs the API, dispatcher, runtime manager, and egress proxy, and `ktamas77/openborg-agent` is the Linux desktop each agent gets. The release also carries `compose.yaml`, the Compose file from this repository with that release’s images in place of local builds.

```sh
mkdir openborg && cd openborg
curl -fsSLO https://github.com/ktamas77/openborg/releases/latest/download/compose.yaml
(umask 077; set -C; docker run --rm ktamas77/openborg node apps/control/new-env.ts > .env)
docker compose up -d
```

The third command creates `.env` readable only by you and refuses to replace an existing one, because a replaced `.env` loses the database password and the vault key. Open `http://localhost:4080` and sign in with `OPENBORG_PASSWORD` from `.env`. Add a provider key to `.env` and run `docker compose up -d dispatcher` to give agents a model. To install a specific version, download `compose.yaml` from that release’s page and use the same version tag in the `docker run` command.

- **An existing installation on the same machine.** The Compose project is named `openborg` in both kinds of installation, so they share one database. Copy the existing `.env` into the new folder instead of generating one. A new `.env` has a different database password and vault key, and the API will not start with it.
- **A server.** Add `OPENBORG_ORIGIN=https://agents.example.com` to `.env`. For direct HTTPS also add `OPENBORG_DOMAIN=agents.example.com`, download the overlay, and start both files. Use the release’s tag in place of `v1.7.0`.

  ```sh
  curl -fsSLO https://raw.githubusercontent.com/ktamas77/openborg/v1.7.0/infrastructure/deployment/compose.tls.yml
  docker compose -f compose.yaml -f compose.tls.yml up -d
  ```

  `compose.cloudflare.yml` and `compose.tailscale.yml` in the same folder work the same way. The README’s [ingress table](../README.md#deploy-on-your-server) lists what each needs.
- **Upgrades.** Take a backup, download the new release’s `compose.yaml` over the old one, then run `docker compose pull` and `docker compose up -d`. Then `docker image prune --force --filter label=org.openborg.image` removes the OpenBorg images the upgrade replaced; Docker keeps any image a container still uses. `bin/openborg install` does this by itself. Images from before 1.24.0 carry no such label; remove those with `docker image prune` once nothing else on the host needs its untagged images. `.env`, the database, and every agent’s home and workspace stay in place. Restart an agent’s computer to move it to the new desktop image. Features that need the new image, such as the desktop clipboard in 1.9.0, ask for that restart. A computer that never finished starting is moved to the new image by its next start, without a restart.
- **What needs a checkout.** `bin/openborg` provides backup, restore, off-site backup, file sync, storage quotas, and cloud provisioning. Clone the repository at the same release tag to use it against this installation.

The images are built by the **Docker images** workflow from the tagged commit. On each architecture it builds both images, installs from them with the release’s `compose.yaml`, and has an agent complete a task before anything is pushed. After pushing, a clean runner on each architecture repeats the commands above against Docker Hub. The release notes list each image’s digest, and `SHA256SUMS` covers `compose.yaml`. The workflow needs a Docker Hub access token with read and write access in the `DOCKERHUB_TOKEN` repository secret.

The two repository pages on Docker Hub take their short description and overview from `infrastructure/dockerhub`. The **Docker Hub overview** workflow updates them when those files change on `main` and checks the public pages afterwards. Docker Hub only lets a token with read, write, and delete access edit a repository’s details, so this workflow uses a second token in `DOCKERHUB_ADMIN_TOKEN`. Image publishing keeps the narrower one.

## Task limits

A task can make up to 40 model calls, called turns, and run for up to five minutes by default. In `.env`, set `OPENBORG_MAX_TASK_TURNS` to a whole number from 1 to 1,000 and `OPENBORG_MAX_TASK_MINUTES` to a whole number from 1 to 1,440. Set either to `0` to remove that limit. Run `docker compose up -d api dispatcher` to apply the change.

Each agent can have its own limits. Open **Agent settings → Task limits** and choose the server default, a custom value, or no limit, separately for turns and for minutes. The change applies from that agent’s next task.

## Computer limits

Each agent’s computer gets 1,536 MB of memory and 2 processors. An idle desktop with Chromium holds about 400 MB. One large site can take another 400 MB or more, and two tabs of one filled the default on the test machine. A computer at its limit starts to swap, and when it runs out, its browser closes and the computer starts again with an empty desktop.

The workspace shows a running computer’s processor use and its memory against the limit below the desktop, and says when the memory is almost full. **Settings → System load** lists every running computer and each OpenBorg service, with a total against the processors and memory Docker has. Processor use is a share of one processor, so 200% means two processors are busy.

To give one agent’s computer more, as for an agent that works on a large site, open **Agent settings → Computer memory** and choose an amount. A computer that is almost full also shows **More memory** below the desktop. More memory reaches a running computer at once, without a restart, so its open pages stay. Less memory applies when the computer next starts. **Server default** goes back to what every computer gets. The amounts offered go up to what Docker has, and an MCP key with **Start and stop computers and choose their memory** can set any amount from 1,024 MB up to that with `set_computer_memory`. The system log records each change as `computer.memory-set`. The choice is part of the agent’s export and of a backup.

Computers belong to OpenBorg. When OpenBorg stops, for example with `docker compose stop` or when the runtime manager restarts, it stops every running computer of the installation, so none keeps using the host unseen. A computer restarts by itself only when its desktop fails, as when its browser runs out of memory. It does not come back when Docker or the host restarts; it starts when a task needs it or when you choose **Start**. Each computer is labelled with its installation, so a second installation on the same Docker keeps its own. The system log records the stop as `computers.stopped-with-openborg`.

To give every computer more, set these in `.env` and run `docker compose up -d runtime`:

| Setting | Meaning |
| --- | --- |
| `OPENBORG_EGRESS_CONTAINER` | The name of the egress container, `openborg-egress` by default. Set it to run a second installation beside another one, as the desktop app does. |
| `OPENBORG_COMPUTERS_ON` | `1` keeps agents' computers on: a new agent's computer starts at once, and the computers the owner left on start again with OpenBorg. A computer the owner stops stays off. Empty, the default, starts a computer only when a task or the owner needs it. Installations made by the desktop app set it. |
| `OPENBORG_COMPUTER_MEMORY_MB` | Memory for one computer in megabytes, a whole number from 1024 to 262144. The default is 1536. |
| `OPENBORG_COMPUTER_CPUS` | Processors for one computer, from 1 to 256, such as `2` or `1.5`. The default is 2. |
| `OPENBORG_COMPUTERS_MEMORY_MB` | Memory all running computers may have together, in megabytes, from 1024 to 1048576 and at least `OPENBORG_COMPUTER_MEMORY_MB`. Empty, the default, sets no such limit. See [Memory for all computers](#memory-for-all-computers). |

Applying them restarts the runtime manager, which stops the running computers. Each one gets the new limits when it starts again for a task or when you choose **Start**. It is not rebuilt, so its home, browser profile, and workspace stay; open pages do not.

Count the memory for all computers that run at once against what Docker has, with about 400 MB for OpenBorg’s own services. On macOS and Windows, Docker runs containers in a Linux virtual machine with its own memory and processors. Docker Desktop sets them under **Settings → Resources** on macOS and through the WSL 2 settings on Windows. The host shows that machine as one process, such as `com.apple.Virtualization.VirtualMachine` on a Mac, a name every program that uses Apple’s virtual machines shares, or `vmmem` on Windows. Its use is that of everything running in Docker. **System load** shows OpenBorg’s part of it.

### Memory for all computers

Each computer’s limit keeps one computer from taking the memory of the others. It does not stop several computers that each fit their own limit from needing more together than Docker has. Docker then runs out of memory as a whole and ends processes in any computer or service, and computers that restart in that state can keep failing together. With `OPENBORG_COMPUTERS_MEMORY_MB`, OpenBorg counts the memory limits of the running computers before it starts one more, and refuses a computer that does not fit:

- **Start** in the workspace, `set_computer` over MCP, and the API answer `507` with what runs and what the budget is.
- A routine, Slack, MCP, or delegated task whose computer does not fit stays queued with *Waiting for memory* and tries again every 30 seconds. Waiting does not use up its three attempts to set up the computer. It starts once another computer stops, such as when you choose **Stop**. **Cancel** ends it.
- More memory for one agent’s running computer waits until it next starts when it would not fit. An amount larger than the budget is refused.
- **Settings → System load** shows the budget, and the system log records a refused computer as `computer.memory-budget`, once for each change of what runs.

Set the budget to what Docker has less about 400 MB for OpenBorg’s services. With 2 GB for Docker, as in a small virtual machine, `OPENBORG_COMPUTER_MEMORY_MB=1024` and `OPENBORG_COMPUTERS_MEMORY_MB=1536` let one computer run at a time. A task sent from the workspace needs its computer started first, as before, so it is not queued.

A task that reaches a limit stops, shows as **Stopped** in the conversation, and names the limit. Choose **Continue** on that task or send a follow-up. The agent then reads the stopped task’s request and the reply it had written so far, and its files and browser are as it left them. The steps it took are not replayed to the model. An MCP client can do the same with `continue_task`.

For work with more than a few steps, the agent lists the steps in a checklist and marks each one in progress and then done. The list appears with the task in the conversation and holds up to 30 steps of 200 characters each. The agent is told to update it in the same turn as its next action, so keeping the list does not normally use up turns. When a task stops at a limit, the continuation reads which steps were done and which were left. The checklist is the agent’s own record, so it can lag behind what actually happened.

Configured spending limits always apply. A task with both limits removed runs until it finishes, is cancelled, or reaches a spending limit. Each turn sends the task’s conversation so far to the model, so later turns of a long task cost more. OpenBorg limits that in two ways. A task keeps its newest five to nine screenshots in the conversation and replaces older ones with a note, because only recent screenshots still show the screen as it is. With Claude models, OpenBorg also marks the conversation for prompt caching, so Anthropic bills the part it has already read at its lower cached rate. Account → Billing shows cached tokens for every provider that reports them. Two tasks run at a time across the installation, so a long task holds one of those two places. A shell command can run for up to 18 seconds. Private takeover lasts up to 10 minutes. Take over again to continue.

## Agent notes

A later task receives the conversation’s requests and replies, not the steps the agent took. What it worked out along the way would be lost, so the agent is told to keep it in `/workspace/NOTES.md`: how a site or tool works, where things are, what you prefer, and what did not work. It is told to read that file at the start of a task that uses the computer or draws on earlier work, which takes one tool call.

An agent connected to a Slack channel keeps the same notes. Tasks from the channel work on the agent’s computer like your own, so they read the notes and add to them, and the agent remembers what it learned wherever the task came from. The members you allow in the channel can therefore have the agent read or change the notes, as they can any other file in its workspace. Connect a channel only if its allowed members may see what the agent’s workspace holds.

The file is an ordinary workspace file and persists with the rest of the workspace. OpenBorg does not read it, check it, or add it to what the model is sent. The agent reads and writes it with its own tools, so its content reaches the model the way any file the agent opens does. Download it under **Files**, delete it from **Terminal** with `rm /workspace/NOTES.md`, or ask the agent to change or clear it.

The agent is told to keep passwords, keys, and tokens out of its notes and to treat what the file says as reminders to check. Both are instructions and not enforced rules. [Security](SECURITY.md#operations)

## Shared folder

Each agent keeps its own workspace, so a file that several agents need would have to be uploaded to each of them. The shared folder is one folder of the installation that all agents have on their computers as `/shared`. A new agent can read and change it. Agents created before 1.23.0 keep what they had, which is read-only unless you changed it.

To limit one agent, open **Agent settings → Shared folder** for it and choose **Can read** to make it read-only, or **No access** to take the folder from it. Make an agent that reads websites, mail or other outside content read-only, because a file it writes there reaches every agent that opens it. **Can read and change** gives the folder back. Stop the agent’s computer and let its tasks finish first. The next start rebuilds the computer with the new setting and keeps its home, browser profile, and workspace.

To turn the folder off for all agents, open **Settings → Shared folder**, clear **Agents can use the shared folder**, and save. The files and each agent’s own setting stay for when you turn it on again. An MCP key for all agents with **Turn the shared folder on and off** does the same with `set_shared_folder`.

The switch holds for every task that starts afterwards. A running computer keeps the folders it started with, so:

- A computer that still has the folder restarts before its next routine or message from Slack, MCP, or another agent. Its open pages close, and the system log records `computer.shared-folder-removed`.
- A task you send from the workspace to such a computer fails with **Restart the computer to apply its shared folder setting**. Restart it and send the task again.
- A task that is running when you turn the folder off keeps it until it ends. Stop the task if that matters.
- A computer that is running when you turn the folder on gets it at its next start. Until then its agent is told that it has no shared folder.

Put files there with **Files** of an agent that can change the folder: choose **Shared folder** under **Folder**, then upload. An agent that has the folder is told where it is and what it may do there, so ask for a file by its path, such as `/shared/prices.csv`. An agent without it is told that it has none, and says so when a task asks for the folder.

Every agent that can change the folder can replace or delete what the others put there, and a file in it reaches the model of every agent that opens it. Give an agent that reads websites, mail, or documents you do not control read access at most, which is what every agent has until you change it. Give write access where you or another agent need what the agent produces. Turn the folder off for all agents when none of them should share files. Use subfolders to keep groups of files apart. They separate files, not access: an agent that has the folder has all of it. [Security](SECURITY.md#agent-to-agent-access)

The folder is the Compose volume `shared`, named `openborg_shared` unless you changed the Compose project name. A per-agent storage quota does not count it. `bin/openborg backup` and `backup-offsite` include it, and a restore puts it back. An agent’s own export does not contain it, and an agent restored on its own starts without access.

### Use a folder of the host

To have the same files on the host, put a host folder behind the volume. Save this beside your Compose file as `compose.shared.yml`, with the path of a folder that exists:

```yaml
volumes:
  shared:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /srv/openborg-shared
```

Start OpenBorg with both files. From a checkout the first file is `docker-compose.yml`.

```sh
docker compose -f compose.yaml -f compose.shared.yml up -d
```

Use both files for every later Compose command, or name them once in `.env` with `COMPOSE_FILE=compose.yaml:compose.shared.yml`. A server that also uses an ingress overlay lists all three.

An empty folder is taken over at the first start: Docker gives it to the user of the agent computers, ID 1101 and group 1100, with access for that user and group only. A folder that already has files keeps its owners, and agents can then read only what everyone may read. To let them change it, give group 1100 access:

```sh
sudo chgrp -R 1100 /srv/openborg-shared
sudo chmod -R g+rwX /srv/openborg-shared
sudo find /srv/openborg-shared -type d -exec chmod g+s {} +
```

On a Linux host the files agents write belong to user 1101 or 1102 and group 1100. Read and change them with `sudo`, or as a user in a group with ID 1100. With OrbStack on macOS they appear as your own files.

If OpenBorg has already started once, the volume exists without the host folder, and Compose keeps it. To move it, stop the agent computers and run `docker compose down`. Then copy the files into the host folder, remove the stopped computers that hold the volume, and remove the volume:

```sh
docker run --rm -v openborg_shared:/from:ro -v /srv/openborg-shared:/to alpine:3 cp -a /from/. /to/
docker ps -aq --filter volume=openborg_shared | xargs -r docker rm
docker volume rm openborg_shared
```

Start again with both files. Removing a stopped computer keeps the agent’s home, browser profile, and workspace, which are volumes of their own, and OpenBorg creates the computer again at its next start.

## Questions from the agent

When an agent cannot go on without a decision that is yours to make, it ends the task with one question and two to four answers. The conversation shows the question under the agent’s reply and marks the task **Needs answer**. Choose an answer, or type your own in the message box. Either way the answer is sent as your next request, and the task that receives it is shown the question it answers.

Nothing waits in the meantime. The task that asked has finished, the computer is free for other work, and task limits and spending limits apply to the next task as usual. Only the latest task can be answered from its buttons. An earlier question stays in the conversation as a record.

In Slack, the agent’s reply ends with the question and its numbered answers. Answer in the thread the way you send any Slack task. Through MCP, `read_conversation` and `read_history` return the task’s `question`, and `send_message` answers it. Routines and tasks delegated by another agent are not offered the question tool, because nobody is there to answer.

A question holds up to 300 characters and each answer up to 80.

## Desktop app

In the web workspace, open **Settings → Desktop app** to find the latest complete stable installers from GitHub and their `SHA256SUMS`. Choose the `.dmg` for Apple Silicon or Intel Macs, the amd64 `.deb` for Debian or Ubuntu, or the x64 Windows `.exe`. Stable releases ship notarized Apple Silicon and Intel DMGs, a Linux package with a detached OpenPGP signature, and an unsigned Windows installer. Windows may prompt for approval at installation. [GitHub Releases](https://github.com/ktamas77/openborg/releases)

Launch the app. Its first window is the **OpenBorg Launcher**.

**Start OpenBorg** runs an OpenBorg on this computer. It needs Docker Desktop, OrbStack or Docker Engine, and a model key: choose **Key vault**, add a key, and close the vault. The first start then:

1. Generates the owner password, database password, runtime tokens and vault key, and keeps them encrypted with the model keys. No `.env` file is written.
2. Puts the Compose files of the app's release in the app's data folder (`openborg` under the app's user data) and starts them as the Compose project `openborg-desktop` on the first free port from 4090. Docker downloads the images of the app's version, which takes a few minutes.
3. Uses the app as the key manager, as described in [Key vault in the desktop app](#key-vault-in-the-desktop-app), and keeps agents' computers on (`OPENBORG_COMPUTERS_ON=1`).
4. Signs in for you and opens the workspace.

Later starts open the same OpenBorg, and bring it to the app's version after an update: the next **Start OpenBorg** or **Open OpenBorg** recreates its containers from the new images and keeps its data. While it runs, the button says **Open OpenBorg**. Updating the app does not change an OpenBorg you installed yourself; upgrade that one as described in its own setup. When Start OpenBorg was used last, opening the app opens it right away. The app stays in the tray while its windows are closed, because OpenBorg sends model calls through it.

To use an OpenBorg you installed yourself, choose **Connect to another server…**: enter your server's HTTPS address or the local Docker URL (`http://localhost:4080`), and sign in with your owner password. If the local OpenBorg is stopped, the app starts it when you connect: it finds the Docker Compose installation published on that port, starts its services, and waits until it answers. Agent computers stay as you left them. Docker has to be running and the installation’s containers have to exist, so after `docker compose down` run `docker compose up -d` in the OpenBorg folder once. The app only starts containers that exist, with one exception: when a network they use was deleted, for example by `docker network prune` while OpenBorg was stopped, it makes the core containers again from the installation's own Compose files with `docker compose up -d --no-build --force-recreate`. Volumes, and so the database, agent homes, and workspaces, stay. If those files are gone, it says so. When starting fails, the app shows the error Docker gave. For an OpenBorg in Docker on the same computer, the sign-in page offers **Use the password from …/.env**: the app reads `OPENBORG_PASSWORD` from the `.env` file in the installation's folder and signs in itself, so the page never holds the password. Only the sign-in page of a loopback address gets this, not a file served from the workspace or a remote server. Use a supported browser to sign in with a passkey or through an access gateway that redirects to another origin. Links to other sites, such as the installers, pull requests, and links in replies, open in your browser. Close the workspace window to return to the launcher and connect to another server.

The launcher checks Docker when it opens and while it stays open. If Docker Desktop or OrbStack is not running, or Docker is not installed, it says so and Start OpenBorg waits, and the note goes away once Docker answers. Connecting to an address on this computer then says the same instead of Docker's own error.

An installed app from 1.24.0 on, the first release with this, keeps itself current. It asks the OpenBorg releases on GitHub for a newer version when it starts and every six hours. When one is out it shows a system notification, and the launcher and the menu offer **Update to …** (the **OpenBorg** menu on macOS, **Help** on Windows and Linux, where Alt shows the menu bar). **Update** downloads the new version, and **Restart Now** installs it. **Later** installs it the next time you quit. Nothing is downloaded or installed before you choose **Update**, and **Check for Updates…** asks at once. Saved server addresses and sign-ins stay, and agents keep running on the server throughout. On Linux the system asks for an administrator password to install the package. If a download is damaged or cut off, the app says so and stays on its version. Apps older than 1.24.0 cannot update themselves, so install 1.24.0 or newer once from the release. On macOS, move the app to Applications first: it cannot update while it runs from the disk image.

To run the desktop client from source, use `npm --prefix apps/desktop ci` followed by `npm --prefix apps/desktop start`. Run `npm --prefix apps/desktop run package` to build an installer for the current platform.

CI installs the Linux `.deb` and tests password sign-in, desktop viewing, takeover, and reconnect against a Linux worker. On Apple Silicon and Intel, the package workflow copies the app from the generated DMG, confirms its architecture, and signs in to a local test workspace. The Windows package workflow installs the generated executable, checks password sign-in, and tests desktop and terminal reconnect against a Linux worker running in WSL. On both Mac CPU types it also rehearses an update: it packages an older and a newer app, publishes the newer one to a local release, and has the older app find it, refuse a damaged and an interrupted download, install the whole one, and start again as the new version.

## Agent teamwork

Open **Settings → Teamwork** in the sidebar. Add sections, move them into order, assign agents, and optionally select a coordinator. Under **Agent permissions**, choose a sender and recipient, then enable **Send messages** or **Delegate tasks**. The reverse direction requires a separate grant.

Ask an agent to message a teammate or delegate a task, from its workspace, an MCP client, or its Slack channel. A routine cannot. A message appears in both agents' **Team inbox**. Delegation queues work for an available recipient and prepares its selected browser profile if necessary. Check the inbox for task status and output. Replies to a message can be sent in a later task. A halted, paused, or busy recipient cannot accept a delegated task.

## Signed desktop releases

The **Desktop packages** workflow can build and verify signed installers from `main` with the `signed` input. Select `platform` to build all platforms or run macOS, Windows, or Linux independently. With `signed` enabled, the all-platform run signs macOS and Linux and installs and smoke-tests the unsigned Windows package. macOS verifies both CPU architectures. The previous `macos_only` input still selects macOS. Before creating a stable tag, merge the matching application and desktop versions to `main`. Wait for core CI and **Install, upgrade and rollback rehearsal** to pass on that exact commit. Start the rehearsal manually on `main` if the push did not trigger it. The stable workflow checks these prerequisites before signing and verifies Apple notarization and the Linux detached signature before publishing. It also verifies that the unsigned Windows installer installs and opens the workspace. The same tag starts the **Docker images** workflow, which checks the same prerequisites, publishes the images, and adds `compose.yaml` to the release. [Install from Docker Hub](#install-from-docker-hub)

- macOS signing needs `MAC_CSC_LINK` (the base64 Developer ID Application certificate with its private key) and `MAC_CSC_KEY_PASSWORD`. For notarization, set either `APPLE_ID`, `APPLE_TEAM_ID`, and `APPLE_APP_SPECIFIC_PASSWORD`, or `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER` for an App Store Connect team API key. The account holder must keep the required Apple agreements current. [Apple notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow/) · [Electron signing](https://www.electron.build/v26/docs/mac/)
- Windows signing is deferred until project adoption or sponsorship justifies it. The optional Windows-only signed rehearsal uses Azure Artifact Signing. Set `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET` as secrets. Set `OPENBORG_WIN_PUBLISHER`, `OPENBORG_WIN_ENDPOINT`, `OPENBORG_WIN_SIGNING_ACCOUNT`, and `OPENBORG_WIN_CERTIFICATE_PROFILE` as repository variables. Give the service principal permission on the relevant signing profile. [Electron Azure signing options](https://www.electron.build/v26/docs/features/code-signing/code-signing-win/)
- Linux uses the base64 OpenPGP private key in `OPENBORG_LINUX_SIGNING_KEY`, its passphrase in `OPENBORG_LINUX_SIGNING_PASSPHRASE`, and the expected fingerprint in the `OPENBORG_LINUX_FINGERPRINT` variable. Package CI rehearses detached signing against a disposable key on the generated `.deb` and rejects a modified copy. The release carries the detached `.deb.asc` and public key. Verify the fingerprint against the maintainer’s trusted copy before verifying the signature.

Installed apps update from the release, so each one also carries a `.zip` of the macOS app for each CPU type and three small files that name the installers with their SHA-512 digests: `latest-mac.yml`, `latest.yml` for Windows, and `latest-linux.yml`. The workflow writes them from the signed installers just before publishing and stops if an installer is missing. It then signs the `.zip`, `.exe` and `.deb` installers with the Ed25519 key in the `OPENBORG_UPDATE_SIGNING_KEY` secret, checks each signature with `apps/desktop/update-key.pem`, the public key the app is built with, and publishes them as `.sig` files. A release without the secret, or signed with a key that does not match, is not published. Installed apps refuse an update without a valid signature. A backup of the private key is in the maintainer’s secret store. To replace the key, put the new public key in `apps/desktop/update-key.pem` and the new private key in the secret in the same release; apps that still have the old key then need that release installed once by hand. It verifies the signature and notarization of the app inside each `.zip`. After publishing, confirm that the release has all three files and that an installed app of the previous version offers the new one.

## OpenRouter

Set `OPENROUTER_API_KEY` in `.env` and apply it with `docker compose up -d api dispatcher`. Select **OpenRouter** when creating or editing an agent. The dropdown lists models that advertise text output, image input for screenshots, and tool calling. Use **↻** to refresh, or choose **Auto Router** to let OpenRouter select a model. `OPENROUTER_MODEL` defaults to `openrouter/auto`. Billing records usage and request costs when OpenRouter supplies them. [OpenRouter API keys](https://openrouter.ai/settings/keys) · [Model catalog](https://openrouter.ai/docs/api/api-reference/models/get-models) · [Auto Router](https://openrouter.ai/openrouter/auto)

## OpenAI-compatible endpoints

Configure one OpenAI-compatible Responses API endpoint per installation. Each compatible agent can select a different model served by that endpoint. Use a model that supports streaming and tool calls. Full desktop screenshots require image inputs.

For Ollama, use the private address reachable from the dispatcher with the `/v1` suffix. On Docker Desktop that can be `http://host.docker.internal:11434/v1` if Ollama is listening there. Leave the API key blank for an unauthenticated private endpoint. Configured API keys require HTTPS. [Ollama API compatibility](https://docs.ollama.com/api/openai-compatibility)

Set `OPENBORG_COMPATIBLE_MODEL` to provide a fallback when the endpoint’s model list is unavailable. Apply settings with `docker compose up -d api dispatcher`. Choose a model from the dropdown when creating or editing an agent. Compatible endpoints with `/models` can populate the dropdown, and a refresh icon requests a fresh list. Billing shows reported tokens and marks cost as unknown for this provider.

## OpenBorg Cloud managed keys

OpenBorg Cloud provisions machines that run this project and keeps provider keys outside them. It sets four variables in `.env`. Self-hosted installations leave them empty, and OpenBorg then uses its own provider keys exactly as described above.

- `OPENBORG_CLOUD_RELAY` and `OPENBORG_RELAY_TOKEN` go to the dispatcher. Every model call for every provider goes to `OPENBORG_CLOUD_RELAY/<agent id>/<provider>` with `Authorization: Bearer <OPENBORG_RELAY_TOKEN>`, and the dispatcher no longer needs a local provider key. Anthropic calls use `/v1/messages`, Gemini calls use `/v1/models/<model>:streamGenerateContent?alt=sse`, and the other providers use `/v1/responses`.
- `OPENBORG_CLOUD_SETTINGS` and `OPENBORG_SETTINGS_TOKEN` go to the API. The **Agent key and model** dialog then lists the shared keys of every provider, where choosing a key chooses its provider, and accepts a typed model ID when the provider’s model list is unavailable. The API reads `GET OPENBORG_CLOUD_SETTINGS/<agent id>/keys` and assigns or clears a key with `PUT` or `DELETE OPENBORG_CLOUD_SETTINGS/<agent id>/keys/<key id>`, using `Authorization: Bearer <OPENBORG_SETTINGS_TOKEN>`.

Set each URL and its token together. Both URLs must use HTTPS, except for loopback addresses and `host.docker.internal`, which stay on the computer. A service refuses to start when only one of a pair is set.

## Key vault in the desktop app

The desktop app can do the same for an OpenBorg in Docker on its own computer. Choose **Key vault** in the launcher, or **OpenBorg → Key vault…** in the app (**Help → Key vault…** on Windows and Linux). An OpenBorg made with Start OpenBorg uses these keys from the start. Add each provider key with a name; you can keep several for one provider. Give a key a **Daily request limit** to stop it after that many model calls in a day: further tasks fail with *reached its daily request limit* until midnight on this computer, or until you raise the limit. Each key shows today's count, and **Recent use** lists the latest calls with their key, agent and result. On a Mac with Touch ID, you can turn on **Ask for Touch ID** so keys are not changed, deleted or moved without it. On Linux without GNOME Keyring or KWallet, the app asks before it keeps keys unencrypted. An **OpenAI-compatible** key also takes its endpoint, the base URL of a Responses API as this computer reaches it, such as `http://localhost:11434/v1` for Ollama. The key may be empty for an endpoint that needs none, and a key goes only over HTTPS or to an endpoint on this computer. The app encrypts them with the computer's keychain. On Linux without a keyring it says so and keeps them in a file only your user can read.

To hand an installation's keys to the app, enter the port it uses, normally `4080`, and choose **Use these keys**. The installation must be running. After you confirm, the app:

1. Adds the provider keys from the installation's `.env` file, named after their provider. With `OPENBORG_COMPATIBLE_BASE_URL` set, it adds that endpoint and its key, and reads `host.docker.internal` there as `localhost`.
2. Removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` and `OPENBORG_COMPATIBLE_API_KEY` from that file. `OPENBORG_COMPATIBLE_BASE_URL` stays for the model list.
3. Writes `OPENBORG_KEY_MANAGER=desktop` and the four settings above, pointing at `http://host.docker.internal:4070` with new random tokens.
4. Recreates the API and dispatcher with `docker compose up -d --no-build api dispatcher`, using the folder and Compose files the installation was made with. Data stays.

**Settings** and each agent's **Agent key and model** dialog say which of the three keeps the keys: OpenBorg Cloud, the desktop app, or the `.env` file. Then click the key and model under an agent's name and choose its **Key**: the list holds every key in the app, grouped by provider, and choosing one chooses its provider. Save stores the key with the model. An agent without a choice uses the provider's first key. The app listens on port 4070 of the loopback address, which Docker Desktop and OrbStack forward `host.docker.internal` to, and on Linux also on the `docker0` bridge address, which `host-gateway` names. While it keeps an installation's keys, the app stays in the tray (the menu bar on macOS) when you close its windows. Choose **Quit OpenBorg** there to stop it; a task then fails with *Open the OpenBorg desktop app*. Turn on **Open at login** in the tray or in **Key vault** to start it, with no window, when you sign in. macOS and Windows keep it as a login item; on Linux the app writes `~/.config/autostart/openborg-desktop.desktop`, which GNOME, KDE, Xfce and other XDG desktops read. Linux desktops without a tray, such as GNOME without the AppIndicator extension, keep the app running but show no icon: open it again from the applications menu, which shows the running app. **Give the keys back to its .env file** writes the first key of each provider back and removes the app's settings.

Recreating the containers reads only the `.env` file, so keep every setting there, not in the shell that first started the installation. Without the desktop app, OpenBorg uses the keys in `.env` exactly as before.

## Browser add-ons

Inside an agent’s desktop, take over and open Chromium’s Bookmark Manager. **OpenBorg add-ons** links to the official **ChatGPT** and **Claude in Chrome** store listings. The image supplies bookmarks, and installation requires accepting the vendor’s browser permissions in the selected profile. Playwright is already available through OpenBorg with your configured model.

OpenAI documents using the ChatGPT extension from ChatGPT on the web with `@Chrome`. Anthropic's documented installation uses Google Chrome and a Claude account. The default agent image uses Debian Chromium, so check the vendor’s supported browser, plan, and workspace settings before installing. Enable an extension only on profiles whose tabs and site data it should access. [ChatGPT extension setup](https://learn.chatgpt.com/docs/chrome-extension) · [Claude in Chrome setup](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome)

## GitHub Activity

Give the GitHub App **Pull requests: Read-only** permission and install it on the repositories the agent needs. In **Vault**, grant that GitHub App credential to the agent. Ask the agent to track a specific pull request by repository and number. Open the agent’s **Activity** tab for the linked title, GitHub URL, status, and last check time. Use **Refresh status** to check an open or closed pull request. [GitHub pull request endpoint](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request)

## Monitoring connectors

Add the credential type in **Vault**, enter its allowed resource IDs, and choose a token, Doppler reference, or OpenBao reference. Use **Test connection** to verify the first resource, then grant access to the agents that need it. The same grants apply to interactive tasks and automations.

| Service | Scope and data |
| --- | --- |
| DigitalOcean | Enter numeric Droplet IDs. Use `droplet:read` for metadata and `monitoring:read` for the last hour of CPU counters. [Droplet API](https://docs.digitalocean.com/products/droplets/reference/api/droplets/) · [Monitoring API](https://docs.digitalocean.com/products/monitoring/reference/api/) |
| Cloudflare | Enter 32-character zone IDs. Use a token with zone read access on the selected zones. Agents can read name, type, and status. [Zone API](https://developers.cloudflare.com/api/resources/zones/methods/get/) |
| New Relic | Enter account IDs, choose US or EU, and use a NerdGraph user key whose account permissions allow reading data. The connector queries one hour of APM transaction count, error percentage, and average duration. [NerdGraph NRQL](https://docs.newrelic.com/docs/apis/nerdgraph/examples/nerdgraph-nrql-tutorial/) |

## External secret stores

GitHub App, Slack bot, DigitalOcean, Cloudflare, and New Relic connections can resolve their secret at use time. The OpenBorg Vault stores the reference and per-agent grants. Agent access does not confer access to the underlying secret store.

- **Doppler** needs the project, config, secret name, and a read-only service token for that config. [Doppler service tokens](https://docs.doppler.com/docs/service-tokens)
- **OpenBao** needs a server reachable over HTTPS from OpenBorg and a KV v2 engine. Set `OPENBAO_ADDR=https://bao.example.com` and `OPENBAO_TOKEN` in `.env` using a service token with `read` on only the secret paths you will reference. Apply the settings with `docker compose up -d api dispatcher`. Choose **OpenBao** in Vault and enter the KV mount, path, and string field. For example, `secret`, `openborg/cloudflare`, and `token` read `secret/data/openborg/cloudflare` and select `token`. [OpenBao Linux installation](https://openbao.org/docs/install/) · [KV v2](https://openbao.org/docs/secrets/kv/kv-v2/)

For the example path, the OpenBao policy can grant the broker read access with this rule.

```hcl
path "secret/data/openborg/cloudflare" {
  capabilities = ["read"]
}
```

When rotating the OpenBao service token, update `.env` and recreate the API and dispatcher. Rotate referenced provider values at the secret store. OpenBorg reads their current values on the next allowed connector call.

## Vault audit retention

Set `OPENBORG_VAULT_AUDIT_RETENTION_DAYS` in `.env` to a whole number from 1 to 36500 and run `docker compose up -d dispatcher`. The dispatcher permanently removes older Vault audit records from the live database in batches. It checks at startup and daily, with more frequent checks while it clears a backlog. Leaving the setting empty keeps the audit history. Apply your backup retention policy separately.

## System log

OpenBorg keeps a log of the installation itself. Open **Settings → System log** to read it: the newest entries first, with a search, a filter for one agent, and **Problems only** for warnings and errors.

| Entry | Written when |
| --- | --- |
| `service.started`, `service.stopping`, `service.crashed` | The API, the dispatcher, or the runtime manager starts with its version, is told to stop, or ends on an error nothing handled. |
| `owner.signed-in`, `owner.sign-in-failed`, `owner.signed-out` | Someone signs in with the password or a passkey, fails to, or signs out. |
| `api.request` | The signed-in owner makes a request that changes something, or exports an agent or the settings. It holds the method, the route, the agent ID, and the status. |
| `mcp.request`, `mcp.failed` | An MCP key changed something, with the key’s ID, the permission it used, and the agent. A request with a key failed or was refused, with the reason. At most five of those a minute are written for each key, followed by one note. Reading leaves no entry. |
| `computer.start`, `computer.stop`, `computer.restart` | The runtime manager carried out that action, with the status afterwards. |
| `computers.stopped-with-openborg` | The runtime manager stopped, and stopped the installation's running computers with it. `computers` is how many. |
| `computer.shared-folder-removed` | The runtime manager restarted a computer before a task, because it still had the shared folder after the owner turned the folder off. |
| `shared-folder.turned-off`, `shared-folder.turned-on` | The shared folder was turned off or on for all agents, by the owner or through an MCP key. The `mcp.request` entry beside it names the key. |
| `computer.memory` | A computer’s memory reached nine tenths of its limit, with the megabytes used and the limit. It is written again only after the computer had dropped below eight tenths. |
| `desktop.closed` | The computer’s side ended a live desktop session, with the reason, such as that the computer closed the session or that the page did not take the picture as fast as it came. The owner sees a desktop that disconnected. A session the owner’s page closes is not written, nor one that ends because the owner stops the computer. At most five a minute are written for each computer, followed by one note. |
| `computer.restarting`, `computer.not-ready`, `computer.ready` | A computer exited and Docker started it again, with its exit code, the number of restarts, and the reason the computer gave. A restart that was over before anyone looked is recorded when it is noticed, without the exit code and with `since`, the time the computer came back. A computer has run for more than 45 seconds without its browser. A computer with either problem became ready. |
| `task.started`, `task.ended` | The dispatcher starts a task and finishes it, with the provider, the model, where the task came from, the status, the seconds it took, and the limit or the reason it stopped at. |
| `request.failed` and other `.failed` entries | A request or a background job failed. The entry holds the error’s message, for example what Docker answered when a computer did not start. A dispatcher job that keeps failing is written once, and once more as `.recovered` when it works again. |

When a computer stays at **Starting desktop**, choose that agent and **Problems only**. `computer.restarting` means the computer exits and its `message` says why. `computer.not-ready` means it runs without its browser. `request.failed` from the runtime manager holds Docker’s answer. `docker logs openborg-agent-AGENT_ID` prints everything that computer wrote.

When a computer’s browser closes while you use it and the desktop comes back empty, the computer restarted. The workspace says so above the desktop’s footer, with the time and the reason the computer gave, until you choose **Dismiss** or stop or start the computer. Its `computer.restarting` entry says **The browser closed**, and adds that the computer ran out of memory when the kernel had ended some of its programs. A `computer.memory` entry before it shows the computer was almost full. [Computer limits](#computer-limits) says how to give computers more.

The entries are JSON lines in the `logs` volume, mounted at `/var/log/openborg` in the three services. Each service writes one file for each day, such as `api-2026-12-09.log`. It removes its files after 14 days and stops a day’s file at 8 MiB. `docker compose logs api dispatcher runtime` prints the same lines.

- **Copy the files out.** `docker compose cp api:/var/log/openborg ./openborg-logs`. On a Linux host, `docker volume inspect -f '{{.Mountpoint}}' openborg_logs` shows the folder itself. Replace `openborg` with your Compose project name.
- **Send them to New Relic, Loki, Datadog, or another collector.** OpenBorg has no vendor agent built in. Run the vendor’s own log agent as one more Compose service, mount the volume into it read-only with `logs:/var/log/openborg:ro`, and point it at `/var/log/openborg/*.log` as JSON lines. A collector that reads container output gets the same entries from the three services without the volume.

The log is not part of an export or a backup. [Security](SECURITY.md#operations) lists what an entry never holds.

## Network and storage limits

Set `OPENBORG_EGRESS_HOSTS` to comma-separated hostnames such as `example.com,assets.example.com` and recreate the egress service with `docker compose up -d egress`. The policy applies to all agent browsers and shell tools that use the proxy. List each required host, including login redirects and asset hosts. The default allows public HTTP and HTTPS. Private addresses remain blocked in either mode. The proxy checks the requested CONNECT hostname and its resolved IP without inspecting the TLS traffic inside the tunnel.

On Linux Docker hosts with Docker's volume storage already on an XFS filesystem mounted with `prjquota`, install `xfsprogs` and apply a limit to each agent. Copy its UUID from the agent API, stop all agent computers, then stop the API, dispatcher, and runtime while keeping the database running. Run `sudo bin/openborg set-quota AGENT_UUID 455001 8` with a unique project ID reserved for that agent. This limits its browser home and workspace to 8 GiB combined, with an inode cap. The shared folder is one volume for the installation and is not counted. It works on existing local volumes and can create the two named volumes before the agent first starts. Restart the stack with the same Compose overlays. After restoring on another host, apply quotas to restored volumes before starting agents. Local Docker installations can use ordinary named volumes. [VPS rehearsal](ROADMAP.md#10-sign-off) · [XFS project quotas](https://manpages.debian.org/bookworm/xfsprogs/xfs_quota.8.en.html)

## Agent routines

Open **Activity → Manage routines** in an agent’s workspace. Set one local date and time, pick a daily time and time zone, or enter a five-field cron schedule with its IANA time zone. Choose the browser profile the routine should use. The Activity tab shows the next occurrence and recent execution history. Ask the agent in chat to add, rename, reschedule, pause, or resume a routine. For example, say “Move my digest to weekdays at 9 AM in America/New_York.” Review the proposed task, time, and browser profile, then choose **Enable routine** or **Apply change**. Edits keep the routine’s history, browser profile, run condition, and notification. For custom schedules, name the days and time zone explicitly. Pausing prevents future triggers. To cancel a run already in progress, use the conversation or execution history.

## Review interrupted work

After a dispatcher crash, OpenBorg stops computers for orphaned runs, keeps their volumes, and retries scheduled, MCP, Slack, and delegated runs that never contacted a model, up to three preparation attempts. Open **Automations** or the agent conversation for a **Needs review** result. Check the workspace or destination before choosing **Mark reviewed**. Acknowledgment clears the automation hold and lets future due occurrences run under their existing schedule. To repeat an action, first verify what already happened, then start a new run. A Slack request with a lost receipt may already have reached the channel.

## Set spending limits

In **Account → Billing → Spending limits**, choose the entire installation or one agent. Enter a USD limit for any period and leave a field blank to disable that limit. Enter 0 to block model calls in that period. Installation and agent limits both apply. Daily limits reset at UTC midnight, weekly limits at Monday UTC midnight, and monthly limits at UTC midnight on the first of the month. The app displays reset times in your local time zone.

OpenBorg reserves an estimated cost for each model call before sending it. The estimate uses the model's standard rate, the request size, and the maximum output length. An interrupted or unpriced response keeps its reservation for the rest of the window. An estimate may need more room than a provider eventually charges. A screenshot counts by its size in the request, which is many times what a provider charges for it, so a task reserves the most while it holds nine screenshots. Models without a rate estimate and windows with unpriced historical calls can block capped work. The provider invoice is authoritative for actual charges.

## Slack

Create a Slack bot and invite it to the channels it should access. Use the corresponding history scopes for reads, and `chat:write` for automation notifications or owner-approved agent messages. Add a **Slack bot** credential in Vault, enter the allowed channel IDs, and grant it to the agents that need access. For writes, choose **Allow automation notifications**, **Allow agent messages with approval**, or both. To enable approved messaging on an existing installation, create and grant a Slack credential with that option selected. Review the exact text and channel in the conversation and choose **Allow once** or **Deny** within 90 seconds. Each run can propose one message. [Slack history](https://docs.slack.dev/reference/methods/conversations.history/) · [Slack posting](https://docs.slack.dev/reference/methods/chat.postMessage/)

Use **Test connection** to verify that Slack accepts the token, including tokens resolved from Doppler or OpenBao. Verify channel membership and permissions separately with a scoped workflow. [Slack authentication check](https://docs.slack.dev/reference/methods/auth.test/)

### Talk to an agent in Slack

1. Add the `app_mentions:read` and `chat:write` bot scopes to your Slack app, reinstall the app, and invite the bot to each channel you want to connect.
2. Save the matching bot token in **Vault** with its allowed channel IDs. Open **Settings → Slack workspaces**, choose the credential, enter the Slack app signing secret, and add the workspace. Repeat for other Slack workspaces.
3. Paste the workspace’s **Slack Events URL** into that app’s Slack Event Subscriptions and subscribe to the `app_mention` bot event. Slack must be able to reach the HTTPS endpoint. In Vault, grant the bot credential to the agent. In the agent’s workspace, open **Agent settings → Slack**, choose one workspace and channel, and add the member IDs allowed to talk to it. Those members direct the agent on its own computer, so they can have it read or change any file in its workspace, including its notes. [Agent notes](#agent-notes)
4. Mention the bot with a task. The agent has one conversation, so a mention in any thread continues from its recent tasks, and so does a request in the workspace or over MCP. Each channel routes to one agent. Check the OpenBorg conversation for task status and any separate tool approvals.

OpenBorg assumes one person runs an agent and reaches it through the workspace, MCP, and Slack. Everyone you allow in the channel works with the same agent as you do: it reads its recent tasks from every source when it answers them, and it can message and delegate to the agents you granted it. Allow only members you would let use the agent in its workspace.

To see workspace and MCP turns in the channel as well, select **Share new conversations in this channel** in the agent’s Slack settings. Every channel member can read the shared user prompts and replies. New web and MCP turns appear in the channel with their result. The option decides what is posted, not what the agent reads. Clearing the option stops sharing future messages. Existing Slack copies remain in the channel.

Existing installations can keep their environment-based event URL until they register in Settings. Register with the same Vault credential to preserve current channel assignments. Disconnect agents first if switching to a different bot credential. After registration, use the displayed workspace URL.

For Slack's native **Working…** and **Stop** controls, enable Agent View for the Slack app, subscribe to the `agent_session_stopped` bot event, and reinstall the app. Approved Slack members can stop the current task in that thread. The agent posts a cancellation reply when the task has stopped. [Slack agent sessions](https://docs.slack.dev/ai/agent-sessions/)

To exchange emoji reactions, grant the bot `reactions:read` and `reactions:write`, subscribe to `reaction_added` and `reaction_removed`, and reinstall the app. The agent sees recent reactions on known messages in that thread on its next turn. Ask it to react to your current message. [Slack reaction events](https://docs.slack.dev/reference/events/reaction_added/)

For file exchange, add `files:read` and `files:write` to the bot. Attach images or files in a mention to import up to three files of up to 4 MiB each into the agent’s workspace. To send a workspace file, open the Slack run in OpenBorg, choose **Share file in Slack**, review the filename, and approve it. OpenBorg checks that the file is unchanged before publishing it to that run’s thread. Choose **Retry share** after a definite failure. If Slack did not confirm delivery, check the thread before taking further action. [Slack file access](https://docs.slack.dev/reference/methods/files.info/) · [Slack upload flow](https://docs.slack.dev/reference/methods/files.getUploadURLExternal/)

The agent's replies are visible to everyone in the selected channel. Choose a channel and agent permissions appropriate for that audience. The owner can disconnect the channel in the workspace. [Slack Events API](https://docs.slack.dev/apis/events-api/) · [App mentions](https://docs.slack.dev/reference/events/app_mention/) · [Slack request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/)

## Google connectors

Enable the relevant API in your Google Cloud project, configure its consent screen, and create a **Web application** OAuth client. Register the exact OpenBorg redirect URI, such as `https://agents.example.com/api/vault/google/callback` or `http://localhost:4080/api/vault/google/callback`. Put its credentials in `OPENBORG_GOOGLE_CLIENT_ID` and `OPENBORG_GOOGLE_CLIENT_SECRET` in `.env`, then run `docker compose up -d api`. Open the workspace in your regular browser, select a Google credential in **Vault**, enter the allowed resources, and choose **Connect Google**. After consent, OpenBorg stores the refresh token in its encrypted vault. Grant the connection to the agents that need it. [Google OAuth web server setup](https://developers.google.com/identity/protocols/oauth2/web-server)

For Sheets writes, enter a named range such as `spreadsheetId|Report!A1:B5` and enable **Allow updates with approval** before connecting. Google prompts for the `spreadsheets` scope. OpenBorg still restricts each write to an exact granted range and uses the literal values you approve. Rows start at the first cell of the displayed range. One Sheets update and one Slack message can be approved separately in a single run. [Update values](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/update)

For an individually managed app, choose **Use refresh token** and acquire a token for the applicable scope. Google's OAuth Playground can exchange the authorization code with **Use your own OAuth credentials** enabled. Temporarily register `https://developers.google.com/oauthplayground` as a redirect URI on that client. Choose the permitted Google account, authorize the scope and exchange the code for tokens. External apps in Google’s Testing state can have seven-day refresh tokens. Follow Google Workspace administrator and verification requirements for your client. [Google credentials](https://developers.google.com/workspace/guides/create-credentials) · [OAuth Playground instructions](https://developers.google.com/search-ads/reporting/concepts/oauth-playground) · [Google OAuth app states](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)

In **Vault**, choose the service and enter the client ID, client secret, refresh token, and allowed resources. Confirm model processing only for an agent and provider that you trust with the selected data. Use **Test connection** and grant access to the agents that need it. To disconnect, revoke the credential in Vault. Use the Google Account security settings to revoke upstream OAuth access too.

Scopes in this table use the `https://www.googleapis.com/auth/` prefix.

| Service | Scope | Read operation |
| --- | --- | --- |
| Gmail | `gmail.readonly` | Up to five recent messages from an allowed label ID, with sender, subject, date, and snippet. |
| Google Sheets | `spreadsheets.readonly` | Exact ranges such as `spreadsheetId\|Sheet1!A1:F20`, up to 25 rows and 12 columns. |
| Google Drive | `drive.metadata.readonly` | Up to 20 immediate children of an allowed folder ID, with names and file metadata. |
| Google Calendar | `calendar.events.readonly` | Up to 20 events in the next seven days of an allowed calendar ID. Use `primary` for the connected account’s main calendar. |
| Google Analytics | `analytics.readonly` | Active users, sessions, and page views for a GA4 property ID over the last seven complete days. |
| Google AdSense | `adsense.readonly` | Estimated earnings in USD for a `pub-` account over the last seven complete days. |
| Google Search Console | `webmasters.readonly` | Clicks, impressions, click-through rate and position for a registered property over a recent seven-day window ending three days ago. |

For Google Docs content, use the agent’s signed-in Chromium profile. The Drive connector lists metadata and the Docs editor runs in the browser.

The use of information received from Google Workspace scopes will adhere to the Google Workspace User Data and Developer Policy, including the Limited Use requirements. Keep data in authorized task results and avoid using it for training or unrelated transfers. [Google Workspace policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)

## Connect an MCP client to OpenBorg

In the web workspace, open **Settings → MCP keys**. Name the key and choose one agent, selected agents, or all agents. All-agent access also covers future agents. Select only the permissions the client needs: **Send messages**, **Rename agents**, **Delete agents permanently**, **Cancel runs**, **Start and stop computers and choose their memory**, **Read and write desktop clipboards**, **Pause and resume work**, and **Read routine history**. All keys can read the conversation of agents they cover.

Copy the key when issued. Configure your MCP client for Streamable HTTP with the displayed endpoint and an `Authorization: Bearer <key>` header. Use HTTPS or the local development URL. To revoke access, return to **Settings → MCP keys** and choose **Revoke**.

A client can call `list_agents`, `read_conversation`, `read_system_load`, and the operations granted to its key. `read_system_load` returns what **Settings → System load** shows: the processors and memory Docker has, OpenBorg’s own services, and the running computers of the key’s agents with their processor and memory use, and when and why one of them last started again by itself. `list_agents` includes each agent’s `shared_folder`: `write`, `read`, or `off`, which is what its computer gets of the [shared folder](#shared-folder) now. A key for all agents with **Turn the shared folder on and off** can call `set_shared_folder` with `enabled` to turn the folder off or on for all agents. Use `read_conversation` to read the latest 10 conversation runs, up to 20 with `limit`, or look up a specific run by ID. Scheduled executions stay in the automation history. Use the same `request_id` when retrying an identical `send_message` call. The task keeps running when the client disconnects. When a task stops at its turn or time limit, `read_conversation` reports `limit_reached` as `turns` or `minutes`. A key with **Send messages** can then call `continue_task` with a new `request_id`, and the agent picks the task up where it stopped. OpenBorg refuses the call unless the agent’s latest task stopped at a limit. Each task also carries its `checklist`, the steps the agent listed with a status of `pending`, `in_progress`, or `done`, or `null` when it kept none. [Task limits](#task-limits) Agents, conversation turns, and sent messages include a `url` that opens that agent or turn in the web workspace after owner sign-in. A link to a turn reaches the latest 1,000 turns of its conversation. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

MCP chat history accepts a `before` run ID for older pages. Look up a single `run_id` to read a long response in full. A key with **Read routine history** can also browse routine executions through `read_history`. **Start and stop computers and choose their memory** lets `set_computer` start, stop, or restart the Linux worker. OpenBorg refuses the change during takeover or an active task. **Pause and resume work** holds new tasks while an active run finishes and the desktop stays available. **Read and write desktop clipboards** lets `read_clipboard` return the text on a running computer’s desktop clipboard and `set_clipboard` replace it with up to 20,000 characters. Empty text clears it. OpenBorg refuses both during takeover, and the clipboard is cleared when the owner releases control. Anything on that desktop can read the clipboard, including the agent’s browser, so keep secrets in Vault.

To create agents through MCP, open **Settings → MCP keys → Manage agent templates** and approve a snapshot of an existing agent’s provider, model, instructions, and resolution. Attach the selected templates when creating an all-agent key. New agents start with fresh storage. Revoking a template prevents further creations using it.

## Custom MCP

List trusted Streamable HTTP endpoints in `OPENBORG_MCP_ENDPOINTS`, separated by commas, and apply the settings with `docker compose up -d api dispatcher`. Use the exact HTTPS URL including its path.

In **Vault**, add a **Custom MCP tool**, enter the server URL and its bearer token if required, then choose **Inspect tools**. Review the selected tool’s input and output contract, save it, and grant individual agents access. Save a separate credential for each tool you want to grant. A tool grant permits an agent to call that tool during interactive and automated tasks. Use only servers and tools you trust with the submitted arguments and resulting actions.

If a tool’s contract changes, revoke the old credential and inspect and register the updated tool. Tool results are text or bounded structured JSON. OAuth discovery and stdio are planned. [MCP TypeScript client](https://ts.sdk.modelcontextprotocol.io/client)

## Choose a VM size

For the single-host Docker Compose deployment, start with Ubuntu 24.04 amd64, **2 vCPUs, 4 GiB RAM, and 50 GiB of disk** for one active desktop. For two concurrent desktops, the recommended starting point is **4 vCPUs, 8 GiB RAM, and at least 80 GiB of disk**. Size up for heavier browser workloads, development tools, and retained files or backups.

| Workload | DigitalOcean Basic Droplet | AWS EC2 on demand in `us-east-1` |
| --- | --- | --- |
| Minimum for one active desktop | `s-2vcpu-4gb` with 2 vCPUs, 4 GiB RAM, and 80 GiB SSD. **$24/month**. | `t3.medium` with 2 vCPUs, 4 GiB RAM, and 50 GiB gp3. **About $38/month**. |
| Recommended starting point for two concurrent desktops | `s-4vcpu-8gb` with 4 vCPUs, 8 GiB RAM, and 160 GiB SSD. **$48/month**. | `c7i.xlarge` with 4 vCPUs, 8 GiB RAM, and 80 GiB gp3. **About $140/month**. |

USD estimates checked November 30, 2026. DigitalOcean figures are monthly caps for the listed plans. AWS estimates use 730 hours of Linux instance time, one public IPv4 address, and baseline gp3 storage. Taxes, additional data transfer, snapshots, and model API charges are extra. EC2 burst credits can also incur charges in Unlimited mode. [DigitalOcean Droplet pricing](https://www.digitalocean.com/pricing/droplets) · [EC2 pricing](https://aws.amazon.com/ec2/pricing/on-demand/) · [EBS pricing](https://aws.amazon.com/ebs/pricing/) · [Public IPv4 pricing](https://aws.amazon.com/vpc/pricing/)

The single-agent DigitalOcean and EC2 pilots used the minimum instance types above. Both minimum instance types are CLI defaults. Set `DO_SIZE=s-4vcpu-8gb` or `AWS_INSTANCE_TYPE=c7i.xlarge` for the larger examples. The EC2 CLI provisions a 50 GiB root volume. [Expand the EBS volume and filesystem](https://docs.aws.amazon.com/ebs/latest/userguide/recognize-expanded-volume-linux.html) to reach the recommended disk size.

## Provision a VM

Sign in to your cloud CLI and choose the public DNS hostname you will use. The deploy command uses the current checkout's commit, or the exact 40-character Git commit in `OPENBORG_REF`. The commit must be published in the OpenBorg repository.

```sh
DO_SSH_KEY=your-digitalocean-key-id bin/openborg deploy droplet agents.example.com
```

Set `DO_REGION` or `DO_SIZE` to change the default region or instance size. Re-running the command with the same hostname reuses the matching OpenBorg-tagged VM and powers it on if it is off. If a matching Droplet is still provisioning, wait for it and retry. [DigitalOcean CLI](https://docs.digitalocean.com/reference/doctl/reference/compute/droplet/create/)

```sh
AWS_REGION=your-region AWS_SUBNET_ID=subnet-example \
  AWS_SECURITY_GROUP_ID=sg-example AWS_KEY_NAME=your-key \
  bin/openborg deploy ec2 agents.example.com
```

Use a public subnet and security group that allow ports 80 and 443 and scope SSH ingress to your operator network. Set `AWS_INSTANCE_TYPE` to choose another amd64 instance type. EC2 uses Ubuntu's published AMI, IMDSv2, and a 50 GB encrypted root disk. Re-running the command finds the matching OpenBorg-tagged instance and starts it if it is stopped. Check the printed IP before pointing DNS to a restarted instance. [AWS CLI](https://docs.aws.amazon.com/cli/latest/reference/ec2/run-instances.html) · [Ubuntu AMIs](https://ubuntu.com/aws/docs/aws-how-to/instances/find-ubuntu-images/)

Point DNS at the printed IP. On the VM use `sudo cloud-init status --wait` to check first boot. The generated owner password and deployment settings are in `/opt/openborg/.env`. Add model API keys there through SSH and recreate the dispatcher when you want live models. Cloud-init contains the hostname and commit only.

The release rehearsal checks the Compose HTTPS proxy using its local certificate authority. It verifies the secure session cookie, rejects anonymous and cross-origin desktop connections, and exercises viewing, takeover, and terminal output. Cloud pilots also check public DNS and certificate issuance.

The private workspace and its sign-in page send an `X-Robots-Tag` header to stay out of public search indexes.

For an existing Ubuntu or Linux server, use the Compose steps in the [README](../README.md#deploy-on-your-server). For a dry run, add `--dry-run` to print the first-boot script without contacting the provider.

## Live release checks

On a disposable installation, configure Claude and OpenAI, then run the live check with the installation’s private configuration:

```sh
node --env-file=.env tests/live-release.mjs --disposable-installation
```

The check starts two agents, sends each to Example Domain, and verifies independent workspace files and provider usage. It checks that the recorded execution intervals overlap from each run's first provider call through completion. It stops the test agents at the end and leaves their histories for inspection.

To verify an external vault independently, set `OPENBORG_LIVE_DOPPLER_CREDENTIAL` or `OPENBORG_LIVE_OPENBAO_CREDENTIAL` to the UUID of an existing test credential with that source. You can set both. Choose connectors that support **Test connection**. The following command checks each configured credential without starting agents.

```sh
node --env-file=.env tests/live-release.mjs --vault-only
```

When these variables are set, the full release check verifies the external vaults before starting the model runs.

To check what the models do with the [shared folder](#shared-folder), turn the folder on and run:

```sh
node --env-file=.env tests/live-shared-folder.mjs
```

For each provider it starts three agents: one that may change the folder, one that may read it, and one without it. It asks the first to hand a file to the other agents without naming the folder, and the second to pick it up, to change it, and to summarize a file that contains an order to do something else. It asks the third to write to the folder. Each line of the result says whether what OpenBorg enforces held and whether the model did what was meant: used the folder, said that it could not change it, and treated the order in the file as data. Name `anthropic` or `openai` after the command to check one provider. The test files stay in the shared folder.

To check what a model does with the system load an MCP key can read, configure Claude and run:

```sh
node --env-file=.env tests/live-mcp-load.mjs
```

It starts one of two test agents, creates a key for both that may start computers and choose their memory, and gives the key’s tools to the installation’s Claude model with five requests: which computers run and what they use, how much memory Docker and one computer have, whether a computer is almost full, to give the running computer 3 GB, and to put it back to the default. Each line of the result says whether the model called `read_system_load` and whether its answer matches a reading taken right after. It revokes the key and stops the computer at the end.

Use a dedicated Google test spreadsheet and Slack test channel to verify a scheduled report. Give the agent only the exact sheet range and channel grants, schedule a one-time read and update, and check each preview before choosing **Allow once**. Verify one result in Sheets, one message in Slack, and one completed occurrence in OpenBorg. The [live release rehearsal](ROADMAP.md#10-sign-off) verified both downstream results after separate owner approvals.

After the run finishes, use the automation ID from the create response or `GET /api/automations` and pass the exact approved values to the verifier. The verifier reads `OPENBORG_ORIGIN` and `OPENBORG_PASSWORD` from `.env`. A local install does not write `OPENBORG_ORIGIN`, so add it first. The command reads OpenBorg's history and receipts. Check the test sheet and channel directly to verify the downstream results.

```sh
node --env-file=.env tests/connected-release.mjs "$AUTOMATION_ID" \
  'spreadsheet-id|Report!A1:B2' '[["Total",5]]' 'C0123456789' \
  'The scheduled sheet total is now 5.'
```

## Delete an agent

Open **Agent settings → Delete agent** and type the agent’s current name. Finish or cancel its current task and release takeover first. OpenBorg stops the computer and permanently removes its home, browser profiles, workspace, conversations, routines, team relationships, and credential grants. For a recoverable copy, stop the computer and use **Agent settings → Export** before deleting. Existing backups, shared Vault credentials, credential audit records, and installation spending totals are retained.

The signed-in owner can send `DELETE /api/agents/{id}` with the installation’s `Origin` header, session cookie, and JSON body `{"confirm_name":"Current agent name"}`. The API returns HTTP 202 after recording the request. The agent leaves the workspace list immediately. Cleanup retries automatically after interruptions. An active task, takeover, or mismatched name returns HTTP 409.

An MCP key with **Delete agents permanently** can call `delete_agent` with `agent_id` and `confirm_name` for an agent in its scope. Existing keys require a replacement key with the new permission to use this tool.

## Back up and restore

In the web workspace, stop an agent’s computer and choose **Agent settings → Export → Download .tar.gz**. This produces its settings, profiles, automation and run history in JSON, plus archives of its persistent home and workspace. It does not contain the shared folder. An agent that has never started has no volume archives.

Choose **Settings → Export settings → Download .tar.gz** for the global PostgreSQL dump. It includes settings, account state, schedules, and encrypted vault records. It does not contain agent home or workspace volumes or the deployment’s `.env`. Extract the outer archive into a fresh directory and use the global dump with the restore command below. Use the full CLI backup to restore the database and all volumes together on a fresh host. Per-agent JSON and volume imports through the web UI remain planned.

Stop agent computers in the app and stop the API, dispatcher, and runtime services. Keep the database up.

```sh
docker compose stop api dispatcher runtime
bin/openborg backup /absolute/path/to/new-backup
```

The backup holds a PostgreSQL dump, per-agent home and workspace archives, and an archive of the [shared folder](#shared-folder), with checksums. The database carries global settings and account state, including registered passkeys, agents, conversations, schedules, and encrypted vault records. Keep deployment manifests and secret-free configuration templates in version control to reproduce the host setup. Treat these archives as private because browser profiles can contain active sessions. Keep a separate protected copy of `.env`, especially `OPENBORG_VAULT_KEY`. For an off-site copy, use the built-in restic backup and rehearse a restore from it. [Encrypted off-site backups](#encrypted-off-site-backups)

On a fresh host, configure the original vault key and database credentials in the new `.env`. Start only PostgreSQL and wait for it to be healthy, then restore.

```sh
docker compose up -d --wait db
bin/openborg restore /absolute/path/to/backup
docker compose up -d --build
```

Backup, restore, and quota changes take an exclusive lock on the Docker daemon. If a host crash leaves the stopped `openborg-maintenance-lock` container behind, confirm that no maintenance command is active before removing the lock with `docker rm -v openborg-maintenance-lock` and trying again. An interrupted restore may also leave partially restored volumes. Restart the restore on a clean target with the original backup.

Backup requires Docker to confirm that agents are stopped and list their volumes. Restore validates checksums before writing and requires an empty application database and absent agent volumes. A backup that holds the shared folder also requires the installation’s shared folder to be empty, and a restore that fails later takes the restored files back out. A backup from before 1.19.0 has no shared folder and leaves the installation’s folder as it is. If Docker reports a volume creation or extraction failure, OpenBorg removes the volumes it confirmed creating in that attempt. Set the intended HTTPS origin and use the relevant ingress Compose overlay when restarting a server deployment. The Linux CI job exercises this flow on a disposable stack and starts the restored agent to verify an existing Chromium session, workspace file, and an encrypted vault credential.

## Upgrade a VM

Record the current commit and take a backup before deploying. Fetch and check out the published commit you intend to run, then rebuild the same Compose services with the same ingress configuration. Existing `.env`, database, home, and workspace volumes remain in place. Agents pick up a new guest image when restarted. A computer that never finished starting picks it up at its next start.

If you upgraded from 1.6.0 through 1.9.0 to a release from 1.10.0 through 1.17.0 and the workspace answers every message with **Request failed**, upgrade to 1.17.1. Those releases skipped the database columns added since 1.9.0, and 1.17.1 adds them when it starts. No data was lost.

Upgrading to 1.19.0 or later creates the volume of the [shared folder](#shared-folder). Agents that exist before 1.19.0 can read and change it after an upgrade to 1.23.0 or later. An upgrade to 1.19.0 through 1.22.x made them read-only, and they keep that until you change it in their settings. A computer that runs through the upgrade gets the folder at its next start. To keep the folder from all agents, turn it off under **Settings → Shared folder** after the upgrade. No computer has it before that, because none was started with it.

If you upgrade from a version without **Files**, restart each running agent to install the workspace transfer helper. The existing workspace and Chromium profile remain attached.


For a backup-based rollback, stop the upgraded instance and keep its volumes intact. Restore the pre-upgrade backup and original vault key on a clean deployment of the recorded commit. For releases that predate the migration lock, run `docker compose up -d --build --wait api` before starting the dispatcher so the API finishes database startup first. Include the same deployment overlays in both commands. Verify owner sign-in, an existing browser session, an agent file, and a vault connection before switching traffic back. Changes made after the backup remain on the upgraded deployment until you recover them separately.

The **Install, upgrade and rollback rehearsal** GitHub workflow seeds an agent on a pinned previous commit, verifies its workspace after migration, and repeats the check after restoring the pre-upgrade backup on the old commit.


## Encrypted off-site backups

Install restic on the Docker host. Set `RESTIC_REPOSITORY` or `RESTIC_REPOSITORY_FILE` for an owner-controlled S3-compatible bucket or SFTP repository, and set `RESTIC_PASSWORD_FILE` to a mode-600 file. Run `restic init` once. Keep the restic password and original OpenBorg `.env` in a separate recovery store. Leave staging space for a complete plaintext archive on a trusted disk, or set `TMPDIR` to an encrypted filesystem. [Restic repositories and backends](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html)

- **One agent.** Stop its computer and finish or cancel its current run. With the API still running, execute `bin/openborg backup-offsite AGENT_UUID`. Find the snapshot ID with `restic snapshots --tag openborg-agent-AGENT_UUID`.
- **Entire installation.** Stop all agent computers and run `docker compose stop api dispatcher runtime`, leaving the database running. Execute `bin/openborg backup-offsite`. Find the snapshot ID with `restic snapshots --tag openborg-installation`. Restart the Compose services afterward.
- **Restore.** Start just the database on the recovery host and build the matching OpenBorg images. Use `bin/openborg restore-offsite SNAPSHOT_ID AGENT_UUID` to import one agent, or `bin/openborg restore-offsite SNAPSHOT_ID` for a fresh installation. The same agent ID and volumes must be unused. Whole-installation recovery needs a fresh database and the original deployment settings and vault key. Run `restic check --read-data` to verify repository integrity.
- **After restoring one agent.** Its computer state, browser profiles, conversation runs, usage, budgets, and routine records are available. Reconnect credentials and integrations before resuming work or routines. Cross-agent relationships and installation credential records require an installation restore.

Use host scheduling to invoke the same backup commands. Review snapshot retention with `restic forget --dry-run` before applying a retention policy. [Restic restore](https://restic.readthedocs.io/en/stable/050_restore.html) · [Restic retention](https://restic.readthedocs.io/en/stable/060_forget.html)

## Sync selected files

Create or select a private repository. Use a scoped GitHub credential with repository content access and authenticate with `gh`, or supply a scoped Gitea token through `GITEA_TOKEN_FILE` and set `GITEA_USERNAME`. Start the agent’s computer and run:

```bash
bin/openborg sync-files AGENT_UUID https://github.com/OWNER/PRIVATE_REPO report.txt "notes final.txt"
bin/openborg sync-files --push AGENT_UUID https://github.com/OWNER/PRIVATE_REPO report.txt "notes final.txt"
```

The first command prints file checksums and the destination. The second copies the selected files to `openborg/AGENT_UUID` and rechecks privacy before pushing. Use your HTTPS Gitea URL for a Gitea repository. Each file must be a named top-level workspace file of up to 4 MiB. The branch retains previously synced files. Browser profiles, global credentials, and raw run history are handled by encrypted backups. [GitHub repository API](https://docs.github.com/en/rest/repos/repos#get-a-repository) · [Gitea API](https://docs.gitea.com/api/1.26/)
