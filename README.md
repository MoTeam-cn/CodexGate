# CodexGate

把多个 Codex / ChatGPT 账号聚合成一个 OpenAI 兼容网关。请求按账号池调度，
发出去的流量在 TLS 指纹、请求头、请求体上都对齐 codex 客户端。

- **协议**：`/v1/responses`（含 SSE）、`/v1/chat/completions`、`/v1/models`、`/v1/images/generations|edits`
- **号池**：OAuth 账号（本机回调 / 手动粘贴授权码）与 API Key 账号混用；会话粘性、冷却、额度感知调度
- **模型**：每个账号的模型列表从 `/models` 实时拉取，没有"全局默认模型"这回事
- **探活**：真实发一次流式请求，核对上游自报的模型是不是你要的那个（掺水会记录）
- **生图**：`gpt-image-2` 白名单转发，面板里可以一键自检
- **指纹**：rustls 套件顺序 / ALPN / UA / 请求头白名单 / 请求体归一，对齐 codex 0.172.0
- **面板**：挂在 `/panel`，首次访问自己设口令，请求与响应全程 ECDH+AES-GCM 加密
- **更新检查**：面板直接问 GitHub Releases 拿最新版本，跟后端版本比；结果在浏览器缓存 6 小时
- **上下文守卫**：输入估算对齐 codex（图片按 patch / 1,844 计，不数 base64），拦截预算不低于 codex 自动压缩阈值；详见 [docs/context-guard.md](docs/context-guard.md)
- **Fast 模式**：Codex 的 Fast 就是 `service_tier:"priority"`，网关原样透传（日志里 priority 显示为 Fast）；另提供 `<模型>-fast` 虚拟模型 ID（如 `gpt-6.3-astra-fast`）给只认模型名的客户端；详见 [docs/fast-mode.md](docs/fast-mode.md)
- **依赖**：单进程 + SQLite，不需要 Redis，也不需要 Docker

## 兼容性：只认流式（Codex 版）

上游（codex backend）只做流式，网关也**不做伪装**：

| 情况 | 行为 |
|---|---|
| 客户端没带 `stream: true` | 默认直接 400 `stream_required`，message 写明"本网关是 Codex 版，请加 stream: true" |
| 想要老客户端也能用 | 设置页「兼容性」把 `streamPolicy` 改成 `aggregate`：网关按流式发上游，再把 SSE 聚合成 JSON 返回（响应头 `x-cgw-aggregated: 1`） |
| 客户端带了 `temperature` / `top_p` 等 | 转发前剥掉（上游会 400 `Unsupported parameter`），请求日志记 `drop:temperature` |

上游错误里若是 `{"detail":"…"}` 这种形状，会拆掉 JSON 外壳直接给人话。

## 自用模式（SELF_USE_MODE）

默认关。关着的时候，网关给调用方的错误只说结论：

```
400 {"error":{"code":"stream_required","message":"本网关只支持流式响应：请在请求里设置 \"stream\": true。"}}
403 {"error":{"code":"endpoint_not_allowed","message":"当前凭据无权调用该接口"}}
```

打开（设置页「兼容性」里的开关）之后，才会在 message 里附上"`streamPolicy` 改成 aggregate"、
"当前白名单有哪些"这类内部指引 —— 自己用的网关图省事，对外分享的网关别把这些变量名教出去。

## 请求日志：一条都不漏

- 路由正常收尾会写一条（含 model 实锤、六维 usage、引擎信号）
- **网关自己拒绝的请求也会写**：鉴权失败、接口白名单、出口不可用、`stream_required`、模型不允许、上下文超限…
- 万一还有哪条分支忘了写，`/v1` 会在响应关闭后 4 秒再确认一次，没有就补一条
  `outcome=client_error, errorCode=unlogged` 的 auto 日志（一眼能看出是哪个路径漏了）
- 写日志失败本身也不会把请求打挂（会打一行 `[cgw] 写请求日志失败` 到 stderr）

## 接口白名单（谁能调哪个接口）

网关开放的接口：`responses` / `chat` / `images` / `models` / `usage`。两层白名单，都是**留空 = 全开**：

- **Key 级**（面板「密钥」→ 勾选 / 行内「接口白名单」）：这个 Key 只能调列出来的接口，越权也 403 `endpoint_not_allowed`。
  典型用法：只给 Codex CLI 的 Key 只勾 `responses`；只认 chat 的客户端另发一个只勾 `chat` 的 Key。
