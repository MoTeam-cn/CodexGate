# CodexGate 安全审计报告（2026-12-16）

审计对象：`apps/` 工作副本（审计过程中 Lead 已修复部分项，本报告按 13:15 现状复核；git 快照 `apps/.tmp/push` HEAD `856316d` **尚未包含**这些修复）。方法：逐文件静态阅读 + 有限运行时复现（临时 DATA_DIR）；未改任何源码。范围：认证/权限、注入与文件处理、数据落盘与日志、面板前端、/v1 代理层、依赖与默认配置。

> 重要：本次审计期间已修复、**不再列为开放问题**：`startedAt` 未定义（原 v1.ts:158）、超大请求体导致未捕获异常/进程退出（现 body.ts:1-47 有 idle timeout 与 finish 保护）、面板登录失败锁定（secure.ts:37-70）、admin token 定时安全比较（tokens.ts:29-41）、握手会话上限 4096（handshake.ts:67-78）、OAuth 回调页转义（oauth.ts:437-448）、chat 401 后重复读取卡死（chat.ts:139-178）。**但 push 的 HEAD 仍是旧代码，需提交后方可发布。**

## 高

**H1. 文档宣称的落盘加密实际未启用，凭据明文入库**
- 位置：`server/crypto/vault.ts:38-62`（`sealString/openString` 实现）、`server/store/db.ts:14-17`、`server/store/accounts.ts:97`、`server/tokens.ts:12-25`、`docs/security.md:96-100`
- 路径/前置：任何能读到 `data/` 备份、磁盘镜像、WAL 或误配权限的人；grep 显示 `seal/open` 在 vault.ts 之外 **零调用**，当前 `apps/data` 无 `master.key`，DB 中账号 `access_token/refresh_token/id_token/api_key` 均为明文；`admin.json` 存明文 `cgk_` 令牌（本机 `-rw-r--r--`）。
- 影响：上游账号令牌/API Key 与管理令牌可直接被窃取，接管号池与面板；文档误导运维以为已加密。
- 修复：把 `sealNullable/openNullable` 接入 accounts/keys/admin token 的读写路径（或删除该承诺并明确风险），并给 `data/`、`admin.json`、`config.yaml` 设 0600/0700。**已验证**（代码与数据目录核对）。

**H2. 面板 TOFU 指纹未与身份公钥绑定，固定指纹可被绕过**
- 位置：`web/src/crypto/channel.ts:170-182`，服务端 `server/crypto/handshake.ts:56,94-101`
- 路径/前置：主动网络中间人（默认面板是明文 HTTP，局域网/公网路径均可）。服务端返回 `identityPub`、`signature`、`fingerprint` 三个字段；前端只校验签名与"回显的 fingerprint 等于 localStorage 固定值"，**没有用 identityPub 重新计算指纹**。攻击者用自造密钥对签名、原样回填旧指纹即可通过校验。
- 影响：即使用户已 pin 指纹，中间人仍可完成握手、解密/篡改面板口令、票据和全部管理操作。
- 修复：前端用 `SHA-256(identityPub SPKI)` 自行计算并分组（与 handshake.ts:56 一致），再与 pin 比较；禁止信任响应里的 `fingerprint` 字段。**已验证（代码级）**；建议加一条用替换密钥+保留指纹的自动化测试。

**H3. 默认监听 0.0.0.0 + 明文 HTTP 面板，Docker 直接发布 8787**
- 位置：`server/config.ts:57`、`Dockerfile:27`、`deploy/docker-compose.yml:7-8`；`server/app.ts`/fastify 无 TLS 监听（只有 HSTS/CSP 依赖 X-Forwarded-Proto）
- 路径/前置：按 README/compose 默认启动即暴露到宿主机所有网卡；无 TLS 时 admin token、面板票据、/v1 API Key 明文过网；H2 可主动 MITM。
- 影响：公网直连时凭据可被窃听，面板可被接管；仅靠 ECDH 通道无法认证服务端（TOFU 首连无保护，配合 H2 连后续也失效）。
- 修复：默认 `HOST=127.0.0.1`（或 compose 绑定 `127.0.0.1:8787:8787`），外网必须经 HTTPS 反代并在文档中写明；不要把明文面板直接暴露公网。**已验证**。

