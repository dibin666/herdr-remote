# 自建 relay 服务端

*[English](./self-hosted-relay.md)*

relay 用于从外网访问工作站。仅在「自建 relay」模式下需要单独部署；「仅本机」与「局域网 / Tailscale」模式均由 `herdr-remote` 在本地运行 relay，无需额外服务器。

前置条件：Node.js 22+、域名、TLS 反向代理（nginx、Caddy、Traefik、Cloudflare Tunnel 等）。

## Docker

```bash
docker run -d --name herdr-relay --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -p 3478:3478/udp \
  -p 3479:3479/udp \
  -v herdr-relay:/data \
  -e RELAY_PUBLIC_URL=https://herdr.example.com \
  -e RELAY_PASSWORD=你的密码 \
  -e RELAY_ADMIN_TOKEN=你的长随机管理令牌 \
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
      # 可选：启用内置双端口 RFC 5780 UDP STUN（3478 + 自动副端口 3479）
      - "3478:3478/udp"
      - "3479:3479/udp"
    environment:
      RELAY_PUBLIC_URL: https://herdr.example.com
      RELAY_PASSWORD: 你的密码
      RELAY_ADMIN_TOKEN: 你的长随机管理令牌
      RELAY_TRUST_PROXY: "1"
      RELAY_STUN_PORT: "3478"
      # 若 RELAY_PUBLIC_URL 经过 Cloudflare 或仅支持 HTTP 的 CDN，请将 RELAY_STUN_HOST 设为直连域名或公网 IP
      # RELAY_STUN_HOST: stun.example.com
      # 可选：接入外部 coturn（--use-auth-secret）以支持双端随机对称 NAT 的 UDP 中继
      # RELAY_TURN_URLS: "turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp"
      # RELAY_TURN_SECRET: 你的-coturn-static-auth-secret
      # RELAY_TURN_TTL_SEC: "3600"
    volumes:
      - relay-state:/data

volumes:
  relay-state:
```

```bash
docker compose up -d
```

### 自行构建镜像

构建上下文是仓库根目录，因为浏览器端资源来自 `packages/relay/web` workspace：

```bash
docker build -f packages/relay/Dockerfile -t herdr-remote-relay .
```

Alpine 官方源较慢时（如中国大陆），可指定镜像源：
`--build-arg ALPINE_MIRROR=mirrors.aliyun.com`。

镜像从 scratch 组装：Alpine 的 Node.js 及其链接的动态库（二进制经 UPX 压缩）、提供 `sh` 和健康检查的 busybox，以及打包好的 relay。剩下的体积主要是网页字体。

## GitHub Releases

```bash
npm install -g https://github.com/dibin666/herdr-remote/releases/latest/download/herdr-remote-relay.tgz
herdr-remote-relay --public-url https://herdr.example.com --password 你的密码 \
  --admin-token 你的长随机管理令牌 --trust-proxy
```

Relay 与 `herdr-remote` 一起发布、使用同一个版本号：每个 GitHub Release 都附带 `herdr-remote-relay.tgz`，同版本的镜像也会同时发布。Relay 不再单独发布到 npm。

包内 `deploy/systemd/` 有现成的 systemd 单元文件。

## 配置项

