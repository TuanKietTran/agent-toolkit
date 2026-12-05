# Remote control

Drive Claude Code, Codex and Pi on your own machines from a browser or phone, in the way Claude Code and Codex remote control work, with the server on your tailnet instead of a vendor's.

```
phone / browser ──https──> coordinator (your server, k3s) <──long poll── dac rc (your machines)
                           stores transcripts,                       runs the agents locally,
                           relays prompts and approvals              next to the code
```

Machines only connect outward. Code, agent sign-ins and provider keys stay on the machine; the coordinator runs nothing.

## Use it

With Tailscale on, open **https://agents.example.com**.

| To | Do |
|---|---|
| Sign in a browser | On the server: print a one-time link with `server.mjs login-link` inside the coordinator pod. |
| Sign in your phone | In a signed-in browser: **Open on phone**, scan the QR. |
| Serve a folder | On the machine: `dac rc --projects ~/Work`. The first run shows a pairing code; approve it in the browser. |
| Start a session | **New session**: machine folder, agent, project, this folder or a new git worktree, permissions. |
| Continue in a terminal | Session menu (⋯) shows `claude --resume …`, `codex resume …` or `pi --session …`. |
| Remove a machine | Machines list ⋯ → **Revoke this machine**. |

### Open on phone
**Open on phone** in a signed-in browser creates a one-time sign-in code (valid 10 minutes, stored hashed) and shows it as a QR code and link. Scan it once with Tailscale on. Opening the link removes the code from history and signs that browser in.

### Omarchy

Already paired and running as a user service that serves `~/Work`:

```sh
journalctl --user -u dac-rc -f          # what it is doing
systemctl --user stop dac-rc            # pause
dac service uninstall                   # remove (then revoke it in the browser)
```

### macOS

Needs Node 22+ and the agents you want on `PATH`. From a checkout that contains this feature:

```sh
packages/distributed-agent-chat/scripts/remote/install.sh
dac pair --server https://agents.example.com --name mac
dac service install ~/Work --projects --name mac     # or just: dac rc ~/Work --projects
```

The launchd path has not been run on a real Mac yet.

### `dac service`
`dac service install [folder] [rc options]` needs a paired machine (`dac pair`), uses `.` when no folder is given, and runs `dac rc` without the QR code. Linux and macOS only.
- Linux: writes `~/.config/systemd/user/dac-rc.service`, enables and starts it, and restarts it after a failure unless pairing was revoked or another dac took this folder. Logs: `journalctl --user -u dac-rc -f`. `loginctl enable-linger` keeps it running while you are logged out.
- macOS: writes `~/Library/LaunchAgents/dev.dac.rc.plist`, starts it at login and restarts it after a failure; logs in `~/Library/Logs/dac-rc.log`.
`dac service uninstall` stops and removes the service. It does not unpair the machine; revoke it in the browser.

## Permissions

| Mode | Claude Code | Codex | Pi |
|---|---|---|---|
| Full access (default) | every tool runs without asking; questions still reach you | `never` approvals, no sandbox | every tool runs without asking |
| Ask before acting | Claude's `default` mode | `untrusted` approvals, workspace-write sandbox | asks for every tool except read, grep, find, ls |
| Accept edits | `acceptEdits` | `on-request`, workspace-write | asks for everything except reads and edits inside the project folder |
| Plan only | `plan` | `on-request`, read-only sandbox | read-only tools |

Full access is the default. Agents then act with that machine user's permissions; choose Ask first for work that reads untrusted content.

No mode that skips approvals can be selected from a browser. Each agent still applies its own rules first: for example, Claude Code runs commands it considers read-only, and anything allowed in your `settings.json`, without asking. "Allow for session" is narrow: one exact command, or file edits as a group (Codex uses its own session approval).

**Stop** ends the turn and the commands it started. For Codex that means restarting its process; the next message resumes the thread.

## Compared with the vendors' remote control

