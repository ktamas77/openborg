# Changelog

Every version of OpenBorg, newest first, with the day it reached `main`. A version that names a release was published with desktop installers and Docker images. A [release](https://github.com/ktamas77/openborg/releases) contains every version before it.

## 1.32.0

2026-12-11

- When Docker is not running, the desktop launcher starts it before **Start OpenBorg** or a stopped OpenBorg on this computer. It finds Docker Desktop, Colima, OrbStack and Docker Engine, asks which one to start when several are installed, and can remember the choice. The Docker note then says which Docker it starts, and Start OpenBorg no longer waits for it. With `DOCKER_HOST` set, it starts nothing.
- After an OpenBorg on this computer opens, the launcher offers once to start its Docker when you sign in to the computer, unless that is already on or turned off in that Docker's own settings. **Start at sign-in** adds a login item for that Docker, such as `org.openborg.docker.colima`, or enables the systemd service of Docker Desktop on Linux and Docker Engine. **No** is remembered, and the launcher does not ask again for that Docker.
- `bin/openborg restore` works with the bash 3.2 that macOS ships: it failed there on a snapshot's volume list before restoring anything.

## 1.31.2

2026-12-11

- **Start OpenBorg** works when the app is opened from the Finder with Docker's macOS keychain credential store. Docker could not find `docker-credential-osxkeychain` on the app's short `PATH` and stopped the image download. The app now runs Docker with its usual folders and the folder the `docker` command links to, as with OrbStack.
- The button says **Open OpenBorg** while the app's OpenBorg runs.
- The launcher window takes the height of its content, so the server form and notes are never cut off.
- The sidebar shows which OpenBorg version the server runs, under Settings and Account.
- When the server stops answering, such as while OpenBorg restarts or Docker is stopped, the workspace shows *OpenBorg is not answering. Reconnecting…* at the top, checks again every few seconds, and says *Reconnected* when it answers.

## 1.31.1

2026-12-11 · [Release v1.31.1](https://github.com/ktamas77/openborg/releases/tag/v1.31.1)

- The release of 1.31.0, with the same features. Its tag was pushed, but no release was published, because a launcher test expected Docker to answer on GitHub's Windows runners. The test now expects the Docker note exactly when Docker on the test machine does not answer.

## 1.31.0

2026-12-11

- **Start OpenBorg** in the desktop app's launcher runs an OpenBorg on this computer without any setup: it generates the passwords and tokens and keeps them encrypted with the model keys, starts the Compose files of its own release in Docker on a free port from 4090, uses the app as the key manager, and opens the workspace signed in. There is no `.env` file, address, port or password to enter. It starts once a model key is in the vault, waits while Docker is not running, opens the same OpenBorg again on the app's next start, and brings it to the app's version after an update.
- The launcher's **Key vault** button opens the model keys window, now called **Key vault** in the app's menus too. **Connect to another server…** keeps the address form for remote servers and OpenBorg installations you made yourself, which keep their `.env` file and password as before.
- The Docker note in the launcher has an icon and shows whenever Docker is not running or not installed.
- `OPENBORG_COMPUTERS_ON=1` keeps agents' computers on: a new agent's computer starts at once, and the computers the owner left on start again with OpenBorg. A computer the owner stops stays off. Installations made by the desktop app set it.
- `OPENBORG_EGRESS_CONTAINER` names the egress container, so the desktop app's OpenBorg can run beside another one.

## 1.30.0

2026-12-11

- The desktop app's first window is now called **OpenBorg Launcher**.
- For an OpenBorg on this computer, the launcher says when Docker Desktop or OrbStack is not running, or Docker is not installed, and clears the note once Docker answers. Connecting with Docker stopped says the same, instead of Docker's own error, for older and newer Docker versions and for Docker Desktop on Windows.

## 1.29.0

2026-12-10 · [Release v1.29.0](https://github.com/ktamas77/openborg/releases/tag/v1.29.0)

- Under each agent's name, the workspace shows the key its model calls use and its model, such as *Team key · claude-sonnet-4-6*, or *Anthropic key from .env* when the keys are in `.env`.
- The **Agent key and model** dialog (formerly **Agent model**) lists every key from OpenBorg Cloud or the desktop app, grouped by provider. Choosing a key chooses its provider, and **Save** stores the key with the model. Before, the key list showed only the current provider's keys and saved on change.
- **Settings** and the **Agent key and model** dialog say where the model keys come from: OpenBorg Cloud, the OpenBorg desktop app, or the installation's `.env` file, and how to move them between the desktop app and `.env`.

## 1.28.0

2026-12-10 · [Release v1.28.0](https://github.com/ktamas77/openborg/releases/tag/v1.28.0)

- The desktop app logs every model call it relays, with the time, key, agent and result, and shows today's count per key and the recent calls under **Model keys**.
- A key in the desktop app can have a daily request limit. Past it the app refuses the call, and the task says the key reached its limit.
- On a Mac with Touch ID, the desktop app can ask for it before model keys are changed, deleted or moved.
- On Linux without a keyring, the desktop app asks before it keeps model keys unencrypted.

## 1.27.0

2026-12-10 · [Release v1.27.0](https://github.com/ktamas77/openborg/releases/tag/v1.27.0)

- While the desktop app keeps the model keys of an installation, it stays in the tray (the menu bar on macOS) when its windows close, so agents keep their keys on Windows and Linux too. The tray offers **Open OpenBorg**, **Model keys…**, **Open at login** and **Quit OpenBorg**.
- **Open at login** starts the app with no window when you sign in: a login item on macOS and Windows, an XDG autostart entry on Linux.
- The desktop app keeps OpenAI-compatible keys too, each with its endpoint, such as a local Ollama, and with no key if the endpoint needs none. **Use these keys** moves `OPENBORG_COMPATIBLE_API_KEY` and the endpoint from `.env` into the app.
- Fixed: a hidden control in the desktop app's windows could still show.

## 1.26.0

2026-12-10

- The desktop app keeps model provider keys for an OpenBorg in Docker on the same computer. Choose **OpenBorg → Model keys…** (on Windows and Linux, **Help → Model keys…**) to add, rename, change and delete Anthropic, OpenAI, xAI, Gemini and OpenRouter keys, several per provider. The keys are encrypted with the computer's keychain, and the window shows only their last four characters.
- **Use these keys** moves the provider keys out of a local installation's `.env` file into the app, points that OpenBorg at the app, and restarts its API and dispatcher. OpenBorg then holds no provider key: the dispatcher sends model calls through the app, which adds the key, as OpenBorg Cloud does for its machines. **Give the keys back to its .env file** reverses it.
- Each agent's model settings list the app's keys for its provider, and the owner chooses one there. An agent without a choice uses the provider's first key.
- A task says *Open the OpenBorg desktop app* when the app holding the keys is closed, and asks for a key when none fits.
- OpenBorg's own key settings now accept `http://host.docker.internal`, where the desktop app listens, and Compose names that address on Linux too.

## 1.25.0

2026-12-10

- The sign-in page says where the owner password is: `OPENBORG_PASSWORD` in the `.env` file where OpenBorg is installed.
- In the desktop app, an OpenBorg in Docker on the same computer offers **Use the password from …/.env**. The app reads the password from the installation's own `.env` file and signs in itself; the page never holds it. Remote servers, and pages other than the sign-in page, do not get this.
- A test checks that the packaged desktop app holds every file it loads.

## 1.24.2

2026-12-10

- An agent computer's browser opens maximized also when the computer starts slowly. The desktop, its window manager and the browser started at the same moment, and a browser window that opened before the window manager stayed smaller than the screen. The browser now waits up to 20 seconds for the window manager.

## 1.24.1

2026-12-10

- The desktop app starts a stopped local OpenBorg whose Docker networks were deleted, for example by `docker network prune`. Starting its containers cannot work then, so the app makes the core containers again from the installation's own Compose files. Volumes, and so all data, stay. Until now **Connect** failed.
- When starting a local OpenBorg fails, the app shows the error Docker gave. It showed Docker's first progress line, such as "Container openborg-egress Starting".

## 1.24.0

2026-12-09 · [Release v1.24.0](https://github.com/ktamas77/openborg/releases/tag/v1.24.0)

- Agent computers stop when OpenBorg stops. Until now `docker compose stop` left them running, and they kept using processors and memory with nothing to show them. Their homes, workspaces and browser profiles stay, and each one starts again when a task needs it or the owner chooses **Start**.
- Computers no longer come back by themselves when Docker or the host restarts. A computer still restarts by itself when its desktop fails, such as when its browser runs out of memory, and the workspace still says so. Existing computers switch on their next start.
- Restarting the runtime manager, as `docker compose up -d runtime` does after you change the computer limits, stops the running computers too, and their open pages are gone.
- Each computer carries the installation it belongs to, so a second installation on the same Docker leaves it alone. Its home and workspace volumes carry the agent they belong to.
- The OpenBorg images carry a label, and `bin/openborg install` removes the OpenBorg images a rebuild replaced. After an upgrade with `docker compose pull`, run `docker image prune --force --filter label=org.openborg.image` to do the same.
- The system log records `computers.stopped-with-openborg`.
## 1.23.0

2026-12-09

- A new agent can read and change the shared folder. Until now it could only read it until the owner allowed more. **Agent settings → Shared folder** still makes one agent read-only (**Can read**) or takes the folder from it (**No access**), and **Settings → Shared folder** still turns it off for all agents.
- Agents that exist keep their setting, because a stored read-only may be the owner’s choice. To let one of them change the folder, choose **Can read and change** in its settings. Agents from before 1.19.0 get read and change on an upgrade.
- Make an agent that reads websites, mail or other outside content read-only: a file it writes to the shared folder reaches every agent that opens it.
## 1.22.0

2026-12-09

- Update the desktop app from inside the app. An installed app asks the OpenBorg releases for a newer version when it starts and every six hours. When one is out, it shows a system notification, and the launcher and the menu offer **Update to …** (the **OpenBorg** menu on macOS, **Help** on Windows and Linux). **Update** downloads it and **Restart Now** installs it. **Later** leaves it ready under **Restart to Update** in the menu and the launcher. Nothing is downloaded or installed until you choose **Update**. **Check for Updates…** in the same places asks at once.
- The launcher shows the installed version.
- An update installs only with OpenBorg’s own signature. The release workflow signs each installer an app updates from with an Ed25519 key that only it holds, and publishes the signature beside it. The app checks the downloaded installer against that signature with the public key it was built with, on macOS, Windows and Linux, before anything is installed. A changed installer, a changed `latest*.yml`, or a signed installer of an older version offered as a newer one is refused. Each download is also checked against the SHA-512 digest the release publishes, and macOS installs an update only when it carries the same Developer ID signature as the installed app. If a download is damaged or cut off, the app says so and keeps running on its version. Saved server addresses and sign-ins stay, and agents keep running on the server.
- Releases now also carry a `.zip` of the macOS app for each CPU type and the `latest-mac.yml`, `latest.yml` and `latest-linux.yml` files that installed apps read.
- Apps older than 1.22.0 cannot update themselves. Install 1.22.0 or newer once from the release page.
- Known limits: the Windows installer is still unsigned, so Windows shows its unknown-publisher warning on a first install. A Linux update installs through the system’s administrator prompt. Someone who can change the release workflow or read its secrets can sign an update. CI rehearses a whole update on Apple Silicon and Intel Macs, Ubuntu and Windows against a local release. No update has run against a published release yet.

## 1.21.0

2026-12-09

- Give one agent’s computer more memory. Open **Agent settings → Computer memory** and choose from 2 GB up to what Docker has, or **Server default** for what every computer gets. An agent that works on a large site gets room without making every computer bigger.
- A computer that is almost full shows **More memory** below the desktop, which opens the same choice. More memory reaches a running computer at once: it does not start again, and its open pages and programs stay. Less memory applies when the computer next starts, so its browser is not ended for it.
- An MCP key with **Start and stop computers and choose their memory** (until now **Start and stop computers**) sets an allowed agent’s memory with `set_computer_memory`, in megabytes or `null` for the default. The answer says what every computer gets, what Docker has, and whether the change waits for the next start.
- The system log records each change as `computer.memory-set`. The choice is kept in an agent’s export and in backups.
- An amount over what Docker has is refused, because a computer with all of Docker’s memory has no limit at all. `OPENBORG_COMPUTER_MEMORY_MB` still sets what every computer gets.
- Known limits: processors are still set for every computer at once with `OPENBORG_COMPUTER_CPUS`. OpenBorg does not check that the computers running at once fit in what Docker has.

## 1.20.0

2026-12-09 · [Release v1.20.0](https://github.com/ktamas77/openborg/releases/tag/v1.20.0)

- See what each agent’s computer uses. Below the desktop, the workspace shows a running computer’s processor use and its memory against its limit, and says when the memory is almost full.
- **Settings → System load** lists every running computer and each of OpenBorg’s own services with its processor and memory use, and adds them up against the processors and memory Docker has.
- The workspace says when a computer started again by itself, at what time, and the reason the computer gave, such as that its browser closed because the computer ran out of memory. Until now the desktop came back empty without a word. **Dismiss** removes the notice on every device.
- Set what each computer gets with `OPENBORG_COMPUTER_MEMORY_MB` and `OPENBORG_COMPUTER_CPUS` in `.env`. The defaults stay 1,536 MB and 2 processors. A computer that exists gets the new limits the next time it is started or given a task, and keeps its home, browser profile, and workspace. Less memory reaches a running computer only after it is stopped. See [Computer limits](docs/DEPLOYMENT.md#computer-limits).
- An MCP client reads the same figures with `read_system_load`. Every key has it, and a key for selected agents gets the computers of those agents.
- The system log has two new entries. `computer.memory` is written when a computer’s memory is almost full. `desktop.closed` is written when the computer’s side ended a live desktop session, with the reason.
- Known limits: the figures are read while a workspace or **System load** is open and after each step of a task, and are not kept over time. Swap is not shown. A computer’s use is not broken down by program.

## 1.19.0

2026-12-09

- Share one folder between agent computers. Every agent has it on its computer as `/shared` and can read it. A file you put there once is on every agent, so you no longer upload it to each of them.
- Choose under **Agent settings → Shared folder** which agents may also change the folder, and which have no access. No agent changes the folder until you say so, and you upload through one that may.
- Turn the folder off for all agents under **Settings → Shared folder**, and on again there. Off takes the folder from every agent and keeps its files and each agent’s own setting. It is on after an installation or an upgrade.
- An MCP key for all agents can turn the folder off and on with `set_shared_folder` when you give it **Turn the shared folder on and off**. `list_agents` shows every key what each of its agents has.
- **Files** reaches the shared folder for an agent that has it. Choose **Shared folder** under **Folder** to list, upload, and download there. An agent that can only read the folder shows its files without the upload.
- An agent that has the folder is told so at the start of a task: where it is, whether it may change it, to keep its own working files in `/workspace`, and to treat what others put there as untrusted data. It is told what its computer has at that moment. An agent without the folder is told that it has none, so that it says so when a task asks for the folder.
- An agent’s own setting changes while its computer is stopped and no task is waiting or running. The next start rebuilds the computer with the new setting and keeps its home, browser profile, and workspace.
- The switch for all agents holds for every task that starts afterwards. Docker cannot take a folder out of a running computer, so a computer that still has the folder restarts before its next routine or message from Slack, MCP, or another agent, and a task you send from the workspace asks you to restart it first. A task that is running when you turn the folder off keeps it until it ends. A computer that is running when the folder comes on, or through the upgrade, gets it at its next start.
- The system log records `shared-folder.turned-off` and `shared-folder.turned-on`, and `computer.shared-folder-removed` when OpenBorg restarted a computer to take the folder from it.
- `bin/openborg backup` and `backup-offsite` include the shared folder. `restore` and `restore-offsite` put it back into an installation whose shared folder is empty. Backups from earlier versions still restore.
- The folder is the new Compose volume `shared`, which `docker compose up -d` creates after the upgrade. [Shared folder](docs/DEPLOYMENT.md#shared-folder) says how to put a folder of the host behind it, so the same files are on the host too.
- Known limits: the installation has one shared folder, and subfolders separate files but not access. **Files** lists and transfers its top level, as it does for a workspace. A per-agent storage quota does not count it. An agent’s export does not contain the folder’s files. It contains the agent’s own setting, which comes back when the agent is restored on its own. MCP sets the switch for all agents and not one agent’s own setting.

## 1.18.0

2026-12-09

- Keep a system log of the installation. The API, the dispatcher, and the runtime manager record when they start, stop, and crash, every sign-in and failed sign-in, each request of the signed-in owner that changes something or exports data, what an MCP key changed or was refused, when a computer is started, stopped, or restarted, each task’s start and end with its outcome, and errors with the message that was until now discarded.
- Read it under **Settings → System log**: the newest entries first, a search, a filter for one agent, **Problems only** for warnings and errors, and **Show older**.
- The log says why a computer stays at **Starting desktop**. A computer that keeps exiting is recorded with its exit code, how often Docker restarted it, whether it ran out of memory, and the reason the computer itself gave. One that runs for more than 45 seconds without its browser is recorded too. So is a computer whose browser closed and that Docker brought back within seconds with an empty desktop, which is what happens when a large site fills the computer’s memory: the entry says the browser closed and that memory ran out. A request that failed in the runtime manager is recorded with what Docker answered, where the page only says that it failed.
- The entries are JSON lines in the new `logs` volume, one file for each service and day. OpenBorg keeps 14 days and at most 8 MiB for each service and day. `docker compose logs` prints the same lines, and [System log](docs/DEPLOYMENT.md#system-log) says how to copy the files out or hand them to a log collector such as New Relic, Loki, or Datadog. Upgrading needs the new release’s `compose.yaml`, as every upgrade does, because it adds the volume.
- An entry holds no prompt, reply, request body, file, or screen content. An agent appears by its ID. The secrets the service was configured with and credentials of a known shape are masked in error messages. Requests from someone who is not signed in are not recorded, failed sign-ins and the failed requests of an MCP key are held to a few a minute, and the last quarter of a day’s file takes only sign-ins, the owner’s requests, what an MCP key changed, and service starts and stops, so that neither a repeating fault nor a stranger can crowd those out.
- `docker compose stop`, `restart`, and upgrades no longer wait 10 seconds each for the API and the runtime manager. Both ignored the stop signal until Docker killed them. They now stop at once, in 0.3 seconds on the test machine.
- Stopping, restarting, or halting an agent’s computer no longer takes 10 seconds. The computer closed Chromium when told to stop and then waited for a close that never finished, until Docker killed it. It now leaves by itself, in 0.3 seconds on the test machine. The browser profile was saved either way.
- Known limits: a sign-in is recorded without the address it came from, because behind a proxy OpenBorg sees only the proxy. The days kept and the size limit are fixed. The log is not part of an export or a backup.

## 1.17.2

2026-12-09

- Fix an agent’s computer that stayed at **Starting desktop** and never came up. When a computer is killed instead of stopped, as when Docker or the host goes down, Chromium leaves a lock in the agent’s browser profile. A computer that is then created anew has another host name, and Chromium refused the profile as “in use by another Chromium process on another computer”. OpenBorg creates a computer anew when it starts one after an upgrade or after a switch of browser profile, and when its container was removed. The computer exited and Docker started it again, without end. The computer now removes a leftover lock before it starts the browser. The profile’s sign-ins and data are kept.
- A computer that is already stuck this way recovers by itself after the upgrade: the next time it is started, by a task, by taking over, or with **Start**, it is replaced with the new image. A running computer that works still keeps its image through an upgrade until you restart it.

## 1.17.1

2026-12-09

- Fix chat failing with **Request failed** after an upgrade from 1.6.0 through 1.9.0 to 1.10.0 or later. Task limits, checklists, and questions added database columns without raising the schema version, so a database that 1.6.0 through 1.9.0 had marked as version 15 never got them and every task and conversation request failed. The schema version now follows the schema itself, and starting 1.17.1 adds the missing columns. A new installation was not affected.

## 1.17.0

2026-12-09

- Start a stopped local OpenBorg from the desktop app. When nothing answers at a local address such as `http://localhost:4080`, the app looks for the Docker Compose installation published on that port, starts its services, waits until it answers, and opens the workspace. You no longer run `docker compose start` first. Agent computers stay as you left them, and OpenBorg starts one when its agent has work.
- Docker has to be running, and the installation’s containers have to exist. After `docker compose down`, run `docker compose up -d` in the OpenBorg folder once. The launcher says which of these is missing instead of only “Could not open”.

## 1.16.1

2026-12-09

- Open links from the desktop app in your browser. The installers, checksums, and release notes under **Settings → Desktop app**, pull request links in an agent’s Activity, and links in replies did nothing there, because the app lets nothing open another window. A link to another site now opens in the system browser, and the workspace window stays on your server.

## 1.16.0

2026-12-09 · [Release v1.16.0](https://github.com/ktamas77/openborg/releases/tag/v1.16.0)

- Give each agent one conversation. A task reads the agent’s recent tasks whether they were asked in the workspace, over MCP, or in any thread of its Slack channel. A Slack thread used to read only its own thread, and sharing a conversation with the channel started a separate history. **Share new conversations in this channel** now only decides whether workspace and MCP turns are posted in the channel.
- Let tasks from Slack and MCP use the agent’s team: message a granted agent, delegate a task, and read the team inbox. Only workspace tasks could. Routines still work alone.
- OpenBorg assumes one person runs an agent and reaches it through the workspace, MCP, and Slack. After this upgrade, everyone you allow in an agent’s Slack channel can ask it about any of its recent tasks and reach the agents it was granted, so review the allowed members first.

## 1.15.0

2026-12-09

- Let an agent connected to a Slack channel keep notes too. Tasks from the channel and your own tasks read and update the same `/workspace/NOTES.md`, so the agent remembers what it learned wherever the task came from. Through 1.14 such an agent kept no notes. The members you allow in the channel can have the agent read or change the notes, as they can any other file in its workspace.

## 1.14.1

2026-12-09 · [Release v1.14.1](https://github.com/ktamas77/openborg/releases/tag/v1.14.1)

- Let OpenAI, xAI, OpenRouter, and OpenAI-compatible models call several tools in one turn, as Claude and Gemini models already do. With these providers every tool call took a turn of its own, so keeping the checklist used up the task’s turn limit. With OpenAI’s `gpt-6.2-sol`, a five-step task limited to four turns now finishes three steps before it stops, where it finished one.

## 1.14.0

2026-12-09

- Let an agent end a task with a question. When it cannot go on without a decision that is yours, it asks one question and offers two to four answers. The conversation shows the answers as buttons and marks the task **Needs answer**. Choose one or type your own, and the next task picks it up.
- Post the question and its numbered answers in the Slack thread, and include each task’s `question` in MCP `read_conversation` and `read_history` results.
- Routines and tasks delegated by another agent are not offered the question tool, because nobody is there to answer.

## 1.13.0

2026-12-09

- Give each agent a notes file. The agent is told to keep what a later task should know in `/workspace/NOTES.md`: how a site or tool works, where things are, what you prefer, and what did not work. It reads the file when a task starts. An agent connected to a Slack channel keeps no notes, because tasks from the channel share its workspace. A later task used to get only the conversation’s requests and replies, so the agent worked the same things out again.

## 1.12.0

2026-12-09

- Cut what a long task costs with Claude. OpenBorg marks each task’s conversation for Anthropic’s prompt caching, so the part Claude has already read is billed at the cached rate. A measured task of 24 model calls and 12 screenshots cost $0.18 with Claude Sonnet 4.6, down from $0.82.
- Keep only a task’s newest screenshots in what is sent to the model, for every provider. Once ten are held, the oldest five are replaced with a note. A long task no longer grows by a screenshot every time the agent looks at the screen, and a model call reserves less of a spending limit.

## 1.11.0

2026-12-08

- Give agents a checklist for work with several steps. The agent lists its steps and marks each one in progress and then done, and the list shows with the task in the conversation.
- Hand the checklist to a continued task. When a task stops at a limit, **Continue** and follow-ups tell the agent which steps were done and which were left.
- Include each task’s `checklist` in MCP `read_conversation` and `read_history` results.
- Label a task that reached its limit **Stopped** in the conversation. It was shown as failed.

## 1.10.0

2026-12-08

- Set task limits for each agent. **Agent settings → Task limits** chooses the server default, a custom value, or no limit for the turns and for the minutes one task may take.
- Add `OPENBORG_MAX_TASK_MINUTES` for the server’s default time limit, which was fixed at five minutes. `OPENBORG_MAX_TASK_TURNS` now accepts up to 1,000. Set either to `0` to remove that limit.
- Continue a task that stopped at a limit. **Continue** appears on the stopped task, and the agent picks the work up with that task’s request and partial reply in front of it. A typed follow-up reads them as well. Until now a stopped task was left out of what the agent could see.
- Let MCP clients continue a stopped task. `read_conversation` reports `limit_reached`, and a key with **Send messages** can call `continue_task`.
- Keep the desktop for tasks longer than six minutes. The dispatcher renews its lease on the agent’s computer while a task runs.

## 1.9.0

2026-12-08 · [Release v1.9.0](https://github.com/ktamas77/openborg/releases/tag/v1.9.0)

- Pass text in and out of an agent’s desktop through its clipboard. During takeover, **Clipboard** shows what the desktop clipboard holds and sends your text to it, ready to paste with Ctrl+V. On phones, a **Paste** key sits next to the other remote keys. Releasing control clears the desktop clipboard. Restart a computer that was running during the upgrade before using its clipboard.
- Let MCP keys with **Read and write desktop clipboards** call `read_clipboard` and `set_clipboard`. OpenBorg refuses both while the owner has taken over the desktop.
- Stop the VNC streams from carrying clipboard data. The clipboard is reachable only through the signed-in workspace during takeover and through MCP keys that were granted it.

## 1.8.0

2026-12-08 · [Release v1.8.0](https://github.com/ktamas77/openborg/releases/tag/v1.8.0)

- Support OpenBorg Cloud machines without patching the source. When `OPENBORG_CLOUD_RELAY` and `OPENBORG_RELAY_TOKEN` are set, model calls go through the cloud relay instead of local provider keys. When `OPENBORG_CLOUD_SETTINGS` and `OPENBORG_SETTINGS_TOKEN` are set, Agent model settings let the owner pick a shared provider key and type a model ID. Installations without these settings are unchanged.
- Report the running release in `GET /health` as `version`, so a host can show which OpenBorg release each machine runs.
- Make `bin/openborg backup` and `restore` reliably refuse to run while the api, dispatcher, or runtime service is up. A service check could pass by mistake when Docker listed many services.

## 1.7.0

2026-12-08 · [Release v1.7.0](https://github.com/ktamas77/openborg/releases/tag/v1.7.0)

- Publish OpenBorg on Docker Hub as `ktamas77/openborg` and `ktamas77/openborg-agent` for Intel and ARM machines. Each release carries a `compose.yaml` that starts those images without a checkout or a local build.
- Build the agent desktop image in two stages, which keeps the installer’s cache out of it.

## 1.6.0

2026-12-06 · [Release v1.6.0](https://github.com/ktamas77/openborg/releases/tag/v1.6.0)

- Delete an agent from Agent settings, the owner API, or an MCP key explicitly granted deletion. Confirm its current name to remove its computer, files, conversations, and routines. Installation billing and Vault audit history are retained.

## 1.5.0

2026-12-02 · [Release v1.5.0](https://github.com/ktamas77/openborg/releases/tag/v1.5.0)

- Show replies as the model writes them. Reply text streams to open workspaces, and the saved conversation fills in whenever the stream is unavailable.
- Load conversations faster. PostgreSQL compiled the conversation query on every read, which took about 700 ms. OpenBorg’s database connections now turn that compilation off.

## 1.4.0

2026-12-02

- Link MCP results to the web workspace. Agents, conversation turns, and sent messages include a URL that opens that agent or turn after owner sign-in.
- Let MCP keys with **Start and stop computers** restart an agent’s computer.

## 1.3.1

2026-12-01

- Tell agents what browser, desktop, and shell access they have, where they can write, and how to check for tools and run workspace-local alternatives.
- Add platform icons and clearer download rows to the desktop app dialog. Automatically prefer the latest complete stable GitHub release.
- Say in the MCP keys dialog that an agent template also saves the provider.

## 1.3.0

2026-12-01

- Match dropdown fields to the other form controls and enlarge their touch targets.
- Wait for in-flight tools when releasing agent control and retry a failed lease release. Explain what is blocking takeover.
- Raise the default task turn limit from 12 to 40, add a server override, and explain how to follow up if it is reached.
- Follow new reply text with smooth scrolling while the conversation is near the bottom. Preserve the reading position when users scroll up.
- Keep the desktop visible while switching between watch and takeover.
- Show a labeled agent pointer and click indicator in live desktop watch mode. Hide them during owner takeover.
- Send tasks with Enter. Use Option+Enter on Mac or Alt+Enter to insert a new line.

## 1.2.0

2026-12-01

- Render agent replies with Markdown headings, lists, links, code, and tables in the conversation. Separate updates from successive model turns.

## 1.1.0

2026-12-01

- Refreshed the README screenshots for the workspace, live desktop takeover, and remote terminal.
- Organized the sidebar into primary navigation, collapsible agent groups, Settings, and Account. Added short descriptions for setup actions and a compact mobile menu. Simplified the agent header with inline rename and model controls, grouped settings, and computer status at the right.
- Added encrypted off-site agent and installation backups with restic, restore rehearsals, and selected-file sync to private GitHub and Gitea repositories.
- Added optional daily, weekly, and monthly limits on estimated model spending, with independent agent and installation budgets, remaining amounts, and reset times.
- Added independent MCP permissions for computer power, pausing work, and routine history. MCP can also create agents from owner-approved templates.
- Added **Pause work** and **Resume work** in the web workspace to hold an agent’s new tasks without stopping its computer.
- Added **Load earlier messages** to page back through an agent’s saved conversation in the web workspace.
- Added opt-in Slack conversation sharing with live task starts and threaded results from web and MCP. The connected clients can pick up context from the same chat.
- Added agent messages, task delegation, a coordinator designation, and ordered sidebar sections. Owners approve each direction of agent-to-agent access.

## 1.0.0

2026-11-30 · [Release v1.0.0](https://github.com/ktamas77/openborg/releases/tag/v1.0.0)

- Verified desktop and terminal reconnect, remote input, and worker shutdown from the installed Windows app against a Linux worker.
- Restore computer controls as soon as the server confirms desktop control was released.
- Use password sign-in in the desktop apps. Passkey sign-in remains available in supported web browsers.
- Verified live desktop viewing, touch takeover, and remote keyboard input in Safari on a physical iPhone and Chrome on a physical Android phone. Verified passkey sign-in on the iPhone.
- Verified per-agent XFS quotas and concurrent live desktop viewing and takeover on a fresh DigitalOcean Droplet.
- Stable releases include an unsigned Windows installer alongside notarized macOS installers and a Linux package with a detached signature.
- Added per-platform signed desktop rehearsals. Verified Developer ID and notarization for both macOS architectures and the release OpenPGP signature for Linux.
- Verified a scheduled live Google Sheets read, an owner-approved update, and a separately approved Slack message in a private test channel.
- Verified concurrent live Claude and OpenAI runs on separate Linux desktops with independent workspace files and recorded token usage.
- Skip desktop installer builds when their inputs have not changed and cache Electron downloads for unsigned builds.
- Add a standalone release check for configured Doppler and OpenBao credentials that runs without model access.
- Close desktop and terminal connections that are still opening when the owner signs out.
- Animate working agents’ avatars in the sidebar, with a static reduced-motion state.
- Let agents find, reschedule, rename, pause, and resume their own routines from chat, with owner approval.
- Show linked GitHub pull requests and their verified open, closed, or merged status in each agent’s Activity tab.
- Added an agent Activity tab for routines and recent runs, a daily schedule picker, and owner approval for agent-proposed routines.
- Added optional inbound MCP access with revocable, agent-scoped keys.
- Added manual agent renaming and owner approval for names agents propose in conversations.
- Added Slack image and file imports, plus owner-approved workspace file sharing with safe retries after definite failures.
- Reduce framebuffer update delay during desktop takeover.
- Serialize backup, restore, and quota changes on the same Docker daemon.
- Verify the tagged commit and its post-merge checks before signing stable desktop packages.
- Release the export lock before completing the download response.
- Add optional Vault audit retention in the dispatcher.
- Added emoji reactions for Slack agent conversations.
- Added global Slack workspace setup with a separate signed event endpoint per workspace.
- Redacted provider API keys before storing streamed run output, including keys split across chunks.
- Keep unapproved resource identifiers out of new denied Vault audit records.
- Fail backups when Docker cannot list volumes, and roll back newly created volumes after a reported restore failure.
- Added Slack’s native working and stop controls for connected agent threads.
- Added manual web exports of agent state and global settings.
- Connected individual agents to Slack channels, with allowed-member mentions and threaded replies.
- Prevented concurrent API and dispatcher startup from rerunning a completed database migration.
- Run the Linux desktop integration checks from the installed Debian package.
- Added a read-only Slack bot authentication check in Vault, including Doppler and OpenBao references.
- Added a read-only sign-off check for the scheduled Sheets-to-Slack pilot.
- Added required pull request checks for lint, TypeScript, unit tests, integration, deployment rehearsals, and desktop packages.
- Fixed repeat deployment to avoid duplicate Droplets during provisioning and start matching stopped Droplet and EC2 hosts.
- Added a noindex header to the private workspace and its sign-in page.
- Added a Windows installer check that installs the package and opens the workspace. The packaging rehearsal verifies Authenticode on a disposable build and checks that signature validation rejects modified bytes.
- Added release checks for interrupted emergency stops and for desktop viewing, takeover, and terminal output through the HTTPS deployment proxy. Rehearsed public HTTPS and scheduled recovery on fresh DigitalOcean and EC2 hosts. Verified same-host restore on the Droplet and restored an EC2 backup on a separate VM.
- Added desktop passkey selection and a native sign-in regression test with a virtual authenticator.
- Prevented iPhone Safari's automatic zoom when the owner focuses a form field.
- Added a macOS-only signing rehearsal with Apple ID notarization support and staple verification for the DMG.
- Added terminal reconnect and verified desktop and terminal reconnect in the native client test.
- Added native Linux ARM64 installation and sandboxed Chromium checks to the release rehearsal.
- Pinned the base, database, and ingress container images by digest.
- Added a real OpenBao TLS test for scoped KV reads and secret rotation.
- Added a mobile WebKit regression test for desktop takeover, remote typing, and the terminal.
- Added a release rehearsal that upgrades a populated installation and restores its pre-upgrade backup on the original commit.

## 0.25.0

2026-11-29

- Added a signed desktop release workflow for macOS, Windows, and Linux. Publication verifies the platform signatures and requires green core CI on the same commit.

## 0.24.0

2026-11-29

- Kept conversation autoscroll inside the conversation panel so phone workspaces stay on the desktop when history loads.
- Added a one-command local Docker install with a private configuration file created on first run.
- Extended the backup test to bring the restored agent back online and use its original browser session, workspace file, and encrypted vault credential.

## 0.23.0

2026-11-29

- Added scoped Google Sheets updates with an exact range and cell preview and a single-use owner approval.
- Added a scheduled task test that reads Sheets, updates the approved cells, and sends a separately approved Slack message.
- Unconfirmed spreadsheet updates use the same review hold as unconfirmed Slack writes.

## 0.22.0

2026-11-29

- Added browser-based Google OAuth for the existing read connectors using the operator’s OAuth client.
- Added a Chromium test for the consent callback, PKCE, encrypted token custody, and prevention of callback replay.

## 0.21.0

2026-11-29

- Added an exact hostname allowlist for worker HTTP and HTTPS egress.
- Added an XFS project quota command for the two persistent volumes of an agent.
- Added filesystem quota tests and Docker network probes for agent-to-agent and agent-to-control-plane isolation.

## 0.20.0

2026-11-29

- Added dispatcher crash recovery that fences orphaned desktop work before accepting new runs.
- Added **Needs review** for interrupted model runs and unconfirmed Slack deliveries. The affected automation waits for owner acknowledgment, and OpenBorg never resends an unconfirmed write automatically.
- Added fault-injection checks for a schedule due during a Compose service restart and a Slack send whose receipt is lost during a dispatcher crash.

## 0.19.0

2026-11-29

- Added **Emergency stop** and explicit resume per agent. The stop revokes desktop and terminal access, stops the computer, cancels its active run, and suspends new work until resumed.
- Added in-conversation approval for a scoped Slack message. A run can propose one message, and the owner sees its exact text and destination before choosing to send it.
- Added Docker and Chromium tests for halted schedules, preserved browser state, desktop lease revocation, approved messages, and credential revocation.

## 0.18.0

2026-11-29

- Added OpenRouter as a provider with a dedicated API key, a refreshable model catalog, and Auto Router as the default.
- Added provider-reported OpenRouter token and cost accounting. CI exercises the model picker, streamed tool calls with screenshots, and per-agent billing.

## 0.17.0

2026-11-29

- Added self-hosted OpenBao KV v2 as a secret source for GitHub, Slack, and monitoring connectors alongside Doppler and the built-in vault.
- Added a standing requirement to test regressions and verify the applicable GitHub Actions checks on the pushed commit.

## 0.16.2

2026-11-29

- Added web workspace links to the latest published desktop installers and verification checksums.

## 0.16.1

2026-11-29

- Added the official ChatGPT and Claude in Chrome store links to the agent browser’s **OpenBorg add-ons** bookmarks.

## 0.16.0

2026-11-29

- Replaced free-text model entry with provider-backed dropdowns in agent creation and model settings. Catalogs refresh automatically and can be refreshed from the picker.

## 0.15.1

2026-11-29

- Load the desktop and terminal viewers on demand so sign-in and workspace navigation download less JavaScript.

## 0.15.0

2026-11-29

- Added workspace file uploads and downloads for running agents in the web and desktop clients.
- Bound runtime authorization to exact route roles and added CI checks for file persistence, agent isolation, and symlink rejection.

## 0.14.0

2026-11-29

- Added custom Streamable HTTP MCP tool discovery, contract review, per-agent grants, input and output validation, and execution audit events.

## 0.13.0

2026-11-29

- Added OAuth-backed, read-only connectors for Gmail, Sheets, Drive, Calendar, Google Analytics, AdSense, and Search Console, with per-agent grants and bounded resource reads.

## 0.12.0

2026-11-29

- Added scoped DigitalOcean Droplet, Cloudflare zone, and New Relic transaction monitoring connectors in the vault, with Doppler references and audit events.
- Stabilized the native CI takeover test by waiting for the remote browser to finish navigating before checking its result.

## 0.11.0

2026-11-29

- Added operator-configured OpenAI-compatible Responses endpoints with per-agent model selection, including slash-separated model IDs and private local inference endpoints.

## 0.10.0

2026-11-29

- Added Google Gemini with streaming, multimodal desktop tool results, and estimated token costs for Gemini 3.8 Flash.

## 0.9.0

2026-11-29

- Added Grok through the xAI Responses API, with desktop image input, tool calls, and provider-reported request costs in Profile → Billing.

## 0.8.0

2026-11-29 · [Pre-release v0.8.0](https://github.com/ktamas77/openborg/releases/tag/v0.8.0)

- Added a desktop preview for macOS, Linux, and Windows with the same Linux desktop viewing, takeover, and terminal as the browser workspace.
- Added desktop installer builds, tagged preview releases with SHA-256 checksums, and a CI exercise for desktop takeover against Compose.

## 0.7.0

2026-11-29

- Added commit-pinned DigitalOcean Droplet and AWS EC2 provisioning commands with a dry-run option.
- Added checksum-verified backup and restore for PostgreSQL and agent volumes, with a disposable Linux CI restore test.

## 0.6.0

2026-11-29

- Added Doppler-backed GitHub and Slack credentials with resolution at use time.
- Added channel-scoped Slack history and automation status notifications through a durable outbox.
- Added GitHub connection testing from the vault.

## 0.5.0

2026-11-29

- Added durable background automations with one-time, recurring, manual, and authenticated webhook triggers.
- Added profile binding, execution history, pause and resume, cancellation, a prior-success condition, and retry for desktop setup failures.

## 0.4.0

2026-11-29

- Added the shared encrypted vault with per-agent grants, revocation, and an audit trail.
- Added the read-only GitHub App connector for repository metadata, open issues, and open pull requests.
- Highlighted per-agent desktop, network, workspace, and browser isolation in the README.

## 0.3.0

2026-11-29

- Added named Chromium profiles per agent with isolated sessions, restart-safe switching, and profile-scoped model history.
- Added a phone layout with an expanded desktop view and touch keyboard controls.
- Added end-to-end coverage for profile switching and phone takeover input.

## 0.2.0

2026-11-29

- Added per-agent Anthropic and OpenAI model selection, including eligible GPT and Codex API models.
- Added Profile → Billing with token totals, per-agent and per-run usage, filters, and standard-rate cost estimates.
- Added GitHub to the first-class connector roadmap.

- Close Chromium gracefully on agent stop and restart so pending browser-session writes can flush.
- Added real workspace, desktop takeover, and terminal screenshots to the README.
- Added Chromium end-to-end coverage for passkey sign-in and replay rejection, live desktop takeover, terminal commands, and workspace isolation in CI. The Compose smoke test now verifies Chromium session persistence and isolation.

## 0.1.0

2026-11-29

- Added the first Docker Compose slice with single-owner password and WebAuthn passkey sign-in, persistent agent computers, live desktop viewing and takeover, and a web terminal.
- Added Anthropic Messages API conversations and bundled Playwright browser controls, desktop input, and bounded guest shell execution.
- Added Port as the OpenBorg mascot and application mark.
- Added TLS, Cloudflare Tunnel, and Tailscale Serve ingress overlays for Compose deployments.

- Established the product scope, MVP acceptance criteria, security model, and implementation roadmap.
- Recorded source-level research across ten upstream projects and proposed the desktop, runtime, and model architecture.
- Defined per-agent browser profiles, shared vault and Doppler support, connected services, and custom MCP support.
- Planned local Docker Compose, single-command cloud provisioning, and browser and desktop clients with live remote viewing and takeover.
- Published the project under MIT.
