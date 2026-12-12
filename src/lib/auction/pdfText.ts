import pdfParse from "pdf-parse";

/** The words on the page. A file that is not a PDF, or a PDF with no text layer, comes back empty. */
export async function extractPdfText(body: Buffer): Promise<string> {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  try {
    const parsed = await pdfParse(body);
    return (parsed.text ?? "").replace(/\u0000/g, "").slice(0, 200_000);
  } catch {
    return "";
  }
}
