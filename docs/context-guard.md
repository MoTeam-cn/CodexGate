# 上下文守卫（CONTEXT_GUARD）与输入 token 估算

适用范围：`/v1/responses`（含经 `/v1/chat/completions` 转译后的请求在 chat 入口不设守卫）。
配置项：`CONTEXT_GUARD`（`block` / `log` / `off`，默认 `block`）、`CONTEXT_HEADROOM`（默认 `0.1`）。
代码：`apps/server/translate/reasoning.ts`（估算）、`apps/server/routes/responses.ts`（拦截）、
`apps/server/models.ts`（`guardContextFor`）。

## 为什么要有这篇

2026-12-16 线上线程 `01a27dbe-d9e4-7643-88c1-4ce5da130034`（Codex App，`gpt-6.3-astra`，272k 窗口）：
Codex 报 "Codex ran out of room in the model's context window"，之后每次请求 200ms 内直接失败。

实际数据（rollout）：

| 口径 | 数值 | 说明 |
|---|---|---|
| 上下文真实占用 | ≈32k tokens | 最后一次成功采样 `input_tokens=32,057`（其中缓存 31,824）+ `output_tokens=151` |
| 线程累计用量 | 200,924 tokens | 10 次采样请求 `total_tokens` 的累加（计费口径），**不是**上下文大小 |
| 3 张截图（detail=original） | 1840 + 1380 + 1380 = 4,600 tokens | 2560×720、1920×720、1920×720，按 32px patch 数 |
| 旧守卫估算 | 274,487 tokens | 把 965,153 字符的 base64 当文本（÷4 ≈ 241,289）+ 文本 33,198 |
| 旧守卫预算 | 232,560 tokens | 272,000 × 95% × (1 − 0.1) |

旧实现把截图的 base64 当文本计数，估算 274,487 > 预算 232,560 → 网关返回
`400 context_length_exceeded`。Codex 把该错误映射成 `ContextWindowExceeded`，调用
`set_total_tokens_full` 把线程的 `tokens_used` 写成 258,400（满窗口）；之后每轮采样前就直接失败，
线程被钉死。**问题不在窗口大小，也不在 20 万累计值，而是网关估算把图片算成了文本。**

## Codex 的输入结构：图片在哪

图片**不是**独立的顶层 input item，也**不是**拼进 user 文本字符串里，而是 `input_image` 这个
content part，出现在两处（`codex-rs/protocol/src/models.rs`、`codex-api/src/common.rs`）：

1. **工具返回的截图**（本事故来源）：`custom_tool_call_output.output`（或 `function_call_output.output`）
   是 content 数组。例如：

```json
{
  "type": "custom_tool_call_output",
  "call_id": "call_...",
  "output": [
    { "type": "input_text", "text": "captured 3 screenshots" },
    { "type": "input_image", "image_url": "data:image/jpeg;base64,...", "detail": "original" },
    { "type": "input_image", "image_url": "data:image/jpeg;base64,...", "detail": "original" }
  ]
}
```

`FunctionCallOutputBody` 序列化为字符串或 `FunctionCallOutputContentItem[]`
（`input_text` / `input_image` / `input_audio` / `encrypted_content`）。
2. **用户发的截图**：`message.content[]` 里的 `input_image`（与 `input_text` 并列）。

所以正确做法是**结构化识别** `input_image` / `input_audio` / `encrypted_content`，
而不是递归数所有字符串的长度。网关只管转发时不破坏结构（`normalizeBody` 原样保留 `input`）。

## 估算口径（对齐 codex `estimate_item_token_count`）

来源：`codex-rs/core/src/context_manager/history.rs`（`APPROX_BYTES_PER_TOKEN = 4`）。

