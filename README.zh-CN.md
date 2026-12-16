# Herdr Remote

*[English](README.md) · [简体中文](README.zh-CN.md)*

[![latest release](https://img.shields.io/github/v/release/dibin666/herdr-remote?label=herdr-remote&color=0b7285)](https://github.com/dibin666/herdr-remote/releases/latest)
[![node](https://img.shields.io/node/v/herdr-remote)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/herdr-remote)](./LICENSE)

在任意浏览器（包括手机）里使用 [Herdr](https://herdr.dev) 工作区。随时看到哪些编码智能体在运行、在等待确认或已完成，随时随地回应它们，并继续在工作站的终端中输入。

## 快速开始

### 运行环境

- Node.js ≥ 22
- [Herdr](https://herdr.dev) ≥ 0.9.5

### 安装与运行

```bash
npm install -g https://github.com/dibin666/herdr-remote/releases/latest/download/herdr-remote.tgz
herdr-remote
```

首次运行会打开配置向导，之后服务在后台运行。

## 截图

### 桌面浏览器

| 浏览器标签页里的工作区 | 终端设置 |
| :---: | :---: |
| ![浏览器中的 Herdr 工作区：Claude Code 的编辑审批 diff 与 Codex 智能体](docs/screenshots/zh/workspace.png) | ![终端设置对话框](docs/screenshots/zh/settings.png) |
| **多工作站切换** | **Relay 管理面板** |
| ![Herdr 实例切换器](docs/screenshots/zh/switcher.png) | ![Relay 管理面板](docs/screenshots/zh/admin.png) |

### 手机

| 配对 | 回应智能体 | 从终端复制 | 会话控制 |
| :---: | :---: | :---: | :---: |
| ![手机上的配对页面](docs/screenshots/zh/phone-pair.png) | ![手机上的 Claude Code 权限确认](docs/screenshots/zh/phone-approve.png) | ![长按复制菜单](docs/screenshots/zh/phone-copy.png) | ![会话控制面板](docs/screenshots/zh/phone-menu.png) |

### 工作站配置界面 (TUI)

| 状态一览 | 配对设备 |
| :---: | :---: |
| ![herdr-remote 配置界面：概览](docs/screenshots/zh/tui-overview.png) | ![herdr-remote 配置界面：配对码和二维码](docs/screenshots/zh/tui-pair.png) |

## 功能特性

- **多端独立视图**：每个已配对窗口驱动独立的 Herdr 客户端，手机和电脑可同时查看与操作不同工作区。
- **便捷安全配对与自主设备管理**：支持 6 位配对码、扫描二维码与 PWA 应用内扫码配对，设备令牌仅对单台工作站有效；工作站端可直接通过 CLI（`herdr-remote devices`）或 TUI 查看并即时吊销已配对设备。
- **公网中转可选端到端加密（E2EE）**：走中继会话时自动协商 ECDH P-256 + HKDF-SHA256 + 双向 AES-256-GCM 端到端加密（支持配对链接 `#e2ee=` fragment 预共享密钥绑定与 6 位安全指纹核验），公网 Relay 全程仅盲转密文。
- **专为移动端打造的 PWA 体验**：支持安装为独立 PWA，提供触控按键栏（Esc、Tab、Ctrl、Alt、方向键、符号、F 键与自定义快捷短语）、优化中文输入法与语音听写的底部多行草稿输入栏、屏幕常亮开关（Wake Lock）、终端缓冲区查找（`Ctrl+Shift+F`）、无缝长按复制与快捷粘贴。
- **智能体状态感知与离线提醒**：实时汇总单机及多工作站待确认、已完成、运行中的智能体状态，支持在 Agent Inbox 内直接快捷选数字项或自定义文字回复；支持标签页指示、提示音、PWA / VAPID Web Push 推送以及工作站侧离线通知 Webhook（Bark、ntfy、飞书、钉钉、Telegram、通用 JSON 或自定义命令）。
- **智能体专属快捷键与自定义片段**：按键栏自动跟随当前窗格中的智能体（支持 Claude Code、Codex、Gemini CLI 等 24 种），支持调整顺序、重新绑定与自定义常用 Prompt 片段。
- **还原工作站终端体验**：自动沿用工作站终端的配色、字体与字号，支持字体动态流式分发与预测回显；界面内置 Maple Mono NF CN，任何设备上中日文都严格占两格。
- **跨平台 Shell、剪贴板与链接转发**：Windows 支持识别 CMD、PowerShell、Git Bash 与一键新建提权标签页；Linux、macOS 与 Windows 均支持终端内链接与双向剪贴板转发。
- **完整文件与图片工作流**：支持粘贴、移动端选取或桌面直接拖拽文件/截图到终端自动上传并插入路径；工作区文件管理器支持实时过滤、面包屑跳转、文本与图片灯箱预览、复制/插入路径、新建目录、直接上传到当前目录以及异步流式打包下载。
- **带帧压缩的 WebRTC 直连与 WSS 秒开无缝切换**：远程会话先通过 WSS 立即连通（零首屏等待），同时在后台协商直连并经有序无损切换（cutover）升至 DTLS 加密的 WebRTC DataChannel，支持 deflate-raw 帧压缩与零 Base64 二进制文件分片传输（宿主机纯 TypeScript `werift`，零原生 P2P 编译依赖；浏览器端标准 `RTCPeerConnection`，完整兼容桌面端及 iOS/Android Safari、Chrome）。内置 ICE-UDP 与 RFC 6544 ICE-TCP 被动直连、PCP / NAT-PMP / UPnP IGD 自动端口映射、双端口 RFC 5780 STUN、对称 NAT 端口步长预测、Birthday Paradox 打洞与 Fake-IP 过滤，无法直连时自动保持 WSS 中转并在 WebUI 实时展示链路与加密详情。
- **诊断与可观测性**：提供 `herdr-remote doctor` 一键脱敏体检（Herdr socket、Relay RTT、NAT/IPv6/UPnP、Fake-IP/VPN 检测、字体与配色捕获），自建 Relay 支持按需开启 Prometheus `/metrics` 指标端点。
- **灵活连接模式**：支持本机访问、局域网 / Tailscale、官方公共 Relay 或自建私有 Relay。
- **多工作站管理**：单浏览器统一管理多台工作站实例，提供 Relay 运维管理面板。
- **跨平台支持**：支持 Linux、macOS 与 Windows 10/11，提供中英双语 TUI 与后台守护服务。

## 开源协议

MIT
