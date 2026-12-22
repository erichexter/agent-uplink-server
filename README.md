# Uplink Server

Uplink Server is a small self-hosted hub between the **Agent Uplink** iPhone app and your own AI agent.

The app sends your location, context (motion, battery, Bluetooth, focus, trips), files and answers to the server.
Your agent reads that data over MCP or REST, and sends you alerts and questions that show up in the app. Everything is
stored on your machine, in one SQLite file.

## Features

- **MCP server for agents** at `/mcp`, with a REST mirror at `/api/v1/...`. Works with Claude Code, the Claude Agent
  SDK, or any MCP client that sends a bearer token.
- **One token per agent, with scopes.** An agent gets only the data its scopes allow. Without the `location` scope it
  never sees a coordinate.
- **Location and presence:** home, away, driving and visits to your places, plus iBeacon regions.
- **Alerts and questions** to the phone, with answer buttons. Phone asks: questions that you send to your agent.
- **Push** through your own APNs key, through Uplink Relay, or no push (polling), plus ntfy or Pushover bridges.
- **Approvals** with Face ID, and a hash-chained audit log.
- **Signed webhooks** with allow-listed payloads, retries and replay.
- **Context pack** for the Earshot app: an offline pack that the agent stores and the phone downloads.
- **Privacy by default:** short retention for each kind of data, no data in logs, and lock-screen text that names the
  event kind only.

## Quick start

You need a Linux host with Docker (Compose v2) and a public HTTPS URL for the server (Tailscale, Cloudflare Tunnel or
Caddy). [INSTALL.md](INSTALL.md) is the full step-by-step guide.

```
git clone https://github.com/erichexter/agent-uplink-server.git uplink && cd uplink
docker build --build-arg UPLINK_VERSION=0.1.1 -t ghcr.io/erichexter/agent-uplink-server:0.1.1 .   # or docker pull
# put an HTTPS proxy in front of http://127.0.0.1:8790 (INSTALL.md, section 3)
./install.sh                        # init, up, doctor, then a QR code for the iPhone
docker compose exec uplink uplink agent add my-agent
```

Then add the agent's MCP server (INSTALL.md, section 7).

## Development

- Node 24. TypeScript runs with Node's type stripping. There is no build step.
- `npm ci`, then `npx tsc --noEmit` and `npm test` (`node --test`).
- `test/install/init-as-uid.sh <image> <tag>` runs `install.sh init` as uid 4242 from an empty folder, then `up`.
  It needs Docker. CI runs it on every push.
- Code layout: `src/server.ts` (HTTP), `src/app-routes.ts` (phone routes), `src/tools.ts` (agent tools),
  `src/cli.ts` (the `uplink` command), `src/migrations/` (SQL, applied at start).
- Comments name spec sections (for example "spec 3.7"). The spec is an internal design document and is not part of
  this repository. The code and the tests are the reference.

## Security

Read [SECURITY.md](SECURITY.md) to report a problem.

## License

MIT. See [LICENSE](LICENSE).

## Privacy and retention

The details below are for people who check the server's privacy and security rules. To install, read
[INSTALL.md](INSTALL.md).

The rule: keep the least data each feature needs. The retention job runs at start and then
every hour. Approvals and the audit log are never deleted.

| Data | Kept | Then |
|---|---|---|
| `locations` (one row per fix) | `retention.location_days` (30) | Deleted. The stored item has no `context` block: no SSID, BSSID, health or notes. |
| `visits` | `location_days`, by `last_seen` | Deleted. |
| `context_members` (one row per member, overwritten) | `location_days` with no update | Deleted. |
| `health` member values | 24 hours | The fields are cleared; the row stays until its `location_days` limit. `get_context` hides health after 2 hours. |
| `uploads` (file and row) | `retention.uploads_days` (90) | Both deleted, acked or not. The log line has the name and the age only. |
| `alerts` and their `answers` | `retention.alerts_days` (365) | Deleted together. `rev` in `X-Uplink-Pending` goes up. |
| `diagnostics` (text logs from devices, R20) | `diagnostics.keep_days` (30) from `received_at` | Deleted, acked or not. Their own table: never a file, never in `uploads`, never in `upload.received`. The log line has the id and the size only. |
| `asks` (phone asks and their answers, S8) | `asks.keep_days` (30) after an ask is answered, cancelled or expired | Deleted. An open ask stays. |
| `context_pack` (one row, overwritten) | Until the agent stores a new pack | No age limit. |
| `presence` (status, last position) and the learned home point | Current state, overwritten | No age limit. Clear both with `docker compose exec uplink uplink reset-presence`, or delete the `data/` folder. |

### What an agent token may see

An agent gets the least data a tool needs. Anything that gives the position away needs the `location` scope.

