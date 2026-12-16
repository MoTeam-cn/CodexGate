import { deriveHex } from "#server/utils.ts";
import { canonicalServiceTier } from "#server/fast.ts";

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c: any) => (typeof c === "string" ? c : c?.text ?? "")).filter(Boolean).join("\n");
  }
  return "";
}

/**
 * Chat Completions → Responses。
 * 注意：这个入口拿不到客户端的 reasoning 密文（chat 协议里没有这个字段），
 * 所以走这条路的请求一律按"无状态单轮 + 无 reasoning 回放"处理。
 */
export function chatToResponses(request: any, opts: { defaultModel: string; cacheKeySeed?: string }): any {
  /* OpenAI chat 的 service_tier：priority/flex 直通；fast 归一成 priority；auto/default 不发给上游 */
  const tier = canonicalServiceTier(request.service_tier);
  const out: any = {
    model: String(request.model ?? opts.defaultModel),
    stream: request.stream === true,
    ...(tier ? { service_tier: tier } : {}),
    store: false,
    tool_choice: "auto",
    parallel_tool_calls: true,
    include: [],
    input: []
  };

  const input: any[] = out.input;
  for (const msg of request.messages ?? []) {
    const role = String(msg.role ?? "user");
    if (role === "tool" || role === "function") {
      input.push({ type: "function_call_output", call_id: String(msg.tool_call_id ?? ""), output: textOf(msg.content) });
      continue;
    }
    if (role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        input.push({
          type: "function_call",
          call_id: String(tc?.id ?? ""),
          name: String(tc?.function?.name ?? ""),
          arguments: String(tc?.function?.arguments ?? "{}")
        });
      }
      const text = textOf(msg.content);
      if (text) input.push({ type: "message", role: "assistant", content: [{ type: "input_text", text }] });
      continue;
    }
    const text = textOf(msg.content);
    if (!text) continue;
    input.push({
      type: "message",
      role: role === "system" || role === "developer" ? "developer" : role,
      content: [{ type: "input_text", text }]
    });
  }

  if (Array.isArray(request.tools) && request.tools.length) {
    out.tools = request.tools
      .filter((t: any) => t?.type === "function" && t.function)
      .map((t: any) => ({
        type: "function",
        name: String(t.function.name),
        description: t.function.description ?? undefined,
        parameters: t.function.parameters ?? { type: "object", properties: {} }
      }));
  }

  const tc = request.tool_choice;
  if (typeof tc === "string") out.tool_choice = tc;
  else if (tc && typeof tc === "object" && tc.function?.name) out.tool_choice = { type: "function", name: String(tc.function.name) };

  const maxOut = request.max_completion_tokens ?? request.max_tokens;
  if (typeof maxOut === "number" && maxOut > 0) out.max_output_tokens = maxOut;
  if (typeof request.temperature === "number") out.temperature = request.temperature;
  if (typeof request.top_p === "number") out.top_p = request.top_p;

  const effort = request.reasoning_effort;
  if (typeof effort === "string" && effort && effort !== "none") out.reasoning = { effort };

  if (out.stream) out.stream_options = { reasoning_summary_delivery: "sequential_cutoff" };

  /* 客户端不带缓存键时派生一个确定性的，保住跨请求的 prompt cache 命中 */
  const seed = opts.cacheKeySeed ?? JSON.stringify({ model: out.model, effort, tools: out.tools?.map((t: any) => t.name) });
  out.prompt_cache_key = "cgw_" + deriveHex(seed, 24);
  return out;
}
