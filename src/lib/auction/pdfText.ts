import pdfParse from "pdf-parse";

/**
 * The words on the page. A file that is not a PDF, or a PDF with no text layer, comes back empty.
 * pdf-parse 1.1 reads the underlying ArrayBuffer and ignores a Node Buffer's place in the pool,
 * so a small catalog file is parsed from the wrong bytes. Hand it a copy that starts at byte 0.
 */
export async function extractPdfText(body: Buffer): Promise<string> {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  try {
    const bytes = new Uint8Array(body.byteLength);
    bytes.set(body);
    const parsed = await pdfParse(bytes);
    return (parsed.text ?? "").replace(/\u0000/g, "").slice(0, 200_000);
  } catch {
    return "";
  }
}
