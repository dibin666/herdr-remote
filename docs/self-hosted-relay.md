# Running your own relay

*[中文版](./self-hosted-relay.zh-CN.md)*

The relay provides external network access to your workstation. You only need it for the **Self-hosted relay** access mode; "This machine only" and "Local network / Tailscale" modes run a local relay automatically via `herdr-remote`.

Requirements: Node.js 22+, a domain name, and TLS (nginx, Caddy, Traefik, Cloudflare Tunnel).

## Docker

```bash
docker run -d --name herdr-relay --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -p 3478:3478/udp \
  -p 3479:3479/udp \
  -v herdr-relay:/data \
  -e RELAY_PUBLIC_URL=https://herdr.example.com \
  -e RELAY_PASSWORD=your-password \
  -e RELAY_ADMIN_TOKEN=your-long-random-admin-token \
  -e RELAY_TRUST_PROXY=1 \
  -e RELAY_STUN_PORT=3478 \
  ghcr.io/dibin666/herdr-remote-relay:latest
```
```bash
docker pull ghcr.io/dibin666/herdr-remote-relay:latest
```

## Docker Compose

```yaml
services:
  relay:
    image: ghcr.io/dibin666/herdr-remote-relay:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:8787:8787"
      # Optional: built-in dual-port RFC 5780 UDP STUN (3478 + auto alt port 3479)
      - "3478:3478/udp"
      - "3479:3479/udp"
    environment:
      RELAY_PUBLIC_URL: https://herdr.example.com
      RELAY_PASSWORD: your-password
      RELAY_ADMIN_TOKEN: your-long-random-admin-token
      RELAY_TRUST_PROXY: "1"
      RELAY_STUN_PORT: "3478"
      # Set RELAY_STUN_HOST to a direct DNS-only host/IP if RELAY_PUBLIC_URL sits behind Cloudflare/CDN
      # RELAY_STUN_HOST: stun.example.com
      # Optional external coturn (--use-auth-secret) for dual random symmetric NATs
      # RELAY_TURN_URLS: "turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp"
      # RELAY_TURN_SECRET: your-coturn-static-auth-secret
      # RELAY_TURN_TTL_SEC: "3600"
    volumes:
      - relay-state:/data

volumes:
  relay-state:
```

```bash
docker compose up -d
```

### Building the image yourself

The build context is the repository root, because the browser bundle is built
from the `packages/relay/web` workspace:

```bash
docker build -f packages/relay/Dockerfile -t herdr-remote-relay .
```

Where Alpine's package CDN is slow (mainland China), pass a mirror:
`--build-arg ALPINE_MIRROR=mirrors.aliyun.com`.

The image is assembled from scratch: Alpine's Node.js with only the libraries it
links (the binary compressed with UPX), busybox for `sh` and the health check,
and the bundled relay. The web fonts are most of what is left.

## GitHub Releases

```bash
npm install -g https://github.com/dibin666/herdr-remote/releases/latest/download/herdr-remote-relay.tgz
herdr-remote-relay --public-url https://herdr.example.com --password your-password \
  --admin-token your-long-random-admin-token --trust-proxy
```

The relay is released together with `herdr-remote`, under one version: every GitHub
Release carries `herdr-remote-relay.tgz`, and the image of the same version is published
alongside it. The relay is no longer published to npm on its own.

A systemd unit is included: see `deploy/systemd/` in the package.

## Options