| Tool | Rule |
|---|---|
| `where_is_user` (`location`) | Coordinates only with `include_coords`. Without it, `distance_from_home_m` is rounded: to 100 m under 1 km, to 1 km from 1 km (950 m and up shows 1000). |
| `location_history` (`location`) | `place` always; visit lat/lon only with `include_coords`; at most 168 h and 500 visits. |
| `get_context` (`context`) | Without `location`: an allow-list of fields per member type (motion, battery, net type and flags, bt, focus, route, notes, health 2 h or newer, trip state, source, ETA and destination name). Unknown members, unknown keys, `trip.url`, SSID, BSSID and any coordinate need `location`. `share_debug` and `answer` never (`get_answers` has the per-agent rule). |
| `uplink_status` (`status`) | Device and agent names, states, `last_seen_at`, `key_fp`. Never a token, a hash or a secret. |
| `get_upload` | `host_path` only when `UPLINK_HOST_DATA_DIR` is set. |
| `list_diagnostics` (`diagnostics`) | Id, device name, size and times. No text. `get_diagnostics` gives the text. |

Uploads can carry a position: a photo can hold GPS in its EXIF data, and a GPX or KML file is a track. An agent with
only the `uploads` scope can read them. Give `uploads` only to an agent you would also trust with `location`.

A REST call that waits (`wait_s` > 0) sends one space every 15 s after its first 15 s, so a proxy does not cut it as
idle. The JSON follows the spaces.

An agent has at most 8 waiting calls (`wait_s` > 0) at a time; a 9th gets `rate_limited`.

The server does not start without `UPLINK_LINK_SECRET` (`./install.sh init` writes it). A signed download link
works for 5 minutes without a bearer token; a bad or expired link gets 403.

Logs never hold member values, coordinates, SSIDs, BSSIDs or file contents. A dropped context member is logged by
name only.

### Push and pairing

- **APNs key.** `.env` names the key FILE (`UPLINK_APNS_KEY_FILE`); the file is mode 0600 and lives outside the repo.
  The server refuses a key file that group or others can read, and `doctor` shows FAIL. The key never reaches the
  repo, the database, a log line or an error text; logs name the key id only. One ES256 JWT is reused for 50 minutes.
- **Lock screen.** A push names the event kind only ("Your agent asks a question"). No agent text, answer, place,
  health data, file name or id is shown. `mutable-content` is off; `thread-id` is the channel (`alerts`).
- **Push budget, per device, rolling windows:** 30 per hour, 200 per day, 10 time-sensitive per hour
  (`alerts.push_budget`). Over it, the alert is still stored and the app can fetch it; the tool answers
  `push: "rate_limited"` with `retry_after_s`. Only pushes that APNs accepted count. `agent_health` and `security` are exempt.
- **Alert cap, per agent:** 120 alerts per rolling hour (`alerts.agent_alerts_per_hour`). Over it, the tool call fails
  with `rate_limited` and `retry_after_s`, and nothing is stored.
- **Dead tokens.** APNs 410 or `BadDeviceToken`: the push token goes inactive and gets no more pushes. A busy APNs gets
  at most 3 tries with exponential backoff.
- **Push log.** It feeds the budget windows only; rows older than 2 days are deleted.
- **Setup links.** A v1 link holds a long-lived device token. `pair` prints it and its QR code to the terminal only.
  No PNG of a long-lived device token is ever written: `pair --png` is refused for v1 links (see S6a for v2).
- **Notifiers.** With `include_summary: false` (the default), no question text leaves the server. `doctor` warns on an
  `ntfy.sh` topic without `UPLINK_NTFY_TOKEN`.

### Webhooks

- **Signature.** `X-Uplink-Signature: t=<unix>,v1=<HMAC-SHA256(secret, t + "." + body)>`, made fresh on every
  attempt. A receiver rejects a `t` more than 300 s off and dedupes by the body `id`; `verifyWebhook` in
  `src/webhooks.ts` shows how.
- **Transport.** `https`, or `http` only to a literal 127.0.0.0/8, `::1` or 100.64.0.0/10 (tailnet) address. No host
  name is looked up for `http`. Redirects are never followed.
- **Secret.** One per hook, at least 32 characters, in `.env` only. `uplink webhook secret <name>` shows a new one
  once and stores nothing. It never reaches a log line, an error text, the database or `doctor`.
- **Payload.** Ids and times only by default. Scope `location` adds coordinates, the presence status and place, and
  the `net` (Wi-Fi SSID and BSSID), `bt` and `route` values; `location.received` needs it. Scope `health` adds health values; it is never on
  by default. Every field is on an allow-list: extra keys, unknown context members and other member values never
  leave.
- **Failure.** 5 retries (10 s to 2 h), then the event is dead (kept 7 days) and the hook shows `FAIL` in `doctor`
  until it answers 2xx again. `uplink webhook dead` lists dead events without bodies; `uplink webhook replay <evt_id>`
  sends one again with the same id.

### Pairing v2, approvals and the audit log

- **Pair codes.** `upp_` + 32 random bytes. The server keeps only the SHA-256. A code works once, for 15 minutes. It
  is marked used in the same transaction that adds the device, and a success voids every other open code. The code is
  checked first, in constant time, before the server looks at any key. Only the console (`uplink pair`) makes codes.
