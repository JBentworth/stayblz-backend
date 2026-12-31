/**
 * Read a whiteboard horse list or a vet, farrier, or shipping bill from a photo.
 * The image stays in the request. Tests never call a model.
 */
import { aiConnection, geminiFlashConnection, visionModelFor } from "./stayblzAiEngine";
import type { AssistantImageAttachment } from "./globalAssistantVision";

const PROMPT =
  "Read this barn photo. If it is a whiteboard or paper horse list, return each horse name on its own line and nothing else. If it is a vet, farrier, or shipping bill, return one line per charge as: horse name, description, $amount. Do not invent a horse, a service, or an amount that is not visible. If the photo cannot be read, return an empty string.";

function dataUrlParts(dataUrl: string) {
  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!match) return null;
  return { mime: match[1]!.toLowerCase().replace("image/jpg", "image/jpeg"), data: match[2]!.replace(/\s+/g, "") };
}

async function readWithGemini(attachment: AssistantImageAttachment) {
  const connection = geminiFlashConnection();
  const parts = dataUrlParts(attachment.dataUrl);
  if (!connection || !parts) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`https://${connection.host}/v1beta/models/${encodeURIComponent(connection.model)}:generateContent`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": connection.apiKey, "User-Agent": "StayblzBarnAssistant/1.0" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: PROMPT }, { inlineData: { mimeType: parts.mime, data: parts.data } }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 700 },
      }),
    });
    if (!response.ok) return "";
    const body = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return body.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("").trim() ?? "";
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function readWithChatModel(attachment: AssistantImageAttachment) {
  const connection = aiConnection();
  if (!connection) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { Authorization: `Bearer ${connection.apiKey}`, "Content-Type": "application/json", "User-Agent": "StayblzBarnAssistant/1.0" },
      body: JSON.stringify({
        model: visionModelFor(connection),
        temperature: 0,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            { type: "image_url", image_url: { url: attachment.dataUrl } },
          ],
        }],
      }),
    });
    if (!response.ok) return "";
    const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    return String(body.choices?.[0]?.message?.content ?? "").trim();
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

/** Extract visible barn text from attached photos. Empty when the photo cannot be read. */
export async function readBarnPhotoText(attachments: AssistantImageAttachment[]) {
  if (!attachments.length) return "";
  if (process.env.NODE_ENV === "test") return (process.env.BARN_PHOTO_TEXT ?? "").trim();
  const chunks: string[] = [];
  for (const attachment of attachments.slice(0, 3)) {
    const text = (await readWithGemini(attachment)) || (await readWithChatModel(attachment));
    if (text) chunks.push(text);
  }
  return chunks.join("\n").trim();
}

export function photoLooksLikeBill(text: string) {
  return /\$\s*\d/.test(text);
}
