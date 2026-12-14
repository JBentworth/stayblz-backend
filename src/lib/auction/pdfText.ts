import path from "node:path";
import { Worker } from "node:worker_threads";
import pdfParse from "pdf-parse";

/**
 * The words on the page. A file that is not a PDF, or a PDF with no text layer, comes back empty.
 * pdf-parse 1.1 reads the underlying ArrayBuffer and ignores a Node Buffer's place in the pool,
 * so a small catalog file is parsed from the wrong bytes. Hand it a copy that starts at byte 0.
 */
export async function extractPdfText(body: Buffer, maxChars = 200_000): Promise<string> {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  // A multi-megabyte book parsed on this thread stalls every other request, including the long polls.
  if (body.length > 400_000 && process.env.NODE_ENV !== "test") {
    const text = await extractPdfOffThread(body, maxChars);
    if (text != null) return text.slice(0, maxChars);
  }
  return extractPdfInline(body, maxChars);
}

/** Used by the worker. A live request should call extractPdfText so a large file leaves the event loop. */
export async function extractPdfInline(body: Buffer, maxChars = 200_000): Promise<string> {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  try {
    const bytes = new Uint8Array(body.byteLength);
    bytes.set(body);
    const parsed = await pdfParse(bytes);
    return (parsed.text ?? "").replace(/\u0000/g, "").slice(0, maxChars);
  } catch {
    return "";
  }
}

let pdfChain: Promise<void> = Promise.resolve();

function extractPdfOffThread(body: Buffer, maxChars: number): Promise<string | null> {
  const run = () => extractPdfOnce(body, maxChars);
  const job = pdfChain.then(run, run);
  pdfChain = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

function extractPdfOnce(body: Buffer, maxChars: number): Promise<string | null> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(path.join(__dirname, "pdfWorker.js"));
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      worker.terminate().catch(() => undefined);
      resolve(null);
    }, 25_000);
    worker.once("message", (text: unknown) => {
      clearTimeout(timer);
      worker.terminate().catch(() => undefined);
      resolve(typeof text === "string" ? text : null);
    });
    worker.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    worker.postMessage({ body, maxChars });
  });
}
