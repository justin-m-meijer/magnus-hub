# Magnus hub

A small companion server for [NZB Magnus](https://apps.apple.com/app/id6846833312), the iOS app for SABnzbd and NZBGet.
Run it on any machine on your home network that is always on (a NAS, a Raspberry Pi, a home server).

**What it adds**

* Live Activities on your Lock Screen and in the Dynamic Island keep updating while Magnus is closed.
* Alerts when a saved search finds something new (checked every 15 minutes).

Both need a Magnus Pro subscription (monthly or yearly): the hub sends its pushes through the NZB Magnus push service.
Without a hub, Magnus still works: a Live Activity then updates while Magnus is open, and SABnzbd and NZBGet send
"finished" and "failed" notifications themselves.

**Help page:** <https://justin-m-meijer.github.io/magnus-hub/> (also in Magnus: Servers → Live Activities → Set Up the Hub).

## Install

You need Docker. The image is `ghcr.io/justin-m-meijer/magnus-hub:latest`, for amd64 and arm64.

1. Make a folder, for example `magnus-hub`, and save [`docker-compose.yml`](docker-compose.yml) in it.
   Magnus can make this file for you, with a token filled in: Servers → Live Activities → Set Up the Hub → Copy.
2. Set `MAGNUS_TOKEN` to a long random word (or keep the one Magnus made).
3. Start it: `docker compose up -d`.
4. In Magnus: Servers → Live Activities → Hub. Enter `http://<address of that machine>:7676` and the token,
   then tap **Test Connection** and **Add My Servers to the Hub**.

From then on, "Follow on Lock Screen" keeps updating after you close Magnus.

### Synology (DSM 7.2 or later)

Container Manager → Project → Create. Pick a folder (for example `docker/magnus-hub`), choose
"Create docker-compose.yml", paste the file and finish. To own `./data` as your user, set `PUID`/`PGID` to its ids.

### Unraid

Install **Docker Compose Manager** from Community Applications. Docker → Compose → Add New Stack, name it
`magnus-hub`, paste the file under "Edit Stack", set `PUID: "99"` and `PGID: "100"`, then Compose Up.

### TrueNAS SCALE (24.10 or later)

Apps → Discover Apps → ⋮ → Install via YAML. Paste the file, change `./data` to a dataset path such as
`/mnt/tank/apps/magnus-hub`, and save.

### Raspberry Pi or another Linux machine

Use a 64-bit OS (Raspberry Pi OS 64-bit on a Pi 4 or 5). Install Docker with `curl -fsSL https://get.docker.com | sh`,
then follow the steps above.

### Without Docker

Node.js 22: `npm ci && npm run build && MAGNUS_HOST=0.0.0.0 MAGNUS_TOKEN=… npm start`.

## Settings

| Variable | Default | |
|---|---|---|
| `MAGNUS_TOKEN` | made at first start, printed in the log | The token Magnus uses |
| `MAGNUS_PORT` | `7676` | Port of the hub |
| `MAGNUS_DATA` | `/data` | Where it keeps its settings (servers, Live Activities, push key) |
| `PUID` / `PGID` | `1000` | Owner of the data folder and the process |
| `MAGNUS_AUTOCART_MINUTES` | `30` | How often the automatic cart asks your indexers per saved search |

Find a generated token with `docker logs magnus-hub`.

## Troubleshooting

* **Magnus can't reach the hub.** Use the machine's IP address, not `localhost`, and `http://` (not `https://`).
  Your phone must be on the same network (or on your VPN). Check that port 7676 is open.
* **"Wrong token".** The token in Magnus and `MAGNUS_TOKEN` must be the same. Restart the container after changing it.
* **The Live Activity stops updating when Magnus is closed.** Test Connection should say "pushes via the relay".
  If it says "no push route yet", open Magnus once with an active subscription: it hands the hub its push key.
  The hub must also know your servers: tap **Add My Servers to the Hub**.
* **The hub can't reach SABnzbd or NZBGet on the same machine.** Inside Docker, `localhost` is the container itself.
  Use the machine's IP address in Magnus's server settings.

## Privacy

The hub runs on your network and talks to your own SABnzbd and NZBGet. It stores their addresses and API keys in its
data folder (readable only by the hub's user). For saved-search alerts and the automatic cart, Magnus also gives it
your indexers' addresses and API keys; the hub uses them only to ask those indexers and never logs them. Pushes go to Apple through the NZB Magnus push service and contain only what the Live Activity or alert
shows (a download's name, progress and speed); nothing else leaves your network.

## Development

Node 22 + TypeScript + Hono.

* `npm run mock`: simulated SABnzbd (:18080), NZBGet (:16789), indexers, a news server, Radarr and Sonarr for app development
* `npm test`: adapter and Live Activity tests against the mocks
* `npm run dev:mock`: mocks plus the hub on :7676 (token `devtoken`)

API: `GET /api/health`, `GET /api/snapshot`, `GET /api/events` (SSE), `GET|POST|PATCH|DELETE /api/servers`,
`POST /api/servers/:id/action`, `POST|DELETE /api/live-activities`, `PUT /api/devices/:id`, `GET|PUT /api/relay`,
`PUT|DELETE /api/autocart/:id`, `GET /api/autocart/:id/pending`, `POST /api/autocart/:id/ack`.
Auth is `Authorization: Bearer <token>`.

## License

MIT, see [LICENSE](LICENSE).
