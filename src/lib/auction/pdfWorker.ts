import { parentPort } from "node:worker_threads";
import { extractPdfInline } from "./pdfText";

parentPort?.on("message", async (body: Uint8Array) => {
  const text = await extractPdfInline(Buffer.from(body));
  parentPort?.postMessage(text);
});