**H4. 面板票据永不过期，且长期存于 localStorage**
- 位置：`server/store/admin.ts:90-98`（`checkTicket` 只查哈希并刷新 last_used_at）、`panel/secure.ts:76,134`、`web/src/crypto/channel.ts:24-25`
- 路径/前置：XSS/同机读文件/浏览器同步或 `admin.json` 泄露；文档 security.md:107 宣称"30 天"，代码无任何时间判断。
- 影响：一次泄露即永久面板会话（30 天为虚标）；改口令才吊销。
- 修复：`checkTicket` 增加 `created_at/last_used_at` 过期判断（与文档一致），并缩短票据 TTL。**已验证（代码级）**。

## 中

**M1. 生图接口未校验 Key 的 modelAllow 白名单**
- 位置：`server/routes/images.ts:52-67`；对比 chat.ts:70、responses.ts:114
- 路径/前置：持有被限制模型的 `sk-cgw-*` 调用 `POST /v1/images/generations|edits`，只要模型在全局 imageModels 清单即放行。
- 影响：Key 级模型白名单被绕过（越权使用生图模型）。
- 修复：在 images 路由加与 chat/responses 相同的 `key.modelAllow` 校验。**已验证**。

**M2. 错误响应/日志泄露内部信息，selfUseMode 未覆盖全部路径**
- 位置：`routes/responses.ts:151,164,225`、`routes/images.ts:64-65`、`routes/chat.ts:135,199`、`routes/chat.ts:87`、`docs` 约定见 `selfuse.ts:1-17`
- 路径/前置：任何有效 Key（甚至 401/404 前的模型错误）触发；上游错误原文 `truncate(text,300)` 返回客户端并 300/600/800 字写库；`e.message`（含内部地址/栈片段）直出；账号 ID、`REASONING_CONFLICT=strip`、`imageModels`、"设置→生图模型" 等提示无条件返回，绕过 `selfUseMode`。
- 影响：泄露号池账号标识、配置项名与上游原始错误（可能含上游账号/限额信息），便于探测与社工。
- 修复：对客户端统一返回脱敏错误码+requestId；原始错误只进受控日志并脱敏；所有 knob 提示改走 `detailFor/hintFor`。**已验证**。

**M3. /v1/usage 接受 admin token 返回全局汇总，且旧 admin 令牌可调 /v1**
- 位置：`server/auth.ts:21-36`、`server/http/plugins/v1.ts:204-220`、`server/panel/secure-api.ts:35-38`、`server/panel/api.ts:56`
- 路径/前置：拿到 `ADMIN_TOKEN` 或 `admin.json` 令牌者可当 API Key 用（返回 admin 身份），`GET /v1/usage` 无 key 时返回 `tokenSummary(24h)` 全局用量；legacy `?action=` 路径仍只凭 `x-admin-token` 访问全部面板动作，绕过加密通道/票据。
- 影响：令牌泄露（或 H1 明文泄露）后权限为全量管理员；自动化令牌无最小权限。
- 修复：`/v1` 只接受 `sk-cgw-*`；`/v1/usage` 的 admin 分支改为显式管理接口或删除；legacy `?action=` 路径默认关闭或仅限 localhost。**已验证**。

**M4. 配置热更新日志打印敏感值；启动日志打印代理 URL**
- 位置：`server/panel/api.ts:392`（`配置热更新 key = JSON.stringify(typed)`）、`server/index.ts:23`（`cfg.upstreamProxy` 原样）
- 路径/前置：管理员在面板保存含 `user:pass@` 的代理或改密钥类配置；日志写入 `runtime_logs`（DB）并可见于面板。
- 影响：代理凭据/上游地址落库并展示给有日志读取权的人（当前仅管理员，但扩大泄露面）。
- 修复：日志对 URL userinfo 与疑似密钥做脱敏（`redact()`）。**已验证**。

**M5. 面板静态回退页使用明文令牌 + 旧式明文 API**
- 位置：`server/panel/panel.html:41,48,57,275`、`server/http/plugins/panel-static.ts:13`（无 dist 时回退）
- 路径/前置：部署未构建 web 或误删 dist 时启用；令牌存 localStorage 并以 `x-admin-token` 明文请求，绕过 ECDH 通道与票据；页面 `esc()` 不转义单引号且大量 `innerHTML`。
- 影响：回退模式下凭据暴露面回到明文，且存在潜在 DOM-XSS（是否可利用**需验证**，取决于字段上下文）。
- 修复：移除回退页或强制其走加密通道；生产启动时检查 dist 缺失直接报错。**已验证（明文路径）/需验证（XSS）**。

