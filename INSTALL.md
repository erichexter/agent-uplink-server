# Install Uplink Server

This guide sets up Uplink Server from nothing. When you finish, the Agent Uplink app on your iPhone sends its data
to your own server, and your AI agent reads that data and talks to you through the app.

Plan for about 45 minutes the first time. Do the steps in order.

- [How the parts fit](#how-the-parts-fit)
- [1. Before you start](#1-before-you-start)
- [2. Get the code and the image](#2-get-the-code-and-the-image)
- [3. Choose a public HTTPS URL](#3-choose-a-public-https-url)
- [4. Install and start the server](#4-install-and-start-the-server)
- [5. Push notifications](#5-push-notifications)
- [6. Pair the iPhone](#6-pair-the-iphone)
- [7. Connect your agent](#7-connect-your-agent)
- [8. Places, beacons and other settings](#8-places-beacons-and-other-settings)
- [9. Device scopes and diagnostics logs](#9-device-scopes-and-diagnostics-logs)
- [10. Backups and restore](#10-backups-and-restore)
- [11. Upgrade](#11-upgrade)
- [12. Lost phone](#12-lost-phone)
- [13. Check and repair](#13-check-and-repair)
- [14. Limits of the current app](#14-limits-of-the-current-app)
- [15. Remove the server](#15-remove-the-server)

## How the parts fit

```
 iPhone (Agent Uplink, Earshot)  --HTTPS-->  your proxy  -->  Uplink Server (Docker, 127.0.0.1:8790)  <--MCP/REST--  your agent
                                                                     |
                                                                     +--> push: your APNs key, or Uplink Relay, or none
```

- **The app** sends location, context (motion, battery, Bluetooth, focus, trips), files and answers. It shows the
  alerts and questions that your agent sends.
- **The server** stores that data in one SQLite file in `data/`. It keeps only what each feature needs, for a set
  time (see the README, "Privacy and retention").
- **Your agent** (for example Claude Code) connects over MCP at `/mcp`, or over the REST mirror at `/api/v1/...`.
  Each agent has its own token with its own scopes.
- **The proxy** gives the server a public HTTPS name. The server itself speaks plain HTTP on 127.0.0.1 only.

## 1. Before you start

You need:

- A Linux machine that stays on (a small VM, a mini PC or a NAS that runs Docker). macOS with Docker Desktop also works.
- Docker Engine 25 or later, with Docker Compose v2 (`docker compose version` must work). Also `curl`.
- A user that is in the `docker` group. Do not run any step as root, and do not use `sudo` with `install.sh`.
  `install.sh` refuses to run as root.

  ```
  sudo usermod -aG docker $USER
  # log out and log in again, then check:
  docker run --rm hello-world
  ```

- A way to give the server a public HTTPS URL with a valid certificate. Section 3 shows four options.
- The **Agent Uplink** app on your iPhone (App Store).
- For your agent: Claude Code, the Claude Agent SDK, or any MCP client that can send a bearer token.

## 2. Get the code and the image

Clone the repository into the folder where the server will live. That folder will hold `.env`, `config/`, `secrets/`
and `data/`.

```
git clone https://github.com/erichexter/agent-uplink-server.git uplink
cd uplink
```

`install.sh` and `compose.yaml` use the image `ghcr.io/erichexter/agent-uplink-server:<version>`. The version is in
`install.sh` (`UPLINK_RELEASE_VERSION`) and in `package.json`.

**Option A: pull the published image.**

```
docker pull ghcr.io/erichexter/agent-uplink-server:0.1.0
```

**Option B: build the image yourself.** Use this option when no image is published for your version, or when you
want to run only code that you read. Give the build the same tag and version, so that Compose finds the image
locally (`pull_policy: missing`):

```
docker build --build-arg UPLINK_VERSION=0.1.0 -t ghcr.io/erichexter/agent-uplink-server:0.1.0 .
```

The image is `node:24-bookworm-slim` (pinned by digest) with the server code and its four runtime dependencies. It
runs as your uid, with a read-only root file system.

## 3. Choose a public HTTPS URL

The iPhone must reach the server over HTTPS with a certificate that iOS trusts. The server listens only on
`127.0.0.1:8790` on the host (see `ports:` in `compose.yaml`). A proxy on the same host forwards HTTPS to it.

Pick one option. You need the URL in step 4.

The proxy must add a forwarding header (`X-Forwarded-For` or `Forwarded`). Tailscale, cloudflared and Caddy all do.
The server uses that header to tell remote requests from local ones. A forwarder that adds no header (`ssh -L`,
`socat`, a plain TCP proxy) makes every remote request look local. Then `doctor` shows `FAIL proxy`. Do not use one.

### Option A: Tailscale Serve (your tailnet only, recommended)

Only your own devices can reach the server. The iPhone must run the Tailscale app.

1. Install Tailscale on the server machine and on the iPhone. Sign in to the same tailnet on both.
2. In the Tailscale admin console › DNS, turn on **MagicDNS** and **HTTPS Certificates**.
3. On the server machine, let your user run Tailscale commands, once:
   `sudo tailscale set --operator=$USER`.
4. Start the proxy:

   ```
   tailscale serve --bg --https=443 http://127.0.0.1:8790
   ```

5. Your URL is `https://<machine>.<tailnet>.ts.net`. `tailscale serve status` shows it.
6. On the iPhone, turn on **VPN On Demand** in the Tailscale app. Without it, the app keeps your data in its queue
   until the VPN connects.

### Option B: Tailscale Funnel (public, no domain needed)

The URL is reachable from the whole internet. Every route still needs a token or a pair code.

```
tailscale funnel --bg 8790
```

To put the server under a path, use `tailscale funnel --bg --set-path=/uplink http://127.0.0.1:8790`. Then your
public URL ends with `/uplink`. The server and the app both support a path.

### Option C: Cloudflare Tunnel (public, your own domain on Cloudflare)

1. Install `cloudflared` and run `cloudflared tunnel login`.
2. Make a tunnel and a DNS name:

   ```
   cloudflared tunnel create uplink
   cloudflared tunnel route dns uplink uplink.example.com
   ```

3. In `~/.cloudflared/config.yml`:

   ```yaml
   tunnel: uplink
   credentials-file: /home/<you>/.cloudflared/<tunnel-id>.json
   ingress:
     - hostname: uplink.example.com
       service: http://127.0.0.1:8790
     - service: http_status:404
   ```

4. Run it as a service: `sudo cloudflared service install`.
5. Your URL is `https://uplink.example.com`.

Do not turn on Cloudflare Access (a login page) for this host name. The app cannot pass it.

### Option D: Caddy with your own domain

Use this option when the machine has a public IP address and ports 80 and 443 are open to it.

1. Point a DNS `A` (or `AAAA`) record, for example `uplink.example.com`, at the machine.
2. Install Caddy. In `/etc/caddy/Caddyfile`:

   ```
   uplink.example.com {
       reverse_proxy 127.0.0.1:8790
   }
   ```

3. `sudo systemctl reload caddy`. Caddy gets the certificate from Let's Encrypt by itself.
4. Your URL is `https://uplink.example.com`.

## 4. Install and start the server

Run `./install.sh` with no arguments. It runs four steps in order:

1. `init` asks two questions and the push question (section 5). It writes `.env`, `config/uplink.yaml`,
   `secrets/` and `data/`. Every file belongs to your user. Files are mode 0600 and folders 0700.
2. `up` starts the container and waits up to 60 s until it is healthy.
3. `doctor` checks the server inside the container, then from this host through the public URL.
4. `pair --name "My iPhone"` shows a QR code for your iPhone (section 6).

```
./install.sh
```

The questions:

- **Public URL of this server (https://...)**: the URL from section 3, with the path if you used one.
- **Will your agent run on another machine? (yes/no) [no]**: answer `no` when the agent runs on this machine. Then
  agent routes (`/mcp`, `/api/v1/...`) answer only direct, local requests. A request through the proxy gets 403
  before the server reads its token. Answer `yes` only when the agent must use the public URL. Section 7 has more.

You can also run each step yourself, and give the answers as flags:

```
./install.sh init --public-url https://uplink.example.com --agent-remote no --push relay
./install.sh up
./install.sh doctor
```

`init` never overwrites a file that exists. Run it again safely: it prints `kept` for each file it leaves alone.

`.env` holds the settings and the link secret. Keep it private. `config/uplink.yaml` holds the rest of the settings
(section 8). It holds no token or secret.

A good `doctor` run prints `OK` on each line, and ends with these two lines:

```
OK   public: https://uplink.example.com/health answers (the TLS certificate verifies)
OK   proxy: requests through the public URL are seen as proxied (local-only holds)
```

Each problem prints `WARN` or `FAIL <why> -> <fix>`. Section 13 explains the common ones.

## 5. Push notifications

`uplink init` asks: "Push: (1) your own Apple key (own build), (2) Uplink Relay (subscription), (3) none (polling)".
The default is 2. It writes your choice to `.env` as `UPLINK_PUSH`. You can change `UPLINK_PUSH` later, then run
`docker compose up -d`.

| Path | `.env` | What you need | What you get |
| --- | --- | --- | --- |
| **Own Apple key** (1) | `UPLINK_PUSH=direct` and the `UPLINK_APNS_*` settings | A paid Apple Developer account and your own build of the app, with your own bundle ID. An APNs key works only for apps of the Apple team that made it, so it cannot push to the App Store app. The app source is private, so today this path is only for the app's publisher. | Free. The server pushes to APNs itself. |
| **Uplink Relay** (2, the default without an Apple key) | `UPLINK_PUSH=relay-ready` (`UPLINK_RELAY_URL` only to use another relay) | The App Store app and an Instant Alerts subscription in the app. | The server asks Uplink Relay to wake your iPhone, only for a device that sent a ticket. |
| **None** (3) | `UPLINK_PUSH=off` | Nothing. | Free. The app checks for alerts when it runs (see below). |

With no `UPLINK_PUSH` line, the server uses direct push when the APNs settings are set, and relay-ready when they are
not.

**What relay-ready does.** The server contacts relay.hexception.com only for a device whose owner subscribed to
Instant Alerts in the app. That device sends the server a ticket. Until a device sends a ticket, the server makes no
call to the relay, and every device checks for alerts as with no push. When a device turns the relay on the first time,
every device gets the security notice "Uplink Relay on: <device> sent a ticket". The relay then sees this server's IP
address and the time of each wake, never alert content. `uplink status` and the server log show
`relay: on because device "<name>" sent a ticket (UPLINK_PUSH=off to stop)`. To stop all relay calls, set
`UPLINK_PUSH=off` in `.env` and run `docker compose up -d`.

A notifier (ntfy or Pushover, below) is a separate path. It sends its own alert through that service's app. It does
not wake the Uplink app.

`docker compose exec uplink uplink status` shows the push mode, the devices with a valid relay ticket, the earliest
ticket expiry, and why each device is on polling.

**What you get with no push:**

- Uplink shows questions and alerts **when you open it**.
- Sometimes iOS runs Uplink in the background (while driving, after a move of about 500 m, after a visit). Then Uplink
  can show a local notification.
- Do not count on it. iOS never does this after a force-quit, with Background App Refresh off, or in Low Power Mode.

**A notifier bridge (recommended without push).** The server can send a short message through ntfy or Pushover.
Each has its own iOS app with push. A tap on the message opens Uplink at the item. Add a notifier to
`config/uplink.yaml`:

```yaml
notifiers:
  - name: phone
    type: ntfy
    url: https://ntfy.example.com/uplink-<random 20 characters>
    events: [question]
    include_summary: false
```

- ntfy.sh and Pushover see the message text and its time. With `include_summary: false` (the default), the text is
  only "Question from <agent>. Open Uplink.", with no question text.
- A topic on `ntfy.sh` is public to anyone who knows its name. Use an access-controlled topic, and put its token in
  `.env` as `UPLINK_NTFY_TOKEN`. A self-hosted ntfy server is better.
- For Pushover, set `UPLINK_PUSHOVER_USER` and `UPLINK_PUSHOVER_TOKEN` in `.env`, and use `type: pushover` with no `url`.
- Test it: `docker compose exec uplink uplink notifier test phone`.

**Push with your own Apple Developer account (path 1, `UPLINK_PUSH=direct`):**

1. Identifiers › + › App IDs: register your bundle ID with Push Notifications on.
2. Keys › + › name it "Uplink APNs", check Apple Push Notifications service (APNs), and register it.
3. Download `AuthKey_<KEYID>.p8`. You can download it only once. Note the Key ID.
4. Membership › Team ID.
5. Build the app with your bundle ID.
6. Copy the key to `secrets/apns.p8` and run `chmod 600 secrets/apns.p8`. The server refuses a key that other users can
   read.
7. Set `UPLINK_APNS_KEY_ID`, `UPLINK_APNS_TEAM_ID` and `UPLINK_APNS_BUNDLE_ID` in `.env`, then run `docker compose up -d`.
   For a second app of the same Apple team (for example Earshot), also set `UPLINK_APNS_BUNDLE_IDS` to the comma list
   of every bundle ID, Uplink's included. One `.p8` key works for every app of the team.
8. `docker compose exec uplink uplink doctor` shows `OK apns`. `docker compose exec uplink uplink push-test` shows
   `status=200`.

A push on the lock screen says only what happened ("Your agent asks a question"). It never shows the agent's text, a
place, health data or a file name. Uplink shows the content after you open it.

Each device gets at most 30 pushes per hour, 200 per day, and 10 time-sensitive pushes per hour
(`alerts.push_budget`). Over that, the alert is still in the app; only the push waits.

## 6. Pair the iPhone

`./install.sh` ends with a QR code. To pair later, or to pair another device:

```
./install.sh pair --name "My iPhone"
```

1. Scan the QR code with the iPhone Camera. Uplink opens and asks "Use This Server?". Check the server name it shows,
   then tap **Use This Server**.
2. In Uplink › Settings › What to Send, turn on **Location** and **Alerts from your server**. Allow location and
   notifications when iOS asks.
3. On the server, `docker compose exec uplink uplink device list` now shows the device as active.

Notes:

- A second device needs its own tracker id: `./install.sh pair --name "My iPad" --tid ip`.
- Do not take a screenshot of the QR code, and do not share it. No PNG of a setup link that holds a device token is
  ever written.
- No camera: `./install.sh pair --name "My iPhone" --show-token` prints the send URL, the token, the config URL and
  the push URL. Enter all four in Uplink › Settings › Server. The last two are under Advanced.

**Setup link versions.** `pairing.link_version` in `config/uplink.yaml` selects the kind of link:

- `1` (the default): the link holds the device token itself. Treat the QR code like a password.
- `2`: the link holds a one-time pair code, never a device token. The code works once, for 15 minutes, and the app
  gets its own token from `POST /pair`. After your first device has its keys, a new device waits until you approve it
  with Face ID on a device that you already have. Version 2 also gives `pair --upgrade <device_id>`,
  `pair --rekey-bio <device_id>` and `pair --recover`. With version 2, `--show-token` prints the pair code.
- If `alerts.default_choices` in `config/uplink.yaml` is empty, a scanned link clears the answer buttons in the app.
  Set your choices first, for example `default_choices: [Yes, No, Later]`, then run `docker compose up -d`.

**Earshot.** To pair the Earshot app, make an Earshot code. The name is the agent name that Earshot shows:

```
./install.sh pair --app earshot --name "My agent"
```

An Earshot device gets the context pack and the `diagnostics` scope. It cannot upload files.

## 7. Connect your agent

Make one token for each agent. The token is shown once. The server keeps only its hash.

```
docker compose exec uplink uplink agent add my-agent
```

It prints the agent's scopes and `token: <token>`. Put the token in your agent's environment, not in a file that you
commit.

By default an agent gets every scope except `approvals.read_all` and `diagnostics`. To give fewer, use
`--scopes`, for example `--scopes location,notify,ask`. Change them later with
`uplink agent scope <name> add|remove <scope>` or `uplink agent set <name> --scopes <list>`.

| Scope | Tools (MCP) | REST mirror |
| --- | --- | --- |
| `location` | `where_is_user`, `location_history` | `GET /api/v1/where`, `GET /api/v1/history` |
| `context` | `get_context` | `GET /api/v1/context` |
| `notify` | `notify_user` | `POST /api/v1/notify` |
| `ask` | `ask_user`, `get_answers` | `POST /api/v1/ask`, `GET /api/v1/answers` |
| `uploads` | `list_uploads`, `get_upload`, `ack_upload` | `GET /api/v1/uploads[/<id>]`, `POST /api/v1/uploads/<id>/ack` |
| `heartbeat` | `heartbeat` | `POST /api/v1/heartbeat` |
| `status` | `uplink_status` | `GET /api/v1/status` |
| `inbox` | `get_asks`, `answer_ask` (questions that you ask from the phone) | `GET /api/v1/asks`, `POST /api/v1/asks/<id>/answer` |
| `pack` | `put_context_pack` (the offline pack for Earshot) | `PUT /api/v1/context-pack` |
| `diagnostics` | `list_diagnostics`, `get_diagnostics`, `ack_diagnostics` | `GET /api/v1/diagnostics[/<id>]`, `POST /api/v1/diagnostics/<id>/ack` |

**Claude Code on the same machine** (`--agent-remote no`):

```
export UPLINK_AGENT_TOKEN=<the token>
claude mcp add --transport http --scope local uplink http://127.0.0.1:8790/mcp \
  --header 'Authorization: Bearer ${UPLINK_AGENT_TOKEN}'
```

Use `--scope local` and one token per agent. Do not add the server at user scope, where every project would get it.

The same server in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "uplink": {
      "type": "http",
      "url": "http://127.0.0.1:8790/mcp",
      "headers": { "Authorization": "Bearer ${UPLINK_AGENT_TOKEN}" }
    }
  }
}
```

**An agent on another machine.** Set `UPLINK_AGENT_ROUTES_LOCAL_ONLY='false'` in `.env` (or answer `yes` in
`init`), then run `docker compose up -d`. Use the public URL: `https://uplink.example.com/mcp`. Every agent route
then accepts requests from the internet, with a valid token. Use Option A (your tailnet only) for this when you can.

**Check the connection.** In Claude Code, ask "Where am I?" or "Send me a test alert". From a shell:

```
curl -s -H "Authorization: Bearer $UPLINK_AGENT_TOKEN" http://127.0.0.1:8790/api/v1/status
```

**Agent health.** An agent that calls `heartbeat` can be monitored. Turn it on with
`uplink agent set <name> --monitor --offline-after 90`. When the agent stops for that many minutes, your phone gets an
alert.

Other agent commands: `uplink agent list`, `uplink agent rotate <name>` (a new token; the old one stops), and
`uplink agent revoke <name>`.

## 8. Places, beacons and other settings

Edit `config/uplink.yaml`, then run `docker compose up -d`. The server checks the file at start. A bad value stops the
start with one line that names the field. `docker compose logs uplink` shows it.

```yaml
places:
  - {id: home, name: Home, lat: 47.6062, lon: -122.3321, radius: 250, home: true}
  - {id: work, name: Office, lat: 47.6205, lon: -122.3493, radius: 150}
beacons:
  - {id: car, name: Car, uuid: E2C56DB5-DFFB-48D2-B060-D0F5A71096E0, major: 1, minor: 2}
alerts:
  default_choices: [Yes, No, Later]
presence:
  home_ssids: [MyHomeWifi]
  vehicle_bt_names: [My Car]
```

- `places`: the app watches these regions. The place with `home: true` is the home point. Radius is 100 to 5000 m.
- `beacons`: up to 20 iBeacons for the app to watch.
- `presence`: the rules for home, away and driving.
- `retention`: how long each kind of data is kept (the README has the table).
- `webhooks`: send events to your own HTTPS endpoint, signed with a secret. Make a secret with
  `uplink webhook secret <name>`, put it in `.env` as `UPLINK_WEBHOOK_SECRET_<NAME>`, and test it with
  `uplink webhook test <name>`.

The app reloads the place and beacon list from the server. The app's **Find Beacons** and **Reload Places** buttons get
the new list at once.

## 9. Device scopes and diagnostics logs

A device may send files (`POST /upload`) only with the device scope `upload`. A device may send a text log
(`POST /diagnostics`) only with the device scope `diagnostics`.

| Device | `upload` | `diagnostics` |
|---|---|---|
| Uplink phone (`./install.sh pair`) | yes | yes |
| Earshot (`./install.sh pair --app earshot`) | no | yes |

- See the scopes: `docker compose exec uplink uplink device list` (the `scopes=` column).
- Change one: `docker compose exec uplink uplink device scope "<name>" upload on` (or `off`). This writes an audit
  event, and your devices get a security alert.
- Diagnostics logs: text only, 256 KiB at most, 20 per device per day. The server keeps them 30 days, apart from your
  files. Change the limits in `config/uplink.yaml`:

  ```yaml
  diagnostics:
    per_device_daily: 20
    keep_days: 30
  ```

- `docker compose exec uplink uplink status` shows how many logs the server keeps. Your agent reads them with
  `list_diagnostics` and `get_diagnostics` (agent scope `diagnostics`). No agent gets this scope by default. Give it
  to one agent: `docker compose exec uplink uplink agent scope <name> add diagnostics`. Until then, `uplink status`
  says `no agent can read them`.

## 10. Backups and restore

Make a backup:

```
docker compose exec uplink uplink backup
```

It writes `data/backups/uplink-<UTC date>.db` (a consistent SQLite copy) and keeps the newest 7. The server does not
run backups by itself. Run the command from cron on the host, for example every night at 03:30:

```
30 3 * * * cd /path/to/uplink && docker compose exec -T uplink uplink backup
```

Copy `data/backups/` and `.env` to another machine or disk. Without `.env`, signed download links and webhooks
need new secrets. Without `secrets/apns.p8`, direct push needs the key again.

Restore a backup (the server stops while it runs):

```
./install.sh restore /data/backups/uplink-<date>.db
```

The path is inside the container: `data/` on the host is `/data` in the container.

The audit log copy is in `data/audit/`. `docker compose exec uplink uplink audit verify` checks it against the
database.

## 11. Upgrade

1. Make a backup (section 10).
2. Get the new code: `git pull`. Read the release notes.
3. Get the new image: pull it, or build it (section 2) with the new version.
4. Set `UPLINK_VERSION` in `.env` to the new version.
5. `docker compose up -d`, then `./install.sh doctor`.

The server applies database migrations at start, one transaction each. To go back, set the old version, and restore
the backup that you made in step 1.

## 12. Lost phone

1. On the server: `docker compose exec uplink uplink device list`, then
   `docker compose exec uplink uplink device revoke <id>`. This removes the device token, its push tokens and its keys.
2. Pair the new phone: `./install.sh pair --name "New iPhone"`. Use the old tracker id with `--tid` if the old device is
   revoked.
3. With `pairing.link_version: 2`, if you lost every device that has keys, use
   `docker compose exec uplink uplink pair --recover --name "New iPhone"`. That code removes every device when it is
   used, and the new phone pairs with it.

## 13. Check and repair

`./install.sh doctor` runs every check. Each check prints `OK`, `WARN` or `FAIL <why> -> <fix>`.
`docker compose exec uplink uplink status` gives a short summary of devices, agents and push.
`docker compose logs --tail 100 uplink` shows the server log. The log never holds tokens, coordinates or file contents.

| Symptom | Cause and fix |
| --- | --- |
| `install.sh: do not run as root` | Run as your user. Add it to the `docker` group, then log in again. |
| `uplink is not healthy after 60 s` | Read the last log lines that it prints. Usually a bad value in `config/uplink.yaml` or `.env`. |
| `FAIL public: ... does not answer over verified HTTPS` | The proxy (section 3) is not running, or the certificate is not valid yet. Open `<url>/health` in a browser. |
| `FAIL proxy: requests through the public URL look direct` | The proxy adds no forwarding header. Use one of the options in section 3. |
| `WARN proxy: ... answered <code>` | Something other than the server answered. Check the proxy target (`http://127.0.0.1:8790`). |
| `WARN peers` | All remote requests come from the Docker bridge gateway, so all phones share one `POST /pair` rate limit. See below. |
| `FAIL apns` | The `.p8` file is missing, readable by others (`chmod 600`), or the key, team or bundle ID is wrong. |
| The app says it cannot reach the server | Open the public URL on the iPhone in Safari. With Tailscale, check that the VPN is on. |
| An agent gets 403 | With `UPLINK_AGENT_ROUTES_LOCAL_ONLY='true'`, an agent must connect to `http://127.0.0.1:8790` directly, not through the proxy. Or the token lacks the scope. |
| An agent gets 401 | The token is wrong, rotated or revoked. Make a new one with `uplink agent rotate <name>`. |

**`WARN peers`, the fix.** Put the container on the host network with a `compose.override.yaml` next to
`compose.yaml`, then run `docker compose up -d`:

```yaml
services:
  uplink:
    network_mode: host
    ports: !reset []
    environment:
      UPLINK_BIND: 127.0.0.1
```

## 14. Limits of the current app

1. A question needs at least one answer choice. The app cannot answer a question with none.
2. An answer reaches the server only with a location post. Turn on both **Location** and **Alerts from your server**.
3. The notification buttons show the choices stored in the app, not the question's own choices.
4. With a server under a path, the manual setup needs all four values (send URL, token, config URL, push URL).
5. Scanning a setup link replaces the app's answer choices with `alerts.default_choices`.
6. The app keeps an expired question in its badge until it gets an answer.

## 15. Remove the server

1. In the app, remove the server in Settings › Server.
2. `docker compose down`.
3. Stop the proxy (`tailscale serve reset`, `tailscale funnel reset`, or remove the tunnel or the Caddy site).
4. Delete the folder. `data/` holds every stored item. Keep a backup first if you want one.