- **账号级**（账号详情 → 接口白名单）：这个账号只承接哪些接口。调度时直接过滤，例如两个号为 chat 专用，
  `responses` 请求就不会落到它们身上（没有可用号时老实回 503 `no_available_account`）。

## 令牌自动刷新

订阅账号的 access_token 由**服务端自己维持**，不用你管：

- 巡检：每 `tokenRefreshIntervalSec` 秒（默认 60）扫一遍，剩余寿命小于 `tokenRefreshLeadSec`（默认 300）就刷
- 请求路径：每次调用前确认令牌还够用，快过期就先刷（同一账号并发只刷一次）
- 401 兜底：上游突然 401 时，立即强制刷新并重发同一份请求（responses / chat / images 三条路都有）
- refresh_token 失效（invalid_grant 等）：账号自动标成「异常」并提示重新登录，不再拿死票打接口
- 全部热更：设置页「令牌刷新」里改开关/间隔/提前量，保存即生效

账号列表新增「令牌」列：有效 / 即将过期 / 已过期 / 不可刷新，tooltip 里有精确到期时间、剩余时长、上次刷新时间；行内还有「刷新令牌」按钮（想立刻换票时用）。

## 套 new-api / 其他聚合网关（超时与"日志里没有"的说明）

new-api、one-api 这类中间层会先接你的客户端，再把请求转给 CodexGate。能通，但有三件事要对齐：

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 403/400 `invalid_client_identity` | new-api 以 `Go-http-client/1.1`、不带 `originator` 转发，过不了 Codex 指纹守卫 | 给 new-api 单独发一个 Key，并把「Codex 指纹」关掉（`useCodexFingerprint: false`）；或把它当普通 OpenAI 客户端，用 `guardMode=lenient` |
| 400 `stream_required` | new-api 默认请求非流式，而本网关只认 `stream: true` | 在 new-api 渠道里勾选「流式」，或把本网关的 `streamPolicy` 设为 `aggregate`（由网关把 SSE 聚合成 JSON） |
| 一直等到超时、日志里查不到 | **0.4.23 及更早的真实 bug**：上游 401 后刷新令牌失败，代码重复去读已被消费的上游响应流，Promise 永不结束；客户端等到断开，日志只剩 4 秒后的 `unlogged` 占位 | 升级到 0.4.24+：401 会立刻返回上游错误、强制刷新后只重试一次、失败即按冷却处理，日志里是一条真实记录 |

接法：new-api 里用 **OpenAI 类型**渠道，Base URL 填 CodexGate 根地址（`http://127.0.0.1:8787`），
Key 填 `sk-cgw-*`。**不要**选 new-api 的 codex 渠道类型——它会把 Base URL 拼上
`/backend-api/codex/responses`，那是直连 ChatGPT 上游用的路径，网关没有这个地址。

## 多语言

面板支持中文 / English 切换（顶栏右侧），选择记在 localStorage；naive-ui 组件内部文案、日期格式也跟着切。

```
apps/web/src/i18n/zh.ts   基准词典（新增文案先写这里）
apps/web/src/i18n/en.ts   英文词典（测试会强制两边键一致）
```

用法：`const { t } = useI18n();` → `t("account.col.token")`，支持 `{n}` 占位；缺词回落到中文，再缺则原样输出键名（开发期一眼能看见漏了）。

## 快速开始

Docker（镜像在 GHCR，基于 `node:24-bookworm-slim`）：

```bash
docker run -d --name codexgate -p 127.0.0.1:8787:8787 \
  -v codexgate-data:/data --restart unless-stopped \
  ghcr.io/moteam-cn/codexgate:latest
```

或者用 compose：`cd deploy && docker compose up -d`。

本地跑（Node ≥ 22.18，直接执行 TypeScript）：

```bash
cd apps
npm install && npm --prefix web install && npm --prefix web run build
npm start          # Windows 也可以直接双击 start.cmd
```

打开 `http://127.0.0.1:8787/panel/`，设置面板口令即可使用。
面板路径可以用环境变量改（重启生效）：`-e PANEL_PATH=/manage` → 面板与接口都搬到 `/manage/`。

## 路径

| 路径 | 用途 |
|---|---|
| `/v1/*` | 客户端 API（给 Codex / OpenAI SDK 用） |
| `/{panelPath}/` | 管理面板，默认 `/panel/`，前端哈希路由 `#/accounts` |
| `/{panelPath}/api` | 面板接口（加密信封） |