- **Setup link v2.** It holds the pair code (`pair`), never a device token. The app gets its token from `POST /pair`.
  `pair --show-token` prints the code.
- **`POST /pair` limit.** 10 tries per minute per address, failed and successful alike, in memory. Over it: 429, and
  nothing is checked. The forwarded address counts only when the request comes from the local proxy (127.0.0.1 or
  ::1), and then only its LAST `X-Forwarded-For` entry: Tailscale Serve and Funnel append the real address to
  whatever the client sent, so the first entry is the client's own choice. From any other peer the socket address
  counts, so a client cannot pick its own bucket. In Docker bridge mode every request comes from the bridge gateway,
  so all clients share one bucket there; `doctor` warns when it sees that. For this check the server keeps two times
  only (the last remote request from the bridge gateway, and from any other address), never an address.
- **PNG of a setup link.** Only for a v2 link, only on a tmpfs (`/run/user/<uid>/` or `/dev/shm/`), mode 0600, never
  over another file. The server deletes it when the code is used or voided, or after 15 minutes. A v1 link never gets
  a PNG. `install.sh pair --png` is refused by design: `pair` runs in the container, so the QR
  code in the terminal is the only install path.
- **Device keys.** Only an uncompressed P-256 point (65 bytes, `0x04`) that is on the curve. The two keys must differ.
  Public keys and fingerprints are not secret; they are in the audit log.
- **A new device waits.** After the first keyed device, a new one waits for a Face ID approval on a device you already
  have. While it waits it can see only its own approval request, nothing an agent asked.
- **Recover.** `uplink pair --recover` makes the only code that removes every device. When it is used, one
  transaction revokes every device, its token, push tokens and keys, voids every open code, and writes `recover`.
- **Audit log.** The `audit_events` table is the record; `data/audit/audit-YYYY-MM.jsonl` (0600, folder 0700) is a
  copy. Each line is RFC 8785 JSON (a small encoder in `src/jcs.ts`, no new dependency). An approval event holds the
  summary and a hash of the details, never the details. `uplink audit verify` exits 1 on a changed or missing event
  and prints only the first bad seq, never event data. Approvals and the audit log are never deleted.
- **Security alerts.** Each pairing, key change, revoke, recover and agent token change makes a `security` alert. It
  is exempt from the push budget. Its text is the kind of event and the device or agent name, nothing else. A
  notifier gets it only with `security` in its `events`, and with `include_summary: false` it says only "Security
  notice. Open Uplink."
- **Expiry.** A sweeper expires approvals every 15 s, and every read expires what is due first.
- **Approvals in S6a.** Only the server makes approvals (the co-sign requests). The agent tools come in S6b.

### Phone asks and the context pack

- **Asks belong to a device.** An ask id is unique on the server. A device that sends an id another device owns gets
  `409 {"error":"id in use"}` and nothing else: no state, text or answer. A device sees and cancels only its own asks.
- **The pack is sensitive** (it can hold family places with coordinates). Only a device with pack access can read it
  (`GET /context-pack`) or get its silent push. A device without it gets `403` before any lookup, so it cannot tell
  whether a pack exists. `uplink pair --app earshot` gives pack access; every other device, and every device from
  before S8, has none. `uplink device pack <name|id> on|off` changes it and writes a `device.pack` audit event (with
  a security alert).
- **Pushes.** An answer push goes only to the device that asked, with that device's app (bundle) as the APNs topic.
  The lock screen says "Your agent answered", never the answer. Uplink alerts still go only to the Uplink app.
  `UPLINK_APNS_BUNDLE_IDS` lists the apps that may register for push.
- **Webhooks and notifiers.** `ask.received` and `ask.answered` carry ids, kind, state and times. Text and attachments
  need the hook scope `inbox`. A notifier with `ask.answered` never gets the answer text, also with
  `include_summary: true`.

### Legacy import

`uplink import-legacy` prints counts and line numbers only, never a token, coordinate, alert text or choice. From the
legacy location file it takes only the learned home point. The `--device-token-env` token is stored as a hash.
`--dry-run` runs the same import in a transaction and rolls it back, so its counts are exact.

## Upload quota

`uploads.max_total_mb` and `uploads.per_device_daily_mb` count the uploads already stored. Two uploads at the same
moment can each pass a limit by up to one file (at most 25 MiB each). This is accepted.

## Local-only limit

`UPLINK_AGENT_ROUTES_LOCAL_ONLY=true` refuses agent routes and the `/health` detail when the request has a proxy
header, or when the socket address is not loopback, RFC 1918, RFC 4193 or 100.64.0.0/10. In Docker bridge
mode every request comes from the bridge gateway, which is an RFC 1918 address. So there the rule depends on the
proxy adding a forwarding header. A forwarder that adds no header (`ssh -L`, `socat`, a plain TCP proxy) makes a
remote request look direct. Expose the server only through an HTTPS proxy that adds a forwarding header (INSTALL.md,
section 3). `doctor` checks this through the public URL.
