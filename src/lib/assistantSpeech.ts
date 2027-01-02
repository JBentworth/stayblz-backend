/**
 * Natural US English speech for the signed-in Stayblz assistant.
 * Gemini TTS is preferred when GEMINI_API_KEY is set. OpenAI TTS is next.
 * xAI TTS is used when those miss and an xAI key is configured. A missing key
 * or a failed upstream call returns null so the route can answer 503 and the
 * website can fall back to a browser voice.
 */

export const SPEECH_TEXT_MAX = 1500;
const SPEECH_TIMEOUT_MS = 20_000;
const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts";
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

function audioFromGeminiPart(mime: string, data: string): AssistantSpeechAudio | null {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(data, "base64");
  } catch {
    return null;
  }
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

async function geminiSpeech(text: string, key: string): Promise<AssistantSpeechAudio | null> {
  const model = envValue("GEMINI_TTS_MODEL") ?? DEFAULT_GEMINI_TTS_MODEL;
  const voice = envValue("GEMINI_TTS_VOICE") ?? DEFAULT_GEMINI_TTS_VOICE;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEECH_TIMEOUT_MS);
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
    if (!response.ok) return null;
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
      if (audio) return audio;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function openaiSpeech(text: string, key: string): Promise<AssistantSpeechAudio | null> {
  const models = [envValue("OPENAI_TTS_MODEL"), "gpt-4o-mini-tts", "tts-1"].filter((value, index, all): value is string => !!value && all.indexOf(value) === index);
  const voice = envValue("OPENAI_TTS_VOICE") ?? "nova";
  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SPEECH_TIMEOUT_MS);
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
      if (!response.ok) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length) continue;
      if (isWav(bytes)) return { bytes, contentType: "audio/wav" };
      if (isMpeg(bytes)) return { bytes, contentType: "audio/mpeg" };
      return { bytes: wrapPcm16MonoWav(bytes), contentType: "audio/wav" };
    } catch {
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

async function xaiSpeech(text: string, key: string): Promise<AssistantSpeechAudio | null> {
  const voice = envValue("XAI_TTS_VOICE") ?? "eve";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEECH_TIMEOUT_MS);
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
    if (!response.ok) return null;
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("application/json")) {
      const body = await readJson(response);
      const data = typeof body?.audio === "string" ? body.audio : "";
      if (!data) return null;
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length) return null;
      if (isWav(bytes)) return { bytes, contentType: "audio/wav" };
      return { bytes, contentType: "audio/mpeg" };
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) return null;
    if (isWav(bytes)) return { bytes, contentType: "audio/wav" };
    if (isMpeg(bytes)) return { bytes, contentType: "audio/mpeg" };
    return { bytes, contentType: "audio/mpeg" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function assistantSpeechConfigured() {
  return !!(envValue("GEMINI_API_KEY") || envValue("OPENAI_API_KEY") || xaiSpeechKey());
}

export async function synthesizeAssistantSpeech(text: string): Promise<AssistantSpeechAudio | null> {
  const spoken = stripSpeechMarkdown(text).slice(0, SPEECH_TEXT_MAX);
  if (!spoken) return null;
  const geminiKey = envValue("GEMINI_API_KEY");
  if (geminiKey) {
    const gemini = await geminiSpeech(spoken, geminiKey);
    if (gemini) return gemini;
  }
  const openaiKey = envValue("OPENAI_API_KEY");
  if (openaiKey) {
    const openai = await openaiSpeech(spoken, openaiKey);
    if (openai) return openai;
  }
  const xaiKey = xaiSpeechKey();
  if (xaiKey) return xaiSpeech(spoken, xaiKey);
  return null;
}
