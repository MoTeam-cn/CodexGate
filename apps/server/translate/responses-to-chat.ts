import { usageFromResponseBody } from "#server/audit/model-audit.ts";

export interface ChatChunkState {
  id: string;
  created: number;
  model: string;
  toolIndex: number;
  currentToolId: string;
  sawText: boolean;
}

export function newState(id: string, model: string): ChatChunkState {
  return { id, created: Math.floor(Date.now() / 1000), model, toolIndex: -1, currentToolId: "", sawText: false };
}

function chunk(state: ChatChunkState, delta: any, finish: string | null, usage?: any): string {
  const payload: any = {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }]
  };
  if (usage) payload.usage = usage;
  return "data: " + JSON.stringify(payload) + "\n\n";
}

/** Responses 事件 → chat.completion.chunk 文本序列（只做文本、工具调用与用量） */
export function translateFrame(state: ChatChunkState, event: string, data: any): string {
  const type = String(event || data?.type || "");
  if (type === "response.output_text.delta") {
    const text = String(data?.delta ?? "");
    if (!text) return "";
    state.sawText = true;
    return chunk(state, { content: text }, null);
  }
  if (type === "response.output_item.added" && data?.item?.type === "function_call") {
    state.toolIndex++;
    state.currentToolId = String(data.item.call_id ?? data.item.id ?? "");
    return chunk(state, {
      tool_calls: [{
        index: state.toolIndex,
        id: state.currentToolId,
        type: "function",
        function: { name: String(data.item.name ?? ""), arguments: "" }
      }]
    }, null);
  }
  if (type === "response.function_call_arguments.delta") {
    const delta = String(data?.delta ?? "");
    if (!delta) return "";
    return chunk(state, {
      tool_calls: [{ index: state.toolIndex < 0 ? 0 : state.toolIndex, function: { arguments: delta } }]
    }, null);
  }
  if (type === "response.completed" || type === "response.incomplete") {
    const u = usageFromResponseBody(data);
    const finish = state.toolIndex >= 0 ? "tool_calls" : "stop";
    return chunk(state, {}, finish, {
      prompt_tokens: u.inputTokens,
      completion_tokens: u.outputTokens,
      total_tokens: u.totalTokens,
      prompt_tokens_details: { cached_tokens: u.cachedInputTokens },
      completion_tokens_details: { reasoning_tokens: u.reasoningTokens }
    });
  }
  return "";
}

/** 非流式：Responses 响应体 → chat.completion */
export function responseToChat(body: any, model: string, reqId: string): any {
  const out = body?.output ?? [];
  const texts: string[] = [];
  const toolCalls: any[] = [];
  for (const item of out) {
    if (item?.type === "function_call") {
      toolCalls.push({
        id: String(item.call_id ?? item.id ?? ""),
        type: "function",
        function: { name: String(item.name ?? ""), arguments: String(item.arguments ?? "{}") }
      });
      continue;
    }
    for (const c of item?.content ?? []) {
      if (typeof c?.text === "string") texts.push(c.text);
    }
  }
  if (!texts.length && typeof body?.output_text === "string") texts.push(body.output_text);
  const u = usageFromResponseBody(body);
  return {
    id: reqId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: texts.join("\n") || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {})
      },
      finish_reason: toolCalls.length ? "tool_calls" : "stop",
      logprobs: null
    }],
    usage: {
      prompt_tokens: u.inputTokens,
      completion_tokens: u.outputTokens,
      total_tokens: u.totalTokens,
      prompt_tokens_details: { cached_tokens: u.cachedInputTokens },
      completion_tokens_details: { reasoning_tokens: u.reasoningTokens }
    }
  };
}
