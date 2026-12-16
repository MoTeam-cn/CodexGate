import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockOptions {
  /** 让 /responses 谎报另一个模型（模拟掺水） */
  downgradeTo?: string;
  /** /models 返回的清单 */
  models?: any[];
  /** 强制某个状态码（测试冷却/封印） */
  failStatus?: number;
  /** 强制失败时用的响应体（默认是 usage_limit_reached；测 401 / token_expired 时传这个） */
  failBody?: any;
  /** /responses 发完第一个事件后既不结束也不关连接（模拟上游 keep-alive 挂住，测聚合读取超时） */
  stallResponses?: boolean;
  /** 模拟 GitHub Releases API：ok=有 v9.9.9 / missing=404 / limit=403 */
  github?: "ok" | "missing" | "limit";
  /**
   * 模拟"多字节 UTF-8 被 TCP 分片切开"：输出中文 + emoji，并按 7 字节一段慢慢发。
   * 用来回归「流式响应乱码」——每个 chunk 各自 toString("utf8") 会产出 U+FFFD。
   */
  utf8Split?: boolean;
}

export function startMock(options: MockOptions = {}): Promise<{ url: string; close: () => Promise<void>; hits: any[] }> {
  const hits: any[] = [];
  const models = options.models ?? [
    {
      slug: "gpt-5.1-codex", display_name: "GPT-5.1 Codex", description: null,
      supported_reasoning_levels: [{ effort: "medium", description: "default" }],
      shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 1,
      support_verbosity: true, context_window: 272000, max_context_window: 272000,
      auto_compact_token_limit: 244800, effective_context_window_percent: 95,
      service_tiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
      default_service_tier: null, additional_speed_tiers: ["fast"],
      truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
      input_modalities: ["text", "image"]
    },
    {
      slug: "gpt-image-1", display_name: "GPT Image 1", description: null,
      supported_reasoning_levels: [], shell_type: "shell_command", visibility: "list",
      supported_in_api: true, priority: 2, support_verbosity: false, context_window: 0,
      max_context_window: 0, auto_compact_token_limit: 0, effective_context_window_percent: 95,
      truncation_policy: { mode: "tokens", limit: 1000 }, experimental_supported_tools: [],
      input_modalities: ["text"]
    }
  ];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://localhost");
      hits.push({ method: req.method, path: url.pathname, headers: req.headers, body: raw.slice(0, 2000) });

      if (options.failStatus && url.pathname.endsWith("/responses")) {
        res.writeHead(options.failStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(options.failBody ?? { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "usage limit reached", plan_type: "plus", resets_at: Math.floor(Date.now() / 1000) + 3600, limit_window_minutes: 300 } }));
        return;
      }

      if (url.pathname.endsWith("/responses") && /Calculate and respond with ONLY the number/.test(raw)) {
        let probeBody: any = {};
        try { probeBody = JSON.parse(raw); } catch { /* ignore */ }
        /* 上游真实行为：非流式直接 400 */
        if (probeBody.stream !== true) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "Stream must be set to true" }));
          return;
        }
        /* 取最后一道题（前面是示例题），用 matchAll 避免贪婪匹配啃掉首位数字 */
        const all = [...raw.matchAll(/(\d+)\s*([+-])\s*(\d+)\s*=\s*\?/g)];
        const mth = all[all.length - 1];
        const ans = mth ? (mth[2] === "+" ? Number(mth[1]) + Number(mth[3]) : Number(mth[1]) - Number(mth[3])) : 0;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: " + JSON.stringify({ type: "response.output_text.delta", delta: String(ans) }) + "\n\n");
        res.write("data: " + JSON.stringify({
          type: "response.completed",
          response: { model: probeBody.model, usage: { input_tokens: 24, output_tokens: 1 }, output: [] }
        }) + "\n\n");
        res.end();
        return;
      }

      /* 假装是 GitHub API：更新检查会打 /repos/{repo}/releases/latest 与 /tags */
      if (url.pathname.includes("/repos/")) {
        if (options.github === "missing") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Not Found" }));
          return;
        }
        if (options.github === "limit") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "API rate limit exceeded" }));
          return;
        }
        if (url.pathname.endsWith("/releases/latest")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            tag_name: "v9.9.9", name: "v9.9.9",
            html_url: "https://github.com/mock/repo/releases/tag/v9.9.9",
            published_at: "2026-11-30T00:00:00Z",
            body: "mock release notes"
          }));
          return;
        }
        if (url.pathname.endsWith("/tags")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify([{ name: "v8.8.8" }]));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      if (url.pathname.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json", etag: "\"mock-etag\"" });
        res.end(JSON.stringify({ models }));
        return;
      }

      if (url.pathname.endsWith("/wham/usage") || url.pathname.endsWith("/api/codex/usage")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: Math.floor(Date.now() / 1000) + 3600 },
            secondary_window: { used_percent: 84, limit_window_seconds: 604800, reset_in_seconds: 0, reset_at: Math.floor(Date.now() / 1000) + 86400 }
          },
          credits: { has_credits: true, unlimited: false, balance: "12.5" }
        }));
        return;
      }

      if (url.pathname.endsWith("/images/generations") || url.pathname.endsWith("/images/edits")) {
        let imgBody: any = {};
        try { imgBody = JSON.parse(raw); } catch { /* ignore */ }
        /* 只认 gpt-image-1：其它模型回 model_not_found，用来验证自检的"模型不支持"分支 */
        if (String(imgBody.model ?? "") !== "gpt-image-1") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "model_not_found", message: "The model '" + String(imgBody.model) + "' does not exist" } }));
          return;
        }
        /* 1x1 PNG（完整 68 字节，自检按魔数嗅探格式） */
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        res.writeHead(200, { "content-type": "application/json", "x-codex-imagegen-request-id": "imggen_mock_1" });
        res.end(JSON.stringify({
          created: Math.floor(Date.now() / 1000),
          data: [{ b64_json: png, generation_id: "gen_mock" }],
          size: "1024x1024", quality: "low"
        }));
        return;
      }

      if (url.pathname.endsWith("/responses")) {
        let body: any = {};
        try { body = JSON.parse(raw); } catch { /* ignore */ }
        if (options.stallResponses) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write("event: response.created\ndata: " + JSON.stringify({ type: "response.created", response: { id: "resp_stall", model: String(body.model ?? "gpt-5.1-codex") } }) + "\n\n");
          /* 故意不 end：连接一直挂着，只有网关的空闲超时能救 */
          return;
        }
        const servedModel = options.downgradeTo ?? String(body.model ?? "gpt-5.1-codex");
        /* 真上游行为：非流式一律 400；外加拒绝 sampling 参数，用来验证网关会剥掉它们 */
        if (body.stream !== true) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "Stream must be set to true" }));
          return;
        }
        for (const bad of ["temperature", "top_p"]) {
          if (bad in body) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ detail: "Unsupported parameter: " + bad }));
            return;
          }
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "x-codex-window-id": "w1",
          "x-codex-turn-state": "ts_mock_1",
          "x-codex-primary-used-percent": "43",
          "x-codex-primary-window-minutes": "300",
          "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3600)
        });
        const part1 = options.utf8Split ? "中文流式测试，" : "hello ";
        const part2 = options.utf8Split ? "乱码不该出现😀" : "world";
        const fullText = part1 + part2;
        const frames = [
          { type: "response.created", response: { id: "resp_mock_1", model: servedModel } },
          { type: "response.output_item.added", item: { type: "message", role: "assistant" } },
          { type: "response.output_text.delta", delta: part1 },
          { type: "response.output_text.delta", delta: part2 },
          {
            type: "response.completed",
            response: {
              id: "resp_mock_1",
              object: "response",
              created_at: Math.floor(Date.now() / 1000),
              model: servedModel,
              status: "completed",
              output: [
                {
                  type: "message", role: "assistant",
                  content: [{ type: "output_text", text: fullText, annotations: [] }]
                }
              ],
              usage: {
                input_tokens: 100, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
                output_tokens: 12, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 112
              }
            }
          }
        ];
        const payload = Buffer.from(frames.map((f) => "event: " + f.type + "\ndata: " + JSON.stringify(f) + "\n\n").join(""), "utf8");
        if (options.utf8Split) {
          /* 7 字节一段：必然把 3 字节的中文和 4 字节的 emoji 切在块边界上 */
          let at = 0;
          const pump = () => {
            if (at >= payload.length) { res.end(); return; }
            res.write(payload.subarray(at, at + 7));
            at += 7;
            setTimeout(pump, 1);
          };
          pump();
          return;
        }
        res.write(payload);
        res.end();
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found " + url.pathname } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: "http://127.0.0.1:" + port,
        hits,
        close: () => new Promise<void>((r) => {
          /* 挂住的连接也必须能收掉，否则测试进程会等 keep-alive 超时 */
          try { (server as any).closeAllConnections?.(); } catch { /* ignore */ }
          server.close(() => r());
        })
      });
    });
  });
}