| 变量 | 默认值 | |
|---|---|---|
| `RELAY_PUBLIC_URL` | `http://127.0.0.1:8787` | 浏览器访问的地址 |
| `RELAY_DEPLOYMENT_MODE` | `remote` | 标记为 relay 操作员后台（`local` 仅由工作站管理的 relay 使用） |
| `RELAY_PASSWORD` | *（无）* | 工作站接入密码。**留空 = 公用 relay** |
| `RELAY_ADMIN_TOKEN` | *（无）* | `/admin` relay 管理面板使用的操作员令牌 |
| `RELAY_BIND` | `127.0.0.1` | 监听地址（Docker 里用 `0.0.0.0`） |
| `RELAY_PORT` | `8787` | 监听端口 |
| `RELAY_TRUST_PROXY` | `0` | 前面有一层会追加 `X-Forwarded-For` 的反向代理时设为 `1`；relay 取最右边一项 |
| `RELAY_AUTH_STATE_FILE` | `~/.local/state/herdr-remote-relay/relay-auth.json` | 设备记录 |
| `RELAY_ALLOWED_ORIGINS` | *（仅同源）* | 额外允许的浏览器来源，逗号分隔 |
| `RELAY_MAX_CLIENTS_PER_HOST` | `16` | 每台工作站允许的浏览器数 |
| `RELAY_MAX_HOSTS` | `1024` | relay 允许登记的工作站数 |
| `RELAY_MAX_PENDING_HANDSHAKES` | `1024` | 最大未认证 WebSocket 握手数 |
| `RELAY_MAX_BUFFERED_BYTES_PER_CLIENT` | `4194304` | 单个浏览器最大待发送缓冲，超出仅断开该慢客户端 |
| `RELAY_HOST_RECONNECT_GRACE_MS` | `30000` | 工作站短暂断线时保留已授权浏览器的宽限时间 |
| `RELAY_P2P_ENABLED` | `remote` 模式为 `1`，`local` 模式为 `0` | 开启后台 WebRTC P2P 直连升级协调；终端 I/O 始终优先通过 WSS 秒开 |
| `RELAY_P2P_CONNECT_TIMEOUT_MS` | `2500` | 兼容保留的旧版直连超时配置项 |
| `RELAY_ICE_SERVERS` | 内置国内外混合 STUN 池 | 伴随 STUN/ICE 列表（逗号分隔 URL 或 JSON 数组；留空则禁用公共 STUN） |
| `RELAY_STUN_PORT` | `0` *（关闭）* | 可选：内置双栈 RFC 5389/5780 UDP STUN 主端口（如 `3478`） |
| `RELAY_STUN_ALT_PORT` | `RELAY_STUN_PORT + 1` *（自动）* | 内置 UDP STUN 副端口，用于 RFC 5780 Change-Port NAT 探测（如 `3479`；设为 `0` 可关闭） |
| `RELAY_STUN_BIND` | *（跟随 `RELAY_BIND`）* | 内置 UDP STUN 主监听地址（`0.0.0.0` / `::` / 留空时自动绑定双栈 `::` 并兼容 IPv4） |
| `RELAY_STUN_HOST` | *（从 `RELAY_PUBLIC_URL` 提取）* | 对外通告的内置 STUN 主机名或 IP；**当 `RELAY_PUBLIC_URL` 位于 Cloudflare 或仅 HTTP 的 CDN 后方时必须显式指定** |
| `RELAY_STUN_ALT_BIND` | *（无）* | 可选：第二块本地 IP，用于完整双 IP × 双端口 RFC 5780 STUN（`OTHER-ADDRESS` 与 Change-IP） |
| `RELAY_STUN_ALT_HOST` | *（从 `RELAY_STUN_ALT_BIND` 推导）* | 可选：与 `RELAY_STUN_ALT_BIND` 对应的第二公网主机名或 IP |
| `RELAY_TURN_URLS` | *（无）* | 可选：外部 TURN 服务地址列表（`turn:` / `turns:`，逗号分隔或 JSON 数组，最多 4 个） |
| `RELAY_TURN_SECRET` | *（无）* | 与 `coturn --use-auth-secret`（`--static-auth-secret`）一致的 HMAC-SHA1 共享密钥 |
| `RELAY_TURN_TTL_SEC` | `3600` | 临时 TURN REST 凭据有效期（秒，范围限制在 `60`–`86400`） |

## WebRTC 增强直连与 WSS 秒开切换

在 `remote` 模式下，会话通过 WSS 立即连通，并在后台无感升级为点对点 WebRTC DataChannel：

