/**
 * Natural US English speech for the signed-in Stayblz assistant.
 * Gemini TTS is the primary natural-speech path when GEMINI_API_KEY is set.
 * OpenAI TTS is next. xAI TTS is used only when those miss and an xAI key is
 * configured. The whole request is bounded to about 8s and returns null so the
 * route can answer 503 speech_unavailable instead of hanging until a client or
 * proxy abort.
 */

import { noteStayblzAiProvider, outcomeFromHttp } from "./stayblzAiProviderStatus";

export const SPEECH_TEXT_MAX = 1500;
/** Whole POST /speech budget. The live UI aborts around 12.5s, so this stays under that. */
export const SPEECH_REQUEST_TIMEOUT_MS = 8_000;
const SPEECH_TIMEOUT_MS = SPEECH_REQUEST_TIMEOUT_MS;
const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts";
const GEMINI_TTS_FALLBACK_MODELS = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"];
const DEFAULT_GEMINI_TTS_VOICE = "Aoede";
const OPENAI_SPEECH_URL = "https://api.openai.com/v1/audio/speech";
const XAI_SPEECH_URL = "https://api.x.ai/v1/tts";

export type AssistantSpeechAudio = {
  bytes: Buffer;
  contentType: "audio/wav" | "audio/mpeg";
};

function envValue(name: string) {
  const value = (process.env[name] ?? "").trim();
  return value || null;
}

export function speechRequestTimeoutMs() {
  const raw = Number((process.env.SPEECH_REQUEST_TIMEOUT_MS ?? "").trim());
  if (Number.isFinite(raw) && raw >= 50 && raw <= 20_000) return Math.floor(raw);
  return SPEECH_REQUEST_TIMEOUT_MS;
}

function remainingMs(deadline: number) {
  return Math.max(0, deadline - Date.now());
}

function callTimeoutMs(deadline: number) {
  return Math.max(1, Math.min(SPEECH_TIMEOUT_MS, remainingMs(deadline)));
}

export function speechUnavailableBody() {
  return {
    error: "Stayblz AI is temporarily unavailable, so this reply couldn't be read aloud. You can still read the text on screen.",
    code: "speech_unavailable",
  };
}

export function stripSpeechMarkdown(value: string) {
  return String(value ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-+*]\s+/gm, "")
    .replace(/[*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function wrapPcm16MonoWav(pcm: Buffer, sampleRate = 24_000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function isWav(bytes: Buffer) {
  return bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE";
}

function isMpeg(bytes: Buffer) {
  if (bytes.length < 3) return false;
  if (bytes.toString("ascii", 0, 3) === "ID3") return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

function pcmRateFromMime(mime: string) {
  const match = mime.match(/rate\s*=\s*(\d+)/i);
  const rate = match ? Number(match[1]) : 24_000;
  return Number.isFinite(rate) && rate >= 8_000 && rate <= 48_000 ? rate : 24_000;
}

function looksLikePcm(mime: string) {
  return /audio\/l16/i.test(mime) || /codec\s*=\s*pcm/i.test(mime) || /audio\/pcm/i.test(mime);
}

function decodeGeminiAudio(data: string) {
  const cleaned = data.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  try {
    return Buffer.from(cleaned, "base64");
  } catch {
    return null;
  }
}

function audioFromGeminiPart(mime: string, data: string): AssistantSpeechAudio | null {
  const bytes = decodeGeminiAudio(data);
  if (!bytes) return null;
  if (!bytes.length) return null;
  if (isWav(bytes) || /audio\/wav/i.test(mime)) return { bytes, contentType: "audio/wav" };
  if (isMpeg(bytes) || /audio\/mpeg|audio\/mp3/i.test(mime)) return { bytes, contentType: "audio/mpeg" };
  if (looksLikePcm(mime) || !mime) {
    return { bytes: wrapPcm16MonoWav(bytes, pcmRateFromMime(mime)), contentType: "audio/wav" };
  }
  return { bytes: wrapPcm16MonoWav(bytes, pcmRateFromMime(mime)), contentType: "audio/wav" };
}

async function readJson(response: Response) {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function geminiSpeechOnce(text: string, key: string, model: string, voice: string, timeoutMs: number): Promise<{ audio: AssistantSpeechAudio | null; status: number | null; timeout: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key,
        "User-Agent": "StayblzAssistantSpeech/1.0",
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `Speak in a warm, natural US English female voice:\n${text}` }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
        },
      }),
    });
    if (!response.ok) {
      const errBody = await readJson(response);
      const providerError = errBody?.error && typeof errBody.error === "object" ? (errBody.error as Record<string, unknown>) : null;
      const message = typeof providerError?.message === "string" ? providerError.message.replace(/\s+/g, " ").slice(0, 180) : "";
      console.warn(`[assistant-speech] gemini tts failed model=${model} status=${response.status}${message ? ` message=${message}` : ""}`);
      return { audio: null, status: response.status, timeout: false };
    }
    const body = await readJson(response);
    const candidates = Array.isArray(body?.candidates) ? body.candidates : [];
    const first = candidates[0] && typeof candidates[0] === "object" ? (candidates[0] as Record<string, unknown>) : null;
    const content = first?.content && typeof first.content === "object" ? (first.content as Record<string, unknown>) : null;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const inline = (part as Record<string, unknown>).inlineData ?? (part as Record<string, unknown>).inline_data;
      if (!inline || typeof inline !== "object") continue;
      const row = inline as Record<string, unknown>;
      const data = typeof row.data === "string" ? row.data : "";
      const mime = typeof row.mimeType === "string" ? row.mimeType : typeof row.mime_type === "string" ? row.mime_type : "";
      const audio = data ? audioFromGeminiPart(mime, data) : null;
      if (audio) return { audio, status: response.status, timeout: false };
    }
    const top = typeof body?.audio === "string" ? body.audio : "";
    const topAudio = top ? audioFromGeminiPart("", top) : null;
    if (topAudio) return { audio: topAudio, status: response.status, timeout: false };
    console.warn(`[assistant-speech] gemini tts returned no audio model=${model} status=${response.status}`);
    return { audio: null, status: response.status, timeout: false };
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String((error as { name?: string }).name ?? "") : "";
    if (name === "AbortError") console.warn(`[assistant-speech] gemini tts timeout model=${model}`);
    return { audio: null, status: null, timeout: name === "AbortError" };
  } finally {
    clearTimeout(timer);
  }
}

