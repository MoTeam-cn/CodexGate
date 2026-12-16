# Codex Fast 模式（service_tier=priority）与 `-fast` 虚拟模型

## 结论

- Codex 的 **Fast 不是模型**，是模型目录里每个模型的 **service tier**：
  `{ "id": "priority", "name": "Fast", "description": "2x speed, increased usage" }`
  （部分模型是 "1.5x speed, increased usage"）。Codex UI 里点速度组件看到的"快速额度消耗"就是这段
  description。
- 选中 Fast 后，Codex 在 Responses 请求体里发 `"service_tier": "priority"`。
  `config.toml` 写 `service_tier = "fast"` 或 `"priority"` 都归一成 `priority`；
  `"default"` 时不发这个字段。**自定义 provider（custom）也一样发**（2026-12-16 用本机 Codex 0.177.3 +
  `-c service_tier=priority` / `"fast"` 抓包验证：发到 custom provider 的请求体包含
  `"service_tier":"priority"`，位置在 `stream` 之后、`input` 之前）。
- 这个档位是**上游目录自己声明的**：`/models?client_version=…` 每个模型都带
  `service_tiers: [{ id: "priority", name: "Fast", … }]`、`additional_speed_tiers: ["fast"]`
  （gpt-6.3-astra 为 "2x speed, increased usage"）。网关一直原样透传目录和请求体里的
  `service_tier`，也把上游自报档位写进日志 `service_tier`。**所以 Codex App 里的 Fast 开关走网关
  本来就能生效（只要客户端发 priority）**。
- 0.4.27 起网关额外提供 `<模型>-fast` **虚拟模型 ID**（如 `gpt-6.3-astra-fast`）：
  给只认模型 ID、不会发 `service_tier` 的客户端（new-api、OpenAI SDK、手写 Codex config）一个显式入口。
  注意 **Codex App 的 Fast 开关不需要它**，而且它不一定会出现在 Codex App 的模型选择器里（见下文"Codex 目录"）。

## 网关行为（0.4.27+）

### 请求

- `/v1/responses`
  - `service_tier` 原样透传（白名单字段）；值为 `"fast"` 时归一成 `"priority"`。
  - `model: "<真实模型>-fast"`：解析回真实模型 slug，强制 `service_tier:"priority"`
    （覆盖请求里原来的 flex/default 等），并按 codex 的字段顺序把 `service_tier` 放在 `stream` 之后。
  - 别名解析条件：基础模型在目录里真实存在，且 `service_tiers` 含 `priority`（或 `additional_speed_tiers`
    含 `fast`）。目录里**真实存在**的 `xxx-fast` 模型优先按真实模型走，不被劫持。
- `/v1/chat/completions`
  - `service_tier`：`fast` / `priority` → `priority`，`flex` → `flex`，`auto` / `default` 不发给上游。
  - `model: "<真实模型>-fast"` 同上（换回真实模型 + 强制 priority）。
- 上游请求体里永远不出现 `-fast` 别名。

### 模型目录 `/v1/models`

- 支持 Fast 的真实模型后面紧跟一个 `<slug>-fast` 条目，两种形状都有：
  - codex 形状 `models[]`：`slug: "gpt-6.3-astra-fast"`、`display_name: "GPT-6.3-Astra (Fast)"`，
    其余字段（上下文窗口、base_instructions 等）与基础模型一致；`service_tiers` / `additional_speed_tiers` 清空
    （避免在别名上再挂一个 Fast 开关）。
  - OpenAI 形状 `data[]`：`id: "gpt-6.3-astra-fast"`、`display_name` 同上。
  - `GET /v1/models/<slug>-fast` 可查。