1. **WSS 秒开首屏**：浏览器通过 `/ws/client` 完成认证后，终端 I/O 立即经由现有 HTTPS/WSS 链路收发（`relayFirst: true`），完全消除直连等待与首屏白屏。
2. **工作站 NAT 探测与 AutoNAT v2**：工作站内置纯 TypeScript 的 `werift`（零原生 P2P 编译依赖），通过 RFC 5780 STUN 识别自身 NAT 类型与端口步长，检测公网 IPv6 可达性，自动尝试 PCP / NAT-PMP / UPnP IGD 路由映射（同时支持 UDP 与 TCP），并开启 RFC 6544 ICE-TCP 被动模式；relay 会通过防 SSRF 的 AutoNAT v2 回连探测验证公网可达性。
3. **NAT 感知后台协商**：relay 结合工作站 NAT 画像与浏览器 `srflx` 候选的被动观测，自动选择打洞策略（标准 ICE、ICE-TCP 优先、对称 NAT 端口步长预测，或对无解的双随机对称 NAT 快速跳过），使用 RTT/2 启动延时补偿同步双方打洞时机，并在转发 Trickle ICE 候选时自动过滤 Clash/TUN Fake-IP 与虚拟网卡地址。
4. **有序无损切换（`p2p_cutover`）**：当 DTLS 加密的 `herdr-p2p` DataChannel 建立并通过一次性令牌校验后，工作站会在 TCP 保序的 WSS 通道发出 `p2p_cutover` 屏障，确保此前所有中转字节送达后再切换至直连——零丢包、零乱序，此后终端、文件与字体流量全部点对点直传，不经过 relay。
5. **自动 WSS 兜底**：遇到严格企业防火墙、浏览器隐私扩展禁用 WebRTC、或无 TURN 时的双随机对称 NAT（或直连中途断开）时，终端始终平滑保持在 WSS 中转，并在 WebUI 与 `/admin` 实时展示链路状态与回落原因。若工作站具备公网 IPv6 或手动端口转发，可设置 `HERDR_REMOTE_DIRECT_PORT`（如 `48787`，绑定 `48787–48850` 共 64 个 ICE 端口范围）；如需在工作站端关闭 P2P，可设置 `HERDR_REMOTE_P2P=0`。

### 内置双端口 RFC 5780 STUN 与防火墙放行

开启 relay 内置 STUN 可避免依赖第三方公共 STUN，并跨运营商提供精确的 RFC 5780 NAT 类型与顺序端口步长检测：

- 设置 `RELAY_STUN_PORT=3478`（`RELAY_STUN_ALT_PORT` 自动默认为 `3479`；设为 `0` 则仅启用单端口）。
- 在 Docker 中映射两个 UDP 端口（`-p 3478:3478/udp -p 3479:3479/udp`），并在服务器 / 云厂商防火墙放行入站 **UDP `3478` 与 `3479`**；若服务器具备公网 IPv6，请**同时放行 IPv6 的 UDP `3478`/`3479`**（内置 STUN 会自动双栈监听 `::`，便于工作站探测与收集 IPv6 候选）。
- **可选双 IP STUN**：如果服务器拥有两个公网 IP，可配置 `RELAY_STUN_ALT_BIND`（处于 1:1 NAT 后时同时配置 `RELAY_STUN_ALT_HOST`）以启用完整的双 IP × 双端口 RFC 5780 Change-IP/Port 探测。

### 反向代理、CDN 与 `RELAY_STUN_HOST`

- 在 Nginx、Caddy、Traefik 等反向代理后部署时务必设置 `RELAY_TRUST_PROXY=1`，使频率限制与客户端 IP 观测读取反代追加的最右侧 `X-Forwarded-For` 地址。
- **Cloudflare / 仅 HTTP CDN 说明**：若 `RELAY_PUBLIC_URL` 走的是 Cloudflare 代理（橙色云朵）、Cloudflare Tunnel 或其他仅转发 HTTP/WebSocket 的 CDN，UDP STUN 报文无法经该域名到达服务器。请额外准备一个仅 DNS 解析（灰云）的域名（如 `stun.example.com`）或直接填入服务器公网 IP 到 `RELAY_STUN_HOST`。

### 可选：集成外部 `coturn` TURN 服务

**基础兜底不需要部署 TURN。** 直连失败时 `herdr-remote` 会自动通过 relay 自身的 HTTPS/WSS 通道中转，无需任何额外组件。

