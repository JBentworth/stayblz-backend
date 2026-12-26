/**
 * Server-sent events for Stayblz AI chat. JSON POST /chat stays the fallback.
 * nginx must not buffer this stream: X-Accel-Buffering is set on the route.
 */
import type { Request, Response } from "express";

export const ASSISTANT_SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
  "Content-Encoding": "identity",
} as const;

export type AssistantStreamPhase = "thinking" | "searching";

export type AssistantStreamStatus = {
  phase: AssistantStreamPhase;
  kind?: "race" | "account" | "knowledge" | "billing";
};

export type AssistantChatStream = {
  signal?: AbortSignal;
  onStatus?: (status: AssistantStreamStatus) => void;
  onDelta?: (text: string) => void;
};

export class AssistantStreamAborted extends Error {
  readonly code = "aborted";
  constructor() {
    super("The assistant stream was closed.");
    this.name = "AssistantStreamAborted";
  }
}

export function isAssistantStreamAborted(error: unknown) {
  return error instanceof AssistantStreamAborted;
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new AssistantStreamAborted();
}

export function applyAssistantSseHeaders(res: Response) {
  for (const [name, value] of Object.entries(ASSISTANT_SSE_HEADERS)) {
    res.setHeader(name, value);
  }
  res.status(200);
  if (typeof res.flushHeaders === "function") res.flushHeaders();
}

/** Keep the SSE socket open, skip Nagle delays, and flush the first comment immediately. */
export function prepareAssistantSse(req: Request, res: Response) {
  req.socket?.setTimeout?.(0);
  req.socket?.setNoDelay?.(true);
  res.socket?.setTimeout?.(0);
  res.socket?.setNoDelay?.(true);
  applyAssistantSseHeaders(res);
  writeAssistantSseConnected(res);
}

function flushAssistantSse(res: Response) {
  const flush = (res as Response & { flush?: () => void }).flush;
  if (typeof flush === "function") flush();
}

export function writeAssistantSse(res: Response, event: string, data: unknown) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
  flushAssistantSse(res);
  return true;
}

/** First SSE comment so the client and proxies see an open stream before model work. */
export function writeAssistantSseConnected(res: Response) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(": connected\n\n");
  flushAssistantSse(res);
  return true;
}

/** SSE comment so proxies and ALBs do not drop an idle assistant stream. */
export function writeAssistantSseKeepalive(res: Response) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(": keep-alive\n\n");
  flushAssistantSse(res);
  return true;
}

export function startAssistantSseKeepalive(res: Response, intervalMs: number) {
  const timer = setInterval(() => {
    writeAssistantSseKeepalive(res);
  }, Math.max(50, intervalMs));
  timer.unref?.();
  return () => {
    clearInterval(timer);
  };
}

export function endAssistantSse(res: Response) {
  if (!res.writableEnded && !res.destroyed) res.end();
}

/** Abort when the browser leaves mid-stream. Ignore the close that follows a finished response. */
export function watchAssistantClientClose(res: Response, abort: () => void) {
  const onClose = () => {
    if (!res.writableFinished) abort();
  };
  res.on("close", onClose);
  return () => {
    res.off("close", onClose);
  };
}

/**
 * Read the JSON `reply` string as the model streams it, including incomplete
 * trailing escapes. The finished `done.reply` stays authoritative after cleanup.
 */
export function replyPrefixFromModelJson(raw: string) {
  const key = /"reply"\s*:\s*"/;
  const match = key.exec(raw);
  if (!match) return "";
  let i = match.index + match[0].length;
  let out = "";
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      if (i + 1 >= raw.length) break;
      const next = raw[i + 1];
      if (next === "u") {
        if (i + 5 >= raw.length) break;
        const hex = raw.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += next;
          i += 2;
          continue;
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      const escaped: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f" };
      out += escaped[next] ?? next;
      i += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    i += 1;
  }
  return out;
}

/** Drop stray leading/trailing markdown fences so ```json never flashes in a stream. */
export function stripAssistantMarkdownFences(value: string) {
  let text = String(value ?? "").replace(/^\uFEFF/, "");
  text = text.replace(/^\s*```(?:json|markdown|md|txt)?\s*/i, "");
  text = text.replace(/\s*```\s*$/i, "");
  text = text.replace(/^\s*```(?:json|markdown|md|txt)?\s*$/gim, "");
  return text;
}

export function nextReplyDelta(raw: string, alreadyEmitted: string) {
  const jsonPrefix = replyPrefixFromModelJson(raw);
  const extracted = jsonPrefix || (!/"reply"\s*:/.test(raw) && !raw.trim().startsWith("{") ? raw : jsonPrefix);
  const prefix = stripAssistantMarkdownFences(extracted);
  if (!prefix.startsWith(alreadyEmitted)) return { delta: prefix, emitted: prefix };
  return { delta: prefix.slice(alreadyEmitted.length), emitted: prefix };
}

type ModelStreamChoice = {
  delta?: { content?: string };
  message?: { content?: string };
};

function contentFromSseData(data: string) {
  if (!data || data === "[DONE]") return "";
  try {
    const parsed = JSON.parse(data) as { choices?: ModelStreamChoice[] };
    const choice = parsed.choices?.[0];
    return String(choice?.delta?.content ?? choice?.message?.content ?? "");
  } catch {
    return "";
  }
}

export async function readChatCompletionStream(
  response: { body?: ReadableStream<Uint8Array> | null; json?: () => Promise<unknown> },
  onContent: (full: string) => void,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const reader = response.body?.getReader?.();
  if (!reader) {
    const body = (await response.json?.()) as { choices?: { message?: { content?: string } }[] } | undefined;
    const raw = body?.choices?.[0]?.message?.content ?? "";
    if (raw) onContent(raw);
    return raw;
  }
  const decoder = new TextDecoder();
  let pending = "";
  let content = "";
  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const piece = contentFromSseData(trimmed.slice(5).trim());
        if (!piece) continue;
        content += piece;
        onContent(content);
      }
    }
    const tail = pending.trim();
    if (tail.startsWith("data:")) {
      const piece = contentFromSseData(tail.slice(5).trim());
      if (piece) {
        content += piece;
        onContent(content);
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (signal?.aborted) throw new AssistantStreamAborted();
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader is already released after cancel.
    }
  }
  return content;
}
