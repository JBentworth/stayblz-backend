import type { Request, Response } from "express";

export type ByteSpan = { start: number; end: number };

/**
 * One `bytes=` range against a known length.
 * A missing header, or more than one range, means the whole body.
 * A range that starts past the end is unsatisfiable.
 */
export function byteRange(header: string | undefined, size: number): ByteSpan | "full" | "unsatisfiable" {
  const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!match) return "full";
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (startRaw === "" && endRaw === "") return "full";
  if (size <= 0) return "unsatisfiable";
  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isInteger(suffix) || suffix <= 0) return "unsatisfiable";
    const length = Math.min(suffix, size);
    return { start: size - length, end: size - 1 };
  }
  const start = Number(startRaw);
  const end = endRaw === "" ? size - 1 : Number(endRaw);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= size) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

/** Serves a buffer with Accept-Ranges, and 206 when the request asked for a slice. */
export function sendRanged(req: Request, res: Response, body: Buffer, type: string) {
  const size = body.length;
  const header = typeof req.headers.range === "string" ? req.headers.range : undefined;
  const range = byteRange(header, size);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "private, no-store");
  if (range === "unsatisfiable") {
    res.status(416);
    res.setHeader("Content-Range", `bytes */${size}`);
    res.setHeader("Content-Length", "0");
    return res.end();
  }
  if (range === "full") {
    res.status(200);
    res.setHeader("Content-Length", String(size));
    return res.end(body);
  }
  const slice = body.subarray(range.start, range.end + 1);
  res.status(206);
  res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  res.setHeader("Content-Length", String(slice.length));
  return res.end(slice);
}
