# 自建 relay 服务端

*[English](./self-hosted-relay.md)*

relay 用于从外网访问工作站。仅在「自建 relay」模式下需要单独部署；「仅本机」与「局域网 / Tailscale」模式均由 `herdr-remote` 在本地运行 relay，无需额外服务器。

前置条件：Node.js 22+、域名、TLS 反向代理（nginx、Caddy、Traefik、Cloudflare Tunnel 等）。

## Docker

```bash
docker run -d --name herdr-relay --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v herdr-relay:/data \
  -e RELAY_PUBLIC_URL=https://herdr.example.com \
  -e RELAY_PASSWORD=你的密码 \
  -e RELAY_ADMIN_TOKEN=你的长随机管理令牌 \
  -e RELAY_TRUST_PROXY=1 \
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
    environment:
      RELAY_PUBLIC_URL: https://herdr.example.com
      RELAY_PASSWORD: 你的密码
      RELAY_ADMIN_TOKEN: 你的长随机管理令牌
      RELAY_TRUST_PROXY: "1"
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
| `RELAY_P2P_ENABLED` | `remote` 模式为 `1`，`local` 模式为 `0` | 开启 WebTransport（HTTP/3 QUIC）优先直连协调，不通自动回落中转 |
| `RELAY_P2P_CONNECT_TIMEOUT_MS` | `2500` | 优先直连等待窗口（毫秒），超时或失败后自动切入服务端中转 |
| `RELAY_ICE_SERVERS` | 内置国内外混合 STUN 池 | 供工作站探测公网映射的 STUN 列表（逗号分隔 URL 或 JSON 数组；留空则禁用公共 STUN） |
| `RELAY_STUN_PORT` | `0` *（关闭）* | 可选：开启内置 RFC 5389 UDP STUN 服务端口（如 `3478`），对外开放后自动优先下发 |
| `RELAY_STUN_BIND` | *（跟随 `RELAY_BIND`）* | 内置 UDP STUN 服务监听地址 |
| `RELAY_STUN_HOST` | *（从 `RELAY_PUBLIC_URL` 提取）* | 对外通告的内置 STUN 主机名或 IP |

## WebTransport (HTTP/3 QUIC) 直连与中转兜底

在 `remote` 模式下，relay 服务端优先承担认证、直连协调与兜底中转职责（不依赖 WebRTC）：

1. 工作站启动双栈 HTTP/3 WebTransport 服务，自动签发并定期轮换 10 天有效期的自签 ECDSA 证书，通过中继通道将证书 SHA-256 哈希与可达地址（**局域网、Tailscale/组网、公网 IPv6、NAT-PMP、STUN 与可选的 `HERDR_REMOTE_DIRECT_URL`**）通告给已认证浏览器。
2. 浏览器通过 `WebTransport` + `serverCertificateHashes` 并行竞速直连（不受 WebRTC 隐私屏蔽扩展影响，且不受浏览器端 NAT 类型限制）。
3. 直连建立后（通常 10~150 ms），终端 I/O、文件传输、字体分发与 RTT 探测全部通过 TLS 1.3 加密的 QUIC 双向流点对点传输，服务端不经手任何数据流量。
4. 当工作站位于无 IPv6 / 无组网 / 无端口映射的严格 IPv4 NAT（NAT3/NAT4）或防火墙拦截 UDP 时，超过 `RELAY_P2P_CONNECT_TIMEOUT_MS`（或直连失败即刻）自动无缝回落为已有 HTTPS/WSS 中转，并在后台低频重试升级回直连；若工作站有公网 IPv6 或路由器端口转发，可通过环境变量 `HERDR_REMOTE_DIRECT_PORT`（如 `48787`）固定 UDP 端口并在防火墙放行，即可实现稳定直连。
5. 如希望摆脱第三方公共 STUN，可映射 UDP 端口（如 `-p 3478:3478/udp -e RELAY_STUN_PORT=3478`）直接启用服务端内置的轻量 STUN 服务。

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
- 只有反向代理需要公网端口，relay 保持在回环地址上。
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