| Variable | Default | |
|---|---|---|
| `RELAY_PUBLIC_URL` | `http://127.0.0.1:8787` | URL browsers open |
| `RELAY_DEPLOYMENT_MODE` | `remote` | Marks this as the operator-facing relay (`local` is reserved for the workstation-managed relay) |
| `RELAY_PASSWORD` | *(none)* | Password a workstation must present. **Empty = public relay** |
| `RELAY_ADMIN_TOKEN` | *(none)* | Operator token for the relay dashboard at `/admin` |
| `RELAY_BIND` | `127.0.0.1` | Listen address (`0.0.0.0` in Docker) |
| `RELAY_PORT` | `8787` | Listen port |
| `RELAY_TRUST_PROXY` | `0` | Set to `1` behind one reverse proxy that appends to `X-Forwarded-For`; the relay uses the right-most entry |
| `RELAY_AUTH_STATE_FILE` | `~/.local/state/herdr-remote-relay/relay-auth.json` | Device records |
| `RELAY_ALLOWED_ORIGINS` | *(same-origin)* | Extra browser origins, comma separated |
| `RELAY_MAX_CLIENTS_PER_HOST` | `16` | Browsers per workstation |
| `RELAY_MAX_HOSTS` | `1024` | Workstations allowed on this relay |
| `RELAY_MAX_PENDING_HANDSHAKES` | `1024` | Maximum unauthenticated WebSocket handshakes |
| `RELAY_MAX_BUFFERED_BYTES_PER_CLIENT` | `4194304` | Per-browser send queue limit; only slow clients are dropped |
| `RELAY_HOST_RECONNECT_GRACE_MS` | `30000` | Grace period for reconnecting a host while preserving authorized browsers |
| `RELAY_P2P_ENABLED` | `1` in `remote`, `0` in `local` | Coordinate background WebRTC P2P upgrades while terminal I/O starts immediately over WSS |
| `RELAY_P2P_CONNECT_TIMEOUT_MS` | `2500` | Legacy direct-connect timeout option kept for compatibility |
| `RELAY_ICE_SERVERS` | Curated domestic + global STUN pool | Companion STUN/ICE servers (comma-separated URLs or JSON array; empty disables public STUN) |
| `RELAY_STUN_PORT` | `0` *(disabled)* | Optional built-in dual-stack RFC 5389/5780 UDP STUN port (e.g. `3478`) |
| `RELAY_STUN_ALT_PORT` | `RELAY_STUN_PORT + 1` *(auto)* | Secondary UDP STUN port for RFC 5780 Change-Port NAT classification (e.g. `3479`; `0` disables) |
| `RELAY_STUN_BIND` | *(follows `RELAY_BIND`)* | Bind address for built-in primary UDP STUN (`0.0.0.0` / `::` / empty binds dual-stack `::` with IPv4 fallback) |
| `RELAY_STUN_HOST` | *(derived from `RELAY_PUBLIC_URL`)* | Public hostname or IP advertised for built-in STUN — set explicitly when `RELAY_PUBLIC_URL` sits behind Cloudflare or an HTTP-only CDN |
| `RELAY_STUN_ALT_BIND` | *(none)* | Optional second local IP to bind for full 2-IP × 2-port RFC 5780 STUN (`OTHER-ADDRESS` / Change-IP) |
| `RELAY_STUN_ALT_HOST` | *(derived from `RELAY_STUN_ALT_BIND`)* | Optional second public hostname or IP advertised alongside `RELAY_STUN_ALT_BIND` |
| `RELAY_TURN_URLS` | *(none)* | Optional external TURN server URLs (`turn:` / `turns:`, comma-separated or JSON array, max 4) |
| `RELAY_TURN_SECRET` | *(none)* | Shared HMAC-SHA1 secret matching `coturn --use-auth-secret` (`--static-auth-secret`) |
| `RELAY_TURN_TTL_SEC` | `3600` | Ephemeral TURN REST credential lifetime in seconds (clamped to `60`–`86400`) |

## Direct WebRTC P2P & WSS-first instant startup

In `remote` mode, sessions start over WSS immediately and upgrade seamlessly to a direct peer-to-peer WebRTC DataChannel in the background:

1. **Instant WSS startup**: As soon as a browser authenticates over `/ws/client`, terminal I/O flows over the existing HTTPS/WSS connection (`relayFirst: true`) with zero startup delay or blank screen.
2. **Host NAT discovery & AutoNAT v2**: The workstation runs pure-TypeScript `werift` (no native P2P addons to compile), classifies its NAT type and sequential port stride via RFC 5780 STUN, probes global IPv6 reachability, requests router UDP/TCP mappings via PCP / NAT-PMP / UPnP IGD, and enables RFC 6544 ICE-TCP passive. The relay verifies candidate reachability with SSRF-safe AutoNAT v2 dial-back probes.
3. **NAT-aware background WebRTC negotiation**: Using host NAT diagnostics and passive browser `srflx` observations, the relay selects an optimal traversal strategy (standard ICE, ICE-TCP preferred, symmetric NAT port-stride prediction, or fast skip on dual random symmetric NATs), applies RTT/2 start-delay synchronization, and relays filtered Trickle ICE signals (dropping Clash/TUN Fake-IP and virtual-interface candidates).
4. **Lossless ordered cutover**: When the DTLS-encrypted `herdr-p2p` DataChannel opens and authenticates with a single-use token, the host sends an ordered `p2p_cutover` barrier over WSS so every earlier relayed byte lands before switching to direct peer-to-peer delivery — zero dropped or reordered ANSI bytes, and zero terminal/file/font traffic crossing the relay afterward.
5. **Automatic WSS fallback**: If direct WebRTC cannot connect (for example behind strict corporate firewalls, privacy extensions blocking WebRTC, or dual random symmetric NATs without TURN) or drops mid-session, the terminal keeps running over WSS with live transport details and fallback reasons shown in the WebUI and `/admin`. On workstations with IPv6 or manual router port forwarding, you can set `HERDR_REMOTE_DIRECT_PORT` (e.g. `48787`, pinning a 64-port ICE range `48787–48850`) or disable host P2P with `HERDR_REMOTE_P2P=0`.

### Built-in dual-port STUN & firewall rules

Enabling the built-in STUN server removes reliance on third-party STUN and unlocks accurate RFC 5780 NAT classification (including sequential port-stride detection) across ISPs:

- Set `RELAY_STUN_PORT=3478` (`RELAY_STUN_ALT_PORT` automatically defaults to `3479`; set `RELAY_STUN_ALT_PORT=0` to run single-port only).
- Publish both UDP ports in Docker (`-p 3478:3478/udp -p 3479:3479/udp`) and allow inbound **UDP `3478` and `3479`** in your host/cloud firewall — open them on **both IPv4 and IPv6** when your server has IPv6 connectivity, as the built-in STUN listener binds dual-stack `::` automatically.
- **Optional dual-IP STUN**: If your server has two public IP addresses, set `RELAY_STUN_ALT_BIND` (and `RELAY_STUN_ALT_HOST` if the server sits behind 1:1 NAT) to enable full 2-IP × 2-port RFC 5780 Change-IP/Port probing.

### Reverse proxies, CDNs & `RELAY_STUN_HOST`

- Always set `RELAY_TRUST_PROXY=1` when running behind one reverse proxy (Nginx, Caddy, Traefik) that appends to `X-Forwarded-For`, so rate limiting and client IP observation see the real client address.
- **Cloudflare / HTTP-only CDNs**: If `RELAY_PUBLIC_URL` points to a proxied CDN hostname (such as Cloudflare orange-cloud or Cloudflare Tunnel), UDP STUN traffic cannot traverse the HTTP proxy. Point a separate DNS-only record (e.g. `stun.example.com`) or your server's direct public IP at `RELAY_STUN_HOST` so built-in STUN remains directly reachable over UDP.

### Optional external `coturn` TURN integration

**TURN is not required for basic fallback.** Whenever direct WebRTC fails, `herdr-remote` already falls back automatically to the relay's HTTPS/WSS WebSocket with no extra infrastructure.

Configure an external `coturn` server only if you want direct UDP/TLS WebRTC relay (for example, lower-latency UDP relay when both the workstation and mobile browser sit behind random symmetric NATs):

1. Start `coturn` with shared-secret REST authentication (`--use-auth-secret --static-auth-secret=<your-secret>`).
2. Configure the relay with matching credentials:
   - `RELAY_TURN_URLS`: comma-separated or JSON array of up to 4 `turn:` / `turns:` URLs (e.g. `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`).
   - `RELAY_TURN_SECRET`: the exact `--static-auth-secret` configured in `coturn`.
   - `RELAY_TURN_TTL_SEC`: ephemeral credential lifetime in seconds (default `3600`, clamped to `60`–`86400`).

The relay mints short-lived HMAC-SHA1 credentials (`<expiry>:<userId>`) per negotiation attempt and includes them alongside STUN servers in `iceServers`.

## Reverse proxy

Whatever proxy you use, it must forward WebSocket upgrades and maintain reasonable idle
timeouts — a terminal is idle between keystrokes. The relay disables WebSocket compression
and enables TCP NoDelay for terminal frames. When no browser is attached, the workstation pauses
business heartbeats while maintaining low-frequency transport keepalive (minimal idle heartbeat
and WebSocket ping/pong probes) to keep the proxy path open and relay liveness fresh. Example configs
for nginx and Cloudflare Tunnel are in `deploy/` in the package.

## Connect your workstation

Run `herdr-remote` on the workstation, open the **Relay** tab and set:

- **Access mode** → Self-hosted relay
- **Relay URL** → `wss://herdr.example.com`
- **Relay password** → the same `RELAY_PASSWORD` (leave empty for a public relay)

Save with `s`, restart from the **Services** tab, then check:

```bash
curl https://herdr.example.com/healthz    # returns liveness only
curl -H "X-Herdr-Host-Id: <host-id>" -H "X-Herdr-Host-Token: <host-token>" \
  https://herdr.example.com/api/status    # scoped host status
```

Pair a phone from the **Pair a device** tab.

## Public relays

Leaving `RELAY_PASSWORD` empty makes the relay public: anyone may connect a
workstation to it. That is safe to share, because each workstation is reachable
only through its own host token — generated on that machine, never handed out by
the relay. Nobody else can pair a device to your terminal.

What a public relay does give away is bandwidth and the fact that your
workstation is online. Set a password if that matters.

## Notes

- One browser can save multiple workstation pairings. The local switcher never enumerates other hosts on the relay.
- `/api/status` is scoped to the workstation bound to the device/host credentials; only `RELAY_ADMIN_TOKEN` can view relay-wide state.
- If the WebUI is hosted on a different origin, add that exact origin to `RELAY_ALLOWED_ORIGINS`; the relay never reflects arbitrary origins.
- `/healthz` is a tenant-blind liveness endpoint and does not disclose host or client counts.
- Only the reverse proxy needs a public TCP port; keep the HTTP/WebSocket relay on loopback (if you enable built-in STUN, expose UDP `3478` and `3479` directly on the host).
- The relay stores SHA-256 hashes of tokens, never the tokens. Terminal content
  is never written to disk.
- Pairing codes last 10 minutes and work once.
- Losing the state file just means re-pairing your devices.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `/api/status` has no host | Workstation not connected — check `herdr-remote status` |
| `relay_password_required` | Password differs between the two sides |
| Page loads, terminal never opens | Proxy is not forwarding `Upgrade` headers |
| Drops after ~60s idle | Proxy read timeout too short |
