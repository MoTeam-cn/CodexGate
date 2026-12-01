/**
 * 首字判定：只认真正"往外吐内容"的帧。
 *
 * 为什么不能拿第一个字节：上游第一个帧永远是 response.created（或心跳），
 * 那时候模型还没开始生成 —— 用它算 TTFT 会得到一个"看起来很漂亮但没意义"的数字。
 * 这里认的是 responses 协议的各类 .delta / output_item.added，以及 chat 协议的 delta.content。
 */
const CONTENT_DELTA =
  /"type"\s*:\s*"response\.(output_text\.delta|content_part\.delta|output_item\.added|reasoning_summary_text\.delta|function_call_arguments\.delta|reasoning_text\.delta)"/;
const CHAT_DELTA = /"delta"\s*:\s*\{[^}]*"(content|reasoning_content|text)"\s*:\s*"[^"]/;

export function isContentDelta(text: string): boolean {
  return CONTENT_DELTA.test(text) || CHAT_DELTA.test(text);
}