async function geminiSpeech(text: string, key: string, deadline: number): Promise<AssistantSpeechAudio | null> {
  const preferred = envValue("GEMINI_TTS_MODEL") ?? DEFAULT_GEMINI_TTS_MODEL;
  const models = [preferred, ...GEMINI_TTS_FALLBACK_MODELS].filter((model, index, list) => list.indexOf(model) === index);
  const voice = envValue("GEMINI_TTS_VOICE") ?? DEFAULT_GEMINI_TTS_VOICE;
  let lastStatus: number | null = null;
  let timedOut = false;
  for (const model of models) {
    if (remainingMs(deadline) < 50) {
      timedOut = true;
      break;
    }
    const attempt = await geminiSpeechOnce(text, key, model, voice, Math.min(4_000, callTimeoutMs(deadline)));
    lastStatus = attempt.status;
    timedOut = attempt.timeout;
    if (attempt.audio) {
      noteStayblzAiProvider("gemini", "ok", attempt.status);
      return attempt.audio;
    }
    if (attempt.timeout) break;
  }
  noteStayblzAiProvider("gemini", timedOut ? "timeout" : lastStatus == null ? "error" : outcomeFromHttp(lastStatus), lastStatus);
  return null;
}

async function openaiSpeech(text: string, key: string, deadline: number): Promise<AssistantSpeechAudio | null> {
  const models = [envValue("OPENAI_TTS_MODEL"), "gpt-4o-mini-tts", "tts-1"].filter((value, index, all): value is string => !!value && all.indexOf(value) === index);
  const voice = envValue("OPENAI_TTS_VOICE") ?? "nova";
  for (const model of models) {
    if (remainingMs(deadline) < 50) {
      noteStayblzAiProvider("openai", "timeout", null);
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), callTimeoutMs(deadline));
    try {
      const response = await fetch(OPENAI_SPEECH_URL, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "User-Agent": "StayblzAssistantSpeech/1.0",
        },
        body: JSON.stringify({
          model,
          voice,
          input: text,
          response_format: "wav",
        }),
      });
      if (!response.ok) {
        noteStayblzAiProvider("openai", outcomeFromHttp(response.status), response.status);
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length) continue;
      noteStayblzAiProvider("openai", "ok", response.status);
      if (isWav(bytes)) return { bytes, contentType: "audio/wav" };
      if (isMpeg(bytes)) return { bytes, contentType: "audio/mpeg" };
      return { bytes: wrapPcm16MonoWav(bytes), contentType: "audio/wav" };
    } catch (error) {
      const name = error && typeof error === "object" && "name" in error ? String((error as { name?: string }).name ?? "") : "";
      noteStayblzAiProvider("openai", name === "AbortError" ? "timeout" : "error", null);
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function looksLikeGoogleApiKey(value: string) {
  return /^AIza[0-9A-Za-z_-]{20,}$/.test(value);
}

function xaiSpeechKey() {
  const xai = envValue("XAI_API_KEY");
  if (xai) return xai;
  const stayblz = envValue("STAYBLZ_AI_API_KEY");
  if (!stayblz || looksLikeGoogleApiKey(stayblz)) return null;
  const base = envValue("STAYBLZ_AI_BASE_URL");
  if (!base) return stayblz;
  try {
    const host = new URL(base).hostname.toLowerCase();
    if (host === "api.x.ai" || host === "api.grok.com") return stayblz;
    // Chat may have moved to Gemini while the older Stayblz AI key is still xAI.
    if (host === "generativelanguage.googleapis.com") return stayblz;
  } catch {
    return stayblz;
  }
  return stayblz;
}

async function xaiSpeech(text: string, key: string, deadline: number): Promise<AssistantSpeechAudio | null> {
  if (remainingMs(deadline) < 50) {
    noteStayblzAiProvider("xai", "timeout", null);
    return null;
  }
  const voice = envValue("XAI_TTS_VOICE") ?? "eve";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), callTimeoutMs(deadline));
  try {
    const response = await fetch(XAI_SPEECH_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzAssistantSpeech/1.0",
      },
      body: JSON.stringify({
        text,
        voice_id: voice,
        language: "en",
        output_format: { codec: "mp3", sample_rate: 24000 },
      }),
    });
    if (!response.ok) {
      noteStayblzAiProvider("xai", outcomeFromHttp(response.status), response.status);
      return null;
    }
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("application/json")) {
      const body = await readJson(response);
      const data = typeof body?.audio === "string" ? body.audio : "";
      if (!data) {
        noteStayblzAiProvider("xai", "error", response.status);
        return null;
      }
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length) {
        noteStayblzAiProvider("xai", "error", response.status);
        return null;
      }
      noteStayblzAiProvider("xai", "ok", response.status);
      if (isWav(bytes)) return { bytes, contentType: "audio/wav" };
      return { bytes, contentType: "audio/mpeg" };
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) {
      noteStayblzAiProvider("xai", "error", response.status);
      return null;
    }
    noteStayblzAiProvider("xai", "ok", response.status);
    if (isWav(bytes)) return { bytes, contentType: "audio/wav" };
    if (isMpeg(bytes)) return { bytes, contentType: "audio/mpeg" };
    return { bytes, contentType: "audio/mpeg" };
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String((error as { name?: string }).name ?? "") : "";
    noteStayblzAiProvider("xai", name === "AbortError" ? "timeout" : "error", null);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function assistantSpeechConfigured() {
  return !!(envValue("GEMINI_API_KEY") || envValue("OPENAI_API_KEY") || xaiSpeechKey());
}

async function synthesizeAssistantSpeechWithin(text: string, deadline: number): Promise<AssistantSpeechAudio | null> {
  const spoken = stripSpeechMarkdown(text).slice(0, SPEECH_TEXT_MAX);
  if (!spoken) return null;
  const geminiKey = envValue("GEMINI_API_KEY");
  if (geminiKey) {
    const gemini = await geminiSpeech(spoken, geminiKey, deadline);
    if (gemini) return gemini;
  }
  if (remainingMs(deadline) < 50) return null;
  const openaiKey = envValue("OPENAI_API_KEY");
  if (openaiKey) {
    const openai = await openaiSpeech(spoken, openaiKey, deadline);
    if (openai) return openai;
  }
  if (remainingMs(deadline) < 50) return null;
  const xaiKey = xaiSpeechKey();
  if (xaiKey) return xaiSpeech(spoken, xaiKey, deadline);
  return null;
}

export async function synthesizeAssistantSpeech(text: string, timeoutMs = speechRequestTimeoutMs()): Promise<AssistantSpeechAudio | null> {
  const budget = Math.max(1, timeoutMs);
  const deadline = Date.now() + budget;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      synthesizeAssistantSpeechWithin(text, deadline),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budget);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