## 低 / 信息

- **L1 管理配置注入与误操作**：`panel/api.ts:363-394` 允许热改 `upstreamBase/upstreamProxy/updateApiBase/updateRepo`；`config-file.ts:210-232` 以字符串拼接写 YAML，仅转义双引号不处理换行，管理员可写入换行破坏/注入配置行；`updateApiBase` 可由管理员指向任意内网地址（SSRF，含 10s/512KB 限制），但前提已是管理员。修复：YAML 序列化改用库、更新地址限定 https 白名单。**已验证**。
- **L2 供应链**：根目录无 `package-lock.json`（仅 web 有），Docker/CI 用 `npm install --no-audit` 且 Actions 以 tag 引用（`ci.yml:14-15,19`、`docker.yml:23-48`）。影响：依赖投毒/漂移。修复：提交 lockfile、`npm ci`、Actions 固定 SHA。**已验证**。
- **L3 日志与隐私**：`logger.ts:14-43` 无脱敏；请求日志含 IP/UA/上游原文（`store/logs.ts:43`）；`/v1/usage` 的 admin 汇总（见 M3）。**已验证**；属可接受留存但需在隐私说明写明并设保留期。
- **L4 运维风险**：`cli.ts:74-88` `reset-all --yes` 会删除 `dataDir` 下除 config.yaml 外全部内容，未校验 dataDir 是否被误配（如 `/` 或用户目录）。修复：拒绝危险根路径并二次确认。**已验证（代码级）**。
- **L5 代理头**：`fastify-app.ts:33` `trustProxy: true` + `headers.ts:36` 信任 `X-Forwarded-Proto`；直连时客户端可伪造为 https 影响 HSTS/安全头判断（当前无 cookie，影响有限）。修复：按实际反代跳数配置 `trustProxy`。**已验证**。
- **L6 响应头透传**：`respond.ts` 的 `setUpstreamHeaders` 仅剔除 `RESPONSE_DROP_HEADERS`（constants.ts:81-85），其余上游头（如 `content-disposition`）原样转发。修复：改为白名单（`content-type`、`x-request-id` 等）。**需验证**是否有恶意上游场景（上游通常可信）。
- **L7 历史文档**：`docs/security.md:33` 明示旧 `ADMIN_TOKEN` 被接受，建议改为下线；`README.md:144` 的 reset-all 描述"删主密钥"与 H1 现状不符。

## 设计取舍 / 已知限制（不计为漏洞，但需在文档写明）
- TOFU 首连无法防 MITM；当前 HTTP 面板使该限制可被主动利用（见 H2/H3）。
- 单机部署下 master key 与库同机，无法防整盘失窃（文档已承认，但加密本身尚未接线，见 H1）。
- 无 CORS 响应头使浏览器跨站读取受限（不构成漏洞）；面板以路径隐藏换安全性不可依赖。
- 依赖 GitHub Release 内容渲染更新说明：`UpdateBadge.vue:89` 仅此一处 `v-html`，但 `web/src/util/md.ts` 先转义 HTML 且链接限 http(s)，**未发现 XSS**；风险仅在 GitHub 账号/仓库或 `updateApiBase` 被控制（管理员权限），属低风险供应链。
- `Identity` 首次生成、`admin.json` 单副本存储等可靠性/恢复问题非安全边界。

## 未覆盖 / 需后续验证
- 未做完整动态模糊测试、依赖 CVE 扫描（无 lockfile 无法准确锁定）、Windows/Docker 实际网络暴露验证。
- `writeHotValueToFile` 换行注入的可利用性、"旧版 panel.html" DOM-XSS 实际利用链未做运行时验证，标 **需验证**。
- 未逐一审计所有面板动作的输入校验（如 SQL 参数化已抽查，未见拼接）与 OAuth 回调状态机时序攻击。
- 测试套件未运行（受审计只读约束；工作副本在审计期间被修改，结果以 13:15 快照为准）。

