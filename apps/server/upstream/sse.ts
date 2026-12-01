/**
 * SSE 旁路嗅探器：只读不改。
 * 转发路径上的字节必须原样下发 —— 任何"顺手改一下事件"都会让 reasoning 回放失效。
 */
export interface SSETapOptions {
  onFrame(event: string, data: string): void;
  maxBufferBytes?: number;
}

export function createSSETap(opts: SSETapOptions): { push(chunk: Buffer): void; end(): void; bytes(): number } {
  const max = opts.maxBufferBytes ?? 8 * 1024 * 1024;
  let buf = "";
  let total = 0;

  function parseBlock(block: string): void {
    let event = "";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    if (!data || data === "[DONE]") return;
    opts.onFrame(event, data);
  }

  return {
    push(chunk: Buffer) {
      total += chunk.length;
      buf += chunk.toString("utf8");
      if (buf.length > max) buf = buf.slice(-Math.floor(max / 2));
      let idx = buf.indexOf("\n\n");
      while (idx >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (block.trim()) parseBlock(block);
        idx = buf.indexOf("\n\n");
      }
    },
    end() {
      if (buf.trim()) parseBlock(buf);
      buf = "";
    },
    bytes() { return total; }
  };
}

export function parseSSEBuffer(text: string): Array<{ event: string; data: string }> {
  const out: Array<{ event: string; data: string }> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = "";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (dataLines.length) out.push({ event, data: dataLines.join("\n") });
  }
  return out;
}