- 不支持 Fast 的模型（目录里没有 priority 档位）不生成别名。
- 真实模型本身就叫 `xxx-fast` 时，不生成/不劫持，原样保留。
- `MODEL_DISABLED`：隐藏基础模型会同时隐藏它的别名；单独写 `foo-fast` 可以只隐藏别名。
- 目录每个模型体积不小（带 base_instructions，13 个模型约 937KB），加别名后约翻倍；Codex 拉目录只在
  HTTPS/回环自定义 provider 下发生（见下）。

### Key 白名单 / 隐藏 / 日志 / 审计

- Key 白名单：允许**基础模型**即可调用它的 `-fast` 别名；只把别名写进白名单时就只允许别名；都允许。
- 隐藏（`MODEL_DISABLED`）：别名和基础模型分别检查；基础模型被隐藏时别名请求回 404 `model_not_found`。
- 日志：`model` = 客户端请求的名字（用别名时记别名），`sentModel` = 实际发给上游的基础模型，
  `responseModel` / `modelAudit` 按基础模型比对（不会因为别名误报 mismatch）。
- `serviceTier` = 上游响应自报的档位（来自 `response.service_tier` 等）。请求了 Fast 但上游自报
  `default` 时，日志 `detail` 带 `tier_downgrade priority->default`，`runtime_logs` 也会写一条 warn。
- 调度、会话粘性、上下文守卫、模型实锤、面板模型链路都用基础模型；`-fast` 只影响 `service_tier`。

### 面板

- 日志「服务档位」和行内摘要：`priority` 显示为 **Fast (priority)**，`flex` → **Flex**，
  `ultrafast` → **Ultra Fast**，其他原样显示。
- 「模型链路」：请求 `gpt-6.3-astra-fast` → 下发 `gpt-6.3-astra` → 自报 `gpt-6.3-astra`，实锤 match。

## Codex 客户端与网关目录（重要）

Codex 只在下列情况从**自定义 provider 的 base_url** 拉 `/models` 作为目录（`model-provider/src/models_endpoint.rs`
的 `supports_gateway_catalog`）：

- base_url 是 `https://…`（无 query），或
- base_url 是**回环** http（`localhost` / `127.0.0.1` / `[::1]`），或
- 显式配置了同源的 `model_catalog_url`（同样要通过 HTTPS 或回环校验）。

本机 Codex 的 custom provider 是 `http://192.168.1.11:43461/v1`（局域网 IP 的明文 http），
不满足条件 —— 日志里能看到它拉的是 `https://chatgpt.com/backend-api/codex/models`（失败/超时后回落到
二进制自带的模型目录）。所以：

- **Codex App 的 Fast 开关照常可用**：目录自带的 `service_tiers` 让 UI 显示 Fast，点开后请求带
  `service_tier:"priority"`，网关透传即可。不需要改任何网关配置，也不需要 `-fast`。
- **`-fast` 别名不会自动出现在这个 Codex App 的模型选择器里**（它不从网关目录取模型）。
  想用它：在 `config.toml` 里直接写 `model = "gpt-6.3-astra-fast"`（实测 Codex 对不在目录里的模型名
  原样发送，网关负责映射）；或者给网关加 HTTPS / 本机回环访问，让 Codex 从网关拉目录（届时两种模型都会出现）。
- 用 OpenAI 兼容客户端 / new-api 时：模型列表里会看到 `gpt-6.3-astra-fast`，选它即可，不用理解 service tier。

## 额度与计费口径

- "increased usage" 的倍率（1.5x/2x）由上游计费/限额决定，网关不计算、不放大、不修改，只透传档位；
  `/v1/usage`、token 统计仍按上游返回的 usage 实际值记。
- **Fast 是否真的生效取决于账号**：本机连的远程号池（Plus、credits 0）发 priority 后上游仍回
  `service_tier:"default"`（见下方实测）。客户端/网关能做的是把档位正确送到上游并在日志里暴露降级；
  上游不给该账号 Fast 权限时，`-fast` 别名和 App 里的 Fast 开关都不会让响应变快或额度翻倍。
