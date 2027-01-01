/** Keep a published breeder name. Buyer, consignor, and other sales text stay out. */
const BREEDER_STOP =
  /\s+(?:BUYER\b|CONSIGNOR\b|CONSIGNED\b|Owner\s*:|Trainer\s*:|Career Statistics|\d{4} Statistics|Sales\b|Auction\b|Foaled\b|Last\s+\d+\s+Starts)/i;

export function cleanPublicBreeder(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  const cut = text.search(BREEDER_STOP);
  if (cut >= 0) text = text.slice(0, cut).trim();
  text = text.replace(/[.,;:]+$/g, "").trim();
  if (!text || /^(buyer|consignor|consigned|owner|trainer)\b/i.test(text)) return null;
  return text.slice(0, max);
}

export function breederFromLabeledText(text: string): string | null {
  const match = text.match(/Breeder\s*:\s*(.+)$/i);
  return cleanPublicBreeder(match?.[1] ?? null);
}