## 总体结论
**当前不建议将面板直接暴露公网。** 仅 `/v1` 网关在"强制 HTTPS、`HOST=127.0.0.1`/反代、轮换并移除旧 admin 令牌、修复 H1 落盘密钥"后可对外提供 API；面板应仅经内网/HTTPS 反代访问。上线前必须完成：**H1（真正加密或更正文档+收紧文件权限）、H2（前端重算指纹）、H3（默认绑定与 TLS）、H4（票据过期）**；高优先级中等项：M1（生图 modelAllow）、M2（错误脱敏）、M3（admin token 收敛）；另把已修代码提交到 git 并重新打 tag（`856316d` 仍含旧 bug）。

---

## 修复状态（0.4.24 实施记录，2026-12-16 晚）

审计后已落地并在工作副本验证（测试 616 通过 / 0 失败）：

| 编号 | 修复内容 | 测试 |
|---|---|---|
| H1 | 账号 `access_token/refresh_token/id_token/api_key`、Key `passthrough_key`、`admin.json` 令牌全部 AES-256-GCM 落盘；AAD 绑定行 id/列（`accounts:{id}:{col}`、`api_keys:passthrough_key`、`admin:token`）；启动时 `secrets-migrate` 幂等补加密 | `[unit] 落盘加密（vault）` 新增 15 条断言（落库密文/读回明文/跨行搬家失败/迁移幂等/admin.json 无明文） |
| H2 | 前端用 `spkiFingerprint(identityPub)` 本地现算指纹再比 pin，不再信任响应里的 `fingerprint` 字段 | `[unit] 面板加密通道` 校验前端算法与服务端/CLI 一致 |
| H3 | 默认 `HOST=127.0.0.1`；`start.cmd` 同步；compose 与 docker CI 冒烟改绑 `127.0.0.1:8787`；README 写明公网必须 HTTPS 反代 | `config.yaml 与热更新边界` 断言默认 host |
| H4 | 票据 30 天不活动失效 + 最长 90 天；过期即删 | `面板凭据` 新增 5 条断言 |
| M1 | 生图路由补 `key.modelAllow` 校验（与 chat/responses 一致） | smoke：白名单外的生图模型 403 且不转发上游 |
| M2 | responses/chat/images 的错误文案按 `selfUseMode` 收敛：非自用模式不返回账号 ID、配置项名、上游原始错误；内部细节只进日志 | `[unit] 自用模式与账号查重` + 既有不泄露断言 |
| M3 | `/v1` 只接受 `sk-cgw-*`（管理令牌不再能当 API Key）；`/v1/usage` 只返回本 Key 用量；旧式 `?action=` 入口仅限本机回环 | smoke：admin 令牌调 `/v1/models`、`/v1/usage` 均 401；Key 调 usage 无全局汇总 |
| M4 | 启动日志与热更新日志经 `redact()`（代理 userinfo、`sk-`/`cgk_`/Bearer 令牌） | `config.yaml 与热更新边界` 断言脱敏 |
| M5 | 删除旧 `server/panel/panel.html` 明文回退页；未构建时 503 纯文本，不再有 `x-admin-token` 明文链路 | 原有静态检查仍通过 |
| L1 | 配置回写改用 JSON 序列化（YAML 子集），换行无法注入新键；`updateApiBase` 强制 https | 注入用例断言不产生 `adminToken` 键 |
| L4 | `cli.ts reset-all` 拒绝盘符根/用户主目录/当前目录作 dataDir | — |
| L5 | `trustProxy: false`；`X-Forwarded-Proto` 仅采信本机回环来源 | — |
| L3 | 隐私边界写入 `docs/security.md`；请求日志保留 IP/UA/上游原文用于排障 | 文档 |
| L2 | 补 `apps/package-lock.json`（lockfileVersion 3）；CI 与 Dockerfile 改用 `npm ci`；Actions 仍以 tag 引用（固定 SHA 需人工核对，留待后续） | CI/Docker 构建 |

补充（0.4.25）：浏览器验证面板时发现 CSP `connect-src 'self'` 把更新检查的「浏览器直连 api.github.com 兜底」拦掉，已放行 `https://api.github.com` 并加断言。

未处理/保留说明：L6（上游响应头原样透传）未改白名单——codex 客户端依赖部分自定义头，改动风险大于收益；
L7 文档已按现状更新（`README.md`、`docs/security.md`、`docs/implementation.md`）。