- 上下文窗口、自动压缩阈值没有 Fast 专用值：别名与基础模型用同一份上下文窗口和守卫预算。
- 上游当前（2026-12-16）只声明 `priority` 一个 Fast 档位；Codex 代码里还有 `ultrafast` 档位，但上游目录
  没有提供，网关不生成 `-ultrafast` 别名，也不把 `ultrafast` 映射成 priority。

## 2026-12-16 实测记录

- 本机 Codex：`codex-cli 0.177.3`（桌面 App 自带）、`0.178.0-alpha.5`（VS Code 扩展）。
  `codex debug models` 两者目录一致：`gpt-6.3-astra` 等 15 个模型，
  `gpt-6.3-astra.service_tiers = [{"id":"priority","name":"Fast","description":"2x speed, increased usage"}]`，
  `additional_speed_tiers = ["fast"]`。
- 抓包（本地 mock，custom provider）：
  - `-c service_tier="priority"` → 请求体 `"service_tier":"priority"`；
  - `-c service_tier="fast"` → 请求体 `"service_tier":"priority"`（归一）；
  - 默认 / `"default"` → 请求体没有 `service_tier`；
  - `-c model="gpt-6.3-astra-fast"` → 请求体 `model:"gpt-6.3-astra-fast"`，service_tier 缺省（网关映射）。
- 远程网关工作区（`192.168.1.11:43461`）`/v1/models?client_version=0.172.0` 返回 13 个模型，每个都带
  `service_tiers: [{id:"priority", name:"Fast", description:"2x speed, increased usage"（或 1.5x）}]`。
- 远程网关（当时 0.4.26，先于本改动）直发 `gpt-6.3-astra` 小请求实测：
  - `service_tier:"fast"` → 上游 **400** `{"detail":"Unsupported service_tier: fast"}`。上游只认
    `priority`，客户端/网关必须把 `fast` 归一成 `priority`（本版本在 responses 与 chat 两条入口都做）。
  - `service_tier:"priority"` → HTTP 200，但 **`response.service_tier` 仍是 `"default"`**；
    响应头 `x-codex-plan-type: plus`、`x-codex-credits-balance: 0`、`x-codex-credits-has-credits: False`。
    默认档请求同样 200 且 `service_tier:"default"`，两者 usage 相同。**Fast 档位请求被受理了，但这个
    Plus 账号没有真正的 Fast 权限/credits，上游按默认档处理**（什么套餐/credits 才生效由上游决定）。
    网关会记 `serviceTier=default`、`detail=tier_downgrade priority->default`，并在运行日志写 warn ——
    这是"开了 Fast 但没快"的可观察信号。账号有 Fast 权限后，上游若按 priority 处理，日志
    `serviceTier` 会变成 `priority`，不再有 downgrade 警告。

## 测试

`apps/test/run-all.ts`：

- 单元：`supportsFastTier` / `resolveFastAlias`（含真实 `-fast` 模型不劫持）/ `fastAliasEntry` /
  `withPriorityTier`（字段顺序）/ `canonicalServiceTier`；`ModelsService.publicList` 别名生成、
  `fastBaseFor`、`MODEL_DISABLED` 隐藏别名/基础模型；chat `service_tier` 映射。
- 端到端（smoke）：
  - `/v1/models?client_version` 与 `/v1/models` 都带 `gpt-5.1-codex-fast`；`/v1/models/gpt-5.1-codex-fast` 200；
  - `/v1/responses` 请求 `gpt-5.1-codex-fast` → 上游收到 `model:"gpt-5.1-codex"` + `service_tier:"priority"`，请求体不含别名；
  - 普通模型显式 `service_tier:"fast"` → 上游 `"priority"`；
  - 别名继承基础模型的 Key 白名单（只允许别的模型的 Key → 403 `model_not_allowed`）；
  - chat 入口别名与 `service_tier:"priority"` 透传；
  - 日志：`model` 记别名、`sentModel` 记基础模型、`modelAudit=match`。
