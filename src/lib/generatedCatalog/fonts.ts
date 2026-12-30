/**
 * Bold spans from a catalog PDF's own font faces.
 * Subset names such as Helvetica-Bold count. A face with no bold, black, or heavy in its name stays plain.
 */
import { inflateRawSync, inflateSync } from "node:zlib";
import pdfParse from "pdf-parse";

function decodePdfName(name: string): string {
  return name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/^[A-Z]{6}\+/, "");
}

function faceIsBold(name: string): boolean {
  return /bold|black|heavy|demi/i.test(decodePdfName(name));
}

function pdfObjects(body: Buffer): { objects: Map<number, string>; streams: string[] } {
  const objects = new Map<number, string>();
  const streams = [body.toString("latin1")];
  let cursor = 0;
  while (cursor < body.length) {
    const at = body.indexOf("stream", cursor);
    if (at < 0) break;
    const dict = body.subarray(Math.max(0, at - 240), at).toString("latin1");
    const start = body.indexOf(0x0a, at) + 1;
    const end = body.indexOf("endstream", start);
    if (start <= 0 || end < 0) break;
    cursor = end + 9;
    let text = "";
    for (const inflate of [inflateSync, inflateRawSync]) {
      try {
        text = inflate(body.subarray(start, end)).toString("latin1");
        break;
      } catch {
        /* this stream is not deflated */
      }
    }
    if (!text) continue;
    streams.push(text);
    if (!dict.includes("/ObjStm")) continue;
    const count = Number(dict.match(/\/N\s+(\d+)/)?.[1] ?? 0);
    const first = Number(dict.match(/\/First\s+(\d+)/)?.[1] ?? 0);
    if (!count || !first) continue;
    const nums = text.slice(0, first).trim().split(/\s+/).map(Number);
    const pairs: { id: number; at: number }[] = [];
    for (let i = 0; i < count * 2; i += 2) pairs.push({ id: nums[i] ?? 0, at: first + (nums[i + 1] ?? 0) });
    pairs.sort((a, b) => a.at - b.at);
    for (let i = 0; i < pairs.length; i++) {
      const next = pairs[i + 1]?.at ?? text.length;
      if (pairs[i]!.id) objects.set(pairs[i]!.id, text.slice(pairs[i]!.at, next));
    }
  }
  for (const text of streams) {
    for (const match of text.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)\bendobj\b/g)) {
      const id = Number(match[1]);
      if (id && !objects.has(id)) objects.set(id, match[2] ?? "");
    }
  }
  return { objects, streams };
}

function resourceBold(objects: Map<number, string>, streams: string[]): Map<string, boolean> {
  const weight = new Map<string, boolean>();
  for (const text of [...streams, ...objects.values()]) {
    for (const match of text.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const base = objects.get(Number(match[2]))?.match(/\/BaseFont\s*\/([^\s/>]+)/)?.[1];
      if (base) weight.set(match[1]!, faceIsBold(base));
    }
  }
  return weight;
}

function resourceOrder(streams: string[]): string[] {
  const order: string[] = [];
  for (const text of streams) {
    for (const match of text.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf/g)) {
      if (!order.includes(match[1]!)) order.push(match[1]!);
    }
  }
  return order;
}

export async function catalogBoldSpans(body: Buffer): Promise<{ text: string; bold: boolean }[] | null> {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return null;
  const { objects, streams } = pdfObjects(body);
  const weight = resourceBold(objects, streams);
  const order = resourceOrder(streams);
  if (!weight.size || !order.length || ![...weight.values()].some(Boolean)) return null;
  const seen: string[] = [];
  const items: { text: string; font: string }[] = [];
  try {
    const parse = pdfParse as (data: Uint8Array, options: { pagerender: (page: { getTextContent: (options: object) => Promise<{ items: { str?: string; fontName?: string }[] }> }) => Promise<string> }) => Promise<unknown>;
    await parse(new Uint8Array(body), {
      pagerender(page) {
        return page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then((text) => {
          for (const item of text.items) {
            const value = item.str ?? "";
            if (!value) continue;
            const font = item.fontName ?? "";
            if (font && !seen.includes(font)) seen.push(font);
            items.push({ text: value, font });
          }
          return "";
        });
      },
    });
  } catch {
    return null;
  }
  if (!seen.length) return null;
  const pairCount = Math.min(seen.length, order.length);
  const boldOf = new Map<string, boolean>();
  for (let i = 0; i < pairCount; i++) boldOf.set(seen[i]!, weight.get(order[i]!) === true);
  if (![...boldOf.values()].some(Boolean)) return null;
  return items.map((item) => ({ text: item.text, bold: boldOf.get(item.font) === true }));
}