`panelPath` 可配（`PANEL_PATH` 或 config.yaml），面板与接口一起搬走，根域不放面板。

## 监听地址与公网暴露（重要）

默认 **只监听 `127.0.0.1:8787`**，局域网/公网都连不进来。要手机或别的机器访问：

- 可信内网直连：显式设 `HOST=0.0.0.0`，面板仍走 ECDH+AES-GCM 通道（首次连接的 TOFU 信任需要自己核对指纹）
- 对公网提供 `/v1`：**务必**放 HTTPS 反代（Caddy/Nginx）后面，只把 `/v1/*` 暴露出去；面板不要直接对公网
- Docker compose 默认也只绑宿主机回环（`127.0.0.1:8787:8787`），要局域网直连再改成 `0.0.0.0:8787:8787`

落盘加密现在是真的：账号 access/refresh/id_token、API Key 账号的上游 Key、Key 的透传上游 Key、`admin.json`
里的管理令牌都用 `data/master.key` AES-256-GCM 加密（AAD 绑定行/列）；老库启动时自动把明文补成密文。
完整审计结论与逐条修复见 [docs/security-audit-2026-12-16.md](docs/security-audit-2026-12-16.md)。

## 配置

配置写在 `data/config.yaml`（首次启动自动生成，带注释），分两类：

- **热更**：出站代理、超时、探活、模型校验、生图模型、上下文守卫…… 面板里改完立即生效
- **需重启**：端口、面板路径、TLS/ALPN 套件、UA 指纹、数据目录…… 只能在文件里改

优先级：**面板覆盖（数据库）> 环境变量 > config.yaml**。

```yaml
restart:
  port: 8787
  panelPath: "/panel"
  fingerprintOriginator: "codex_cli_rs"
  fingerprintUaVersion: "0.172.0"
hot:
  upstreamProxy: "http://127.0.0.1:10808"   # 留空则直连
  probeEnabled: true
  imageModel: "gpt-image-2"
  imageModels: "gpt-image-2,gpt-image-1.5,gpt-image-1"
```

## 命令行

面板口令是单向 scrypt 哈希，忘了只能靠命令行（在 `apps/` 下执行）：

```bash
node server/cli.ts status            # 是否初始化 / 身份指纹 / 票据数
node server/cli.ts reset-key         # 清口令，下次访问重新初始化
node server/cli.ts set-key <新口令>   # 直接设新口令
node server/cli.ts reset-all --yes   # 删库 + 主密钥 + 身份密钥
```

## 开发

```bash
npm test                              # 后端测试 + 前端静态检查 + 端到端（含 mock 上游）
npm --prefix web run build            # 构建面板
npm --prefix web run dev              # 面板热更新（自动代理 /api）
```

## 文档

- [docs/codex-wire.md](docs/codex-wire.md) —— 上游接口、SSE 语义、生图协议（源码级核对）
- [docs/security.md](docs/security.md) —— 初始化、口令、通道加密、落盘加密与它的边界
- [docs/implementation.md](docs/implementation.md) —— 代码结构与关键实现
- [docs/DESIGN.md](docs/DESIGN.md) —— 设计取舍

## 更新检查

有新版时**进面板就会弹一次窗**（同一版本只弹一次，之后顶栏留一个黄色标签）。链路：

1. 前端先问服务端 `update.check` —— 走网关自己的出口，可套代理、可换镜像源，国内也能查；
2. 服务端查不到时，浏览器再直连 `api.github.com` 兜底；
3. 两边都失败就明说原因，**不伪造版本、不亮"可更新"标记**。

结果在浏览器 localStorage 缓存 **6 小时**（GitHub 未登录限额 60 次/小时），服务端另有 6 小时内存缓存；
点「重新检查」会强制绕过两层缓存。

```yaml
hot:
  updateRepo: "MoTeam-cn/CodexGate"
  updateApiBase: "https://api.github.com"   # 国内换反代前缀，例 https://gh-proxy.com/https://api.github.com
  updateUseProxy: true                      # 服务端查询走「网络与出口」里的代理
  updateCacheSec: 21600                     # 服务端缓存 6 小时
```

仓库已公开，检查开箱可用。国内浏览器直连 `api.github.com` 不稳时，把 `updateApiBase` 换成反代前缀
（实测可用：`https://gh-proxy.com/https://api.github.com`），或让服务端出口走代理（`updateUseProxy: true`）。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。
