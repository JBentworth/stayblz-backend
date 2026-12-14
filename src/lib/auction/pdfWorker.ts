import { parentPort } from "node:worker_threads";
import { extractPdfInline } from "./pdfText";

parentPort?.on("message", async (message: Uint8Array | { body: Uint8Array; maxChars?: number }) => {
  const body = message instanceof Uint8Array ? message : message.body;
  const maxChars = message instanceof Uint8Array ? 8_000_000 : message.maxChars ?? 8_000_000;
  const text = await extractPdfInline(Buffer.from(body), maxChars);
  parentPort?.postMessage(text);
});