| 内容 | 估算 |
|---|---|
| 文本（`input_text` / `output_text` / 工具 output 字符串） | UTF-8 字节数 ÷ 4，逐项向上取整 |
| `input_image`（普通 / 未标 detail） | 1,844 tokens（`RESIZED_IMAGE_BYTES_ESTIMATE` = 7,373 字节 ÷ 4） |
| `input_image` + `detail:"original"` + base64 data URL | 宽高各 ÷32 向上取整后相乘（patch 数），上限 10,000；只解图片头（PNG/JPEG/GIF/WebP）读尺寸，不解整段 base64 |
| `input_image` + `detail:"original"` + `file_id` | 10,000 tokens |
| `input_image` + 非 base64 URL / 解不出尺寸 | 退回 1,844 tokens |
| `input_audio` | WAV 按 10 tokens/秒；测不出时长按 20 分钟上限预留 12,000 tokens；不数 base64 |
| `reasoning.encrypted_content` | `max(0, floor(len×3/4) − 650)` 字节 ÷ 4 |
| `compaction` / `context_compaction` 的 `encrypted_content` | `ceil(len/3)` 字节 ÷ 4 |
| `function_call` / `custom_tool_call` | `name` + `namespace` + `arguments`/`input` 字符串 |
| `function_call_output` / `custom_tool_call_output` | `call_id` + `name` + output（字符串按文本；数组按 content part） |
| `local_shell_call` / `web_search_call` / `tool_search_call` | 对应 JSON 序列化后按文本 |
| `additional_tools` / `tool_search_output` | `tools` JSON 序列化后按文本 |
| `image_generation_call` | `revised_prompt` 文本 + 有 `result` 时 1,844 |
| 未知类型 | 兜底遍历，但跳过 data URL / `image_url` / `audio_url` / `file_data`，**不把 base64 当文本** |

与 codex 的已知差异（有意保守/安全）：

- 只数 `input`，不数顶层 `instructions` / `tools`。它们确实占窗口，但 codex 以服务端返回的
  `last_token_usage` 为准做自动压缩，网关少算不会抢在客户端之前误拦；多算才会。
- `input_file` 只数文件名，文档内容不计（Codex 协议里没有这一项，留给其他客户端）。
- 音频测不出时长时按满额预留（codex 此时会把 URL 当文本数，可能把 base64 算进去；我们不重复这个坑）。

## 拦截预算：不能抢在 Codex 自动压缩之前

```
budget = min( usable, max( floor(context_window × (1 − contextHeadroom)), auto_compact_token_limit ) )
usable = floor(context_window × effective_context_window_percent / 100)
```

- 默认 `contextHeadroom = 0.1`：`budget = 0.9 × 272,000 = 244,800`，正好等于 Codex 的自动压缩阈值
  （`auto_compact_token_limit` 缺省 = 90% 窗口，见 `/v1/models`）。
- 为什么不能更低：Codex 只在上下文达到 `auto_compact_token_limit` 时才压缩；若网关在 232,560 就拦，
  等于抢在客户端压缩之前返回 400，而 Codex 收到 `context_length_exceeded` 不会自动压缩——
  它会 `set_total_tokens_full` 把线程钉死（openai/codex 同类问题）。**修复前 232,560 的预算
  即使图片估算正确，也会在 232k–244k 区间误杀**。
- 为什么上限是 `usable`：`effective_context_window_percent`（本例 95%）是 Codex 的硬上限
  （`full_context_window_limit` = 258,400），超过它上游也会拒。
- 调大 `contextHeadroom` 不会把预算压到自动压缩阈值以下；调小（如 0.05）预算最高到 `usable`。
- `auto_compact_token_limit` 取模型目录里的值；缺省（null/0）时按 `floor(window × 0.9)`。

## 超限行为

- `contextGuard = "block"`：返回 `400`，`error.code = "context_length_exceeded"`（保持上游同一错误码；
  上游真超限时也是这个码），`message` 带估算值、预算、`context_window` 与
  `auto_compact_token_limit`，并写入请求日志（`outcome=client_error`）。
- `contextGuard = "log"`：只记 `warn` 日志，请求照发。
- `contextGuard = "off"`：不估算、不拦截。
- 估算仍是启发式（文本字节/4、尺寸解析失败退回 1,844），不是 tokenizer；它只负责"明显超窗"的提前拦截，
  精确窗口由上游按真实 tokenizer 判定。

## 测试

`apps/test/run-all.ts`：

- 单元：`[unit] 转译与 reasoning` 里的估算用例——3 张 1080p 截图（每张 base64 > 40 万字符）估算
  5,271 tokens（旧实现约 30 万）；普通图 1,844；original 图 2,040；文本 UTF-8 字节 ÷ 4；
  reasoning/compaction 密文公式；音频上限；非 base64 图退回 1,844。
- 单元：`guardContextFor`——window 272,000 / usable 258,400 / autoCompact 244,800。
- 端到端（smoke）：
  - 带 3 张大 base64 截图的 `/v1/responses` 请求 200 并真的发到上游（修复前 400）；
  - 237,500 tokens 的纯文本请求放行（旧预算 232,560 下会被误杀）；
  - 250,000 tokens 的纯文本请求 400 `context_length_exceeded`、不发上游、写入日志；
  - 错误信息里的 `context_window=272000`。