仅当运维人员希望为“工作站与浏览器同处随机对称 NAT”的场景提供低延迟 UDP/TLS WebRTC 中继时，才需要接入外部 `coturn`：

1. 启动 `coturn` 并启用共享密钥 REST 鉴权（`--use-auth-secret --static-auth-secret=<你的密钥>`）。
2. 在 relay 配置对应环境变量：
   - `RELAY_TURN_URLS`：最多 4 个 `turn:` / `turns:` 地址（逗号分隔或 JSON 数组，如 `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`）。
   - `RELAY_TURN_SECRET`：与 `coturn` 的 `--static-auth-secret` 完全一致。
   - `RELAY_TURN_TTL_SEC`：临时凭据有效期（秒，默认 `3600`，限制在 `60`–`86400`）。

relay 会在每次协商时按 `coturn` REST 规范签发短时 HMAC-SHA1 凭据（`<expiry>:<userId>`）并随 `iceServers` 下发给双方。

## 反向代理

不管用哪个代理，都要转发 WebSocket 升级请求，并设置合理的空闲超时时间 —— 终端在
两次按键之间本来就是空闲的。包内 `deploy/` 里有 nginx 和 Cloudflare Tunnel 的
示例配置。relay 会关闭 WebSocket 压缩并启用 TCP NoDelay；浏览器无人连接时，工作站
会停止业务 heartbeat，同时保留低频 transport keepalive（最小空闲 heartbeat 与
WebSocket ping/pong 探针）以防止反代断开空闲连接并维持 relay 存活。

## 让工作站连过来

在工作站上运行 `herdr-remote`，打开 **Relay** 页面设置：

- **访问方式** → 自建 relay
- **Relay 地址** → `wss://herdr.example.com`
- **Relay 密码** → 与 `RELAY_PASSWORD` 相同（公用 relay 就留空）

按 `s` 保存，到**服务**页面重启，然后检查：

```bash
curl https://herdr.example.com/healthz    # 仅返回存活信息
curl -H "X-Herdr-Host-Id: <host-id>" -H "X-Herdr-Host-Token: <host-token>" \
  https://herdr.example.com/api/status    # 查看当前主机的隔离状态
```

在**配对设备**页面配对手机。

## 公用 relay

`RELAY_PASSWORD` 留空就是公用 relay：任何人都可以把工作站接进来。这样共享是安全的
—— 每台工作站只能通过它自己的主机令牌访问，而这个令牌在那台机器上生成，relay 从不
对外泄露。别人无法把设备配对到你的终端上。

公用 relay 泄露的是带宽，以及「你的工作站在线」这个事实。介意的话就设个密码。

## 说明

- 浏览器可以保存多个工作站连接，底部实例切换器只显示本地已配对的实例，不会枚举 relay 上的其他工作站。
- `/api/status` 按设备令牌绑定的工作站隔离；只有设置 `RELAY_ADMIN_TOKEN` 的操作员后台能查看 relay 全部工作站。
- 如果 WebUI 与 relay 不同源，必须将精确来源加入 `RELAY_ALLOWED_ORIGINS`；relay 不会反射任意来源。
- `/healthz` 只返回存活信息，不公开工作站或客户端数量。
- 只有反向代理需要公网 TCP 端口，HTTP/WebSocket relay 保持在回环地址上（若启用内置 STUN，则在宿主机直接放行 UDP `3478` 与 `3479`）。
- relay 只保存令牌的 SHA-256 哈希，不保存令牌本身；终端内容永不落盘。
- 配对码 10 分钟过期，且只能用一次。
- 状态文件丢了只需重新配对设备，没有别的后果。

## 排查

| 现象 | 原因 |
|---|---|
| `/api/status` 中没有主机 | 工作站没连上 —— 检查 `herdr-remote status` |
| `relay_password_required` | 两端密码不一致 |
| 页面能开但终端不出来 | 代理没转发 `Upgrade` 头 |
| 空闲 60 秒左右断开 | 代理读超时太短 |