| | Claude / Codex remote control | This |
|---|---|---|
| Pair a phone or machine | account sign-in, QR or pairing code | pairing code and QR, approved by you |
| Start sessions remotely, several at once, worktrees | yes | yes |
| Approvals, questions, plan review, stop, follow-ups | yes | yes |
| Relay and transcript storage | Anthropic / OpenAI | your server, tailnet only |
| Take over a session already open in a terminal | yes (`/remote-control`) | **no**; only the other direction (resume in a terminal) |
| Push notifications with the page closed | yes, native apps | **no**; browser notifications while a tab is open |
| Native app, attachments, model picker | yes | **no**; a web app that can be added to the home screen. Agents use the model configured on the machine |

If you only need Claude Code and are fine with Anthropic's relay, `claude remote-control` already does this with no server.

## Security

- **Sign-in:** an owner token (32+ random characters) or one-time links that expire in 10 minutes. Browser sessions are `HttpOnly`, `SameSite=Strict`, `Secure` cookies.
- **Machines:** each gets its own token when you approve its pairing code. It can only act on its own folders, and can be revoked.
- **What signing in is worth:** whoever is signed in can send tasks to every paired machine and approve them. Treat the owner token like an SSH key.
- **Transcripts** contain prompts and tool output, which may include sensitive data. They live in the coordinator's volume on the server; deleting a session removes them.
- **Coordinator sandbox** (`deploy/bourbon/k8s.yaml`): own namespace with the restricted Pod Security level, non-root, read-only filesystem, no service account token, no host mounts, no outbound network; inbound only from Traefik, Gatehouse and the node.
- **Route:** a private reverse-proxy route (`agents.example.com`, Tailscale only). Disable the route to take remote control offline.
- This sandbox covers the coordinator. Agents run on the machine with your user's permissions; approvals are the control there.

## Operate

```powershell
D:\services\remote-control\deploy.ps1     # build from the Omarchy checkout and roll out (data and token kept)
```

On a machine, after changing this code: `scripts/remote/install.sh && systemctl --user restart dac-rc`.

To try a changed coordinator without touching the live one, deploy a throwaway copy from the VM into the server's `dev` namespace with `kdeploy` (see `deploy/bourbon/dev.yaml`).

### Developer copy
From this package, in the dev VM:
```sh
kubectl create secret generic rc-dev-owner --from-literal=token=$(head -c32 /dev/urandom | sha256sum | cut -c1-48)
kdeploy -n rc-dev -f deploy/bourbon/Dockerfile -m deploy/bourbon/dev.yaml .
kdeploy open rc-dev 8080
```
Then open `http://localhost:8080`. Its data is thrown away with the pod.

## Develop

```sh
npm test                      # includes test/remote.test.ts: fake Codex and Pi processes, stubbed Claude SDK
npm run remote:server         # coordinator from source; set DAC_OWNER_TOKEN
npm run dac -- rc . --server http://127.0.0.1:8080 --agents mock     # scripted agent, no model calls
npm run build:remote          # self-contained bundles in dist/remote/
```

`src/remote/`: `server.ts` (coordinator), `machine.ts` and `cli.ts` (`dac`), `drivers/` (one per agent), `ui/`. It shares nothing at runtime with the room-based coordinator in `src/worker.ts`.

**Verified live on 2026-12-05** from Omarchy with Claude Code 2.1.337 (Agent SDK 0.3.337), codex-cli 0.174.0 and Pi 1.8.0: approving a command with all three, denying with Claude and Codex (Pi's deny path only against the fake), a Claude question, a Claude conversation resumed after restarting `dac rc`, Stop killing a running command with all three, and a reply from each through the published address. Codex's protocol is generated per version (`codex app-server generate-ts`); recheck it after Codex upgrades.

### Regenerating UI assets
`node scripts/remote/ui-assets.mjs` rebuilds `src/remote/ui/icons.js`, the Geist fonts and the licence files from `node_modules`, without network access. Run it after upgrading the icon or font packages, or after adding an icon name in the script.
