# Adding a second, third, or later Muse gadget for delegated work

This is the owner runbook for adding another Muse gadget so delegated work can run on more than one proxy.

## What one gadget is

- One proxy process is one paired gadget identity.
- Upstream rule: 'Do not use the same credentials concurrently in multiple processes or workers.'
- Different session_ids in one process can run at the same time, but they share one device identity.
- Different session_ids do not separate the Muse account. A second gadget is a second device identity, not a second account.
- Every gadget needs its own SDK token. Get one at https://gadgets.muse.ai/settings/sdk-tokens
- The tokens page says: 'Each token can be used by a limited number of devices.'
- The exact number is not shown without login, so a 2nd/3rd gadget may need a new token. The page needs the owner's Muse login.
- The Gadget SDK Terms apply: https://gadgets.muse.ai/sdk-terms

## Before you start

- Decide which machine will host the new gadget, and which port it will use.
- g1 already uses 8766. New gadgets use 8767, then 8768, and so on.
- Each gadget needs its own state_dir, its own proxy.toml, its own port, and its own api_key.
- Keep state files private: state_dir 0700, files inside it 0600.
- The pi4 steps below are owner steps. Lead cannot SSH to pi4: tailnet policy refuses SSH for user shin.

## 1. Pair the new gadget

This uses the Linux SDK, pinned commit e6fe5174092702ffddae6f90759a38d55a4ebae1.

1. On the host machine, run install.sh from the SDK linux/ directory. Pairing stays open for 10 minutes.
2. In the Muse app, go to Settings, then Devices.
3. Turn on Developer mode.
4. Choose Add Device.
5. Pick the device named MuseGadgetXXXXXX, where XXXXXX is the suffix shown for this gadget.
6. Accept the community-device prompt.
7. Wait until the app shows Paired.

To reopen pairing later on the same machine, run:

sudo musegadget pair

To replace the saved pairing on that machine, run:

sudo musegadget pair --force

Warning: --force REPLACES the saved pairing on that machine. A second gadget therefore needs a separate machine or user, or you must export the first pairing before you re-pair. See step 2.

## 2. Export the pairing into its own state_dir

1. Stop the gadget service on the host so the proxy owns the identity, not the service:

sudo systemctl disable --now musegadget.service

2. Copy the three identity files into a NEW state_dir for this gadget only:

- /var/lib/musegadget/identity.json
- /var/lib/musegadget/pairing.json
- /var/lib/musegadget/sdk_token

3. Set the new state_dir to 0700 and the files inside it to 0600.
4. Do not reuse the first gadget state_dir. Do not copy one gadget identity into two proxies.

## 3. Give the new gadget its own proxy config

1. Create a new proxy.toml for this gadget:

muse-proxy init

2. In that file, set state_dir to the new directory from step 2, port to the next free port, for example 8768, and api_key to a new key for this gadget only.
3. Keep one proxy.toml per gadget. Do not share a config file between gadgets.

## 4. Run the new proxy

Run:

muse-proxy serve --config <file>

Replace <file> with the path to the new proxy.toml for this gadget.

Bind to the tailnet address, so clients on the tailnet can reach it. Do not bind only to localhost if other machines need it.

Suggested systemd template unit, untested:

[Unit]
Description=Muse proxy %i
After=network-online.target

[Service]
ExecStart=/usr/local/bin/muse-proxy serve --config /etc/muse-proxy/%i.toml
Restart=on-failure

[Install]
WantedBy=multi-user.target

This is a suggestion only. It has not been tested here. Check the binary path and config path on the host before you use it. Name the unit muse-proxy@.service, with one instance per gadget, for example muse-proxy@g2.

## 5. Point clients at the new gadget

Add an entry to the endpoints list in ~/.pi/agent/muse-proxy.json, with mode 0600. Example values for a second gadget:

- name: g2
- baseUrl: http://100.94.12.50:8767/v1
- apiKey: the api_key from step 3 for this gadget

Adjust the port and address to match the new gadget. Keep the first gadget entry as it is.

Then:

- pi picks one endpoint with PI_MUSE_PROXY_ENDPOINT
- Check the pool with: agent-toolkit/scripts/muse-pool health
- Pick one with: agent-toolkit/scripts/muse-pool pick
- Use a spawn prefix with: agent-toolkit/scripts/muse-pool spawn-prefix
- Radar picks with MUSE_PROXY_ENDPOINT

## 6. Which gadget does what

- Dedicate one gadget to Radar prod; use the others for helpers. Do not point Radar prod and a helper pool at the same gadget if you want their load separated.

## Limits: what is not verified

- Observed here: about 35-40 concurrent pi sessions on one proxy made Muse fail for all of them at once, with the error 'muse-proxy: Muse communication failed'.
- Whether a second gadget on the same Muse account raises that ceiling is NOT verified. Do not assume it does; test the ceiling again after adding a gadget, and record what you find before you rely on it.
