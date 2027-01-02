/**
 * Foaling spreadsheet import. Preview never writes. Commit enrolls mares
 * and pregnancies for the signed-in stable owner or manager.
 */
import express, { type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { bad, missingSchema, unavailable } from "../lib/repro";
import { commitImport, MAX_IMPORT_BYTES, previewImport } from "../lib/reproSheetImport";
import { parseMultipart, type ColumnMapping } from "../lib/reproSheetParse";

const rawBody = express.raw({ type: () => true, limit: MAX_IMPORT_BYTES });
const previewJson = express.json({ limit: "5mb" });

function previewBody(req: Request, res: Response, next: () => void) {
  const typeHeader = req.headers["content-type"];
  const type = (typeof typeHeader === "string" ? typeHeader : "").toLowerCase();
  if (type.includes("application/json")) return previewJson(req, res, next);
  return rawBody(req, res, next);
}

const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

function ownerScoped(req: Request, res: Response) {
  if (!["owner", "manager"].includes(st(req).role)) {
    res.status(403).json({
      error: "Only this stable's owner and managers can import a foaling sheet.",
      code: "import_staff_only",
    });
    return false;
  }
  return true;
}

function readMapping(value: unknown): ColumnMapping | undefined {
  if (!value) return undefined;
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const mapping: ColumnMapping = {};
  for (const [key, field] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof field === "string" && field.trim()) mapping[key as keyof ColumnMapping] = field.trim();
  }
  return Object.keys(mapping).length ? mapping : undefined;
}

async function readPreviewUpload(req: Request) {
  const typeHeader = req.headers["content-type"];
  const type = typeof typeHeader === "string" ? typeHeader : "";
  if (type.toLowerCase().includes("multipart/form-data")) {
    const raw = req.body;
    const body = Array.isArray(raw)
      ? Buffer.alloc(0)
      : typeof raw === "string"
        ? Buffer.from(raw)
        : raw instanceof Uint8Array
          ? Buffer.from(raw)
          : Buffer.alloc(0);
    const parsed = parseMultipart(body, type);
    if (!parsed.file?.body.length) return { error: "Upload a CSV or .xlsx foaling sheet." };
    return {
      filename: parsed.file.filename || "sheet.csv",
      body: parsed.file.body,
      sheetName: parsed.fields.sheet || parsed.fields.sheetName || undefined,
      mapping: readMapping(parsed.fields.mapping),
    };
  }
  const json = req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {};
  const filename = typeof json.filename === "string" ? json.filename : "sheet.csv";
  if (typeof json.bodyBase64 === "string" && json.bodyBase64) {
    return {
      filename,
      body: Buffer.from(json.bodyBase64, "base64"),
      sheetName: typeof json.sheetName === "string" ? json.sheetName : typeof json.sheet === "string" ? json.sheet : undefined,
      mapping: readMapping(json.mapping),
    };
  }
  if (typeof json.csv === "string" && json.csv) {
    return {
      filename: filename.endsWith(".csv") ? filename : "sheet.csv",
      body: Buffer.from(json.csv, "utf8"),
      sheetName: typeof json.sheetName === "string" ? json.sheetName : typeof json.sheet === "string" ? json.sheet : undefined,
      mapping: readMapping(json.mapping),
    };
  }
  return { error: "Upload a CSV or .xlsx foaling sheet." };
}

export function mountReproImport(staff: express.Router) {
  staff.post(
    "/import/preview",
    previewBody,
    asyncRoute(async (req, res) => {
      if (!ownerScoped(req, res)) return;
      try {
        const upload = await readPreviewUpload(req);
        if ("error" in upload) return bad(res, upload.error ?? "Upload a CSV or .xlsx foaling sheet.", "import_file");
        if (upload.body.length > MAX_IMPORT_BYTES) return bad(res, "That file is larger than 5 MB.", "import_file");
        const preview = await previewImport({
          stableId: st(req).id,
          filename: upload.filename,
          body: upload.body,
          sheetName: upload.sheetName,
          mapping: upload.mapping,
        });
        res.json(preview);
      } catch (error) {
        if (missingSchema(res, error as { code?: string; message?: string })) return;
        if (error instanceof Error && /workbook|Excel|multipart|worksheet/i.test(error.message)) {
          return bad(res, "That file couldn't be read. Upload a CSV or .xlsx foaling sheet.", "import_file");
        }
        unavailable(res);
      }
    }),
  );

  staff.post(
    "/import/commit",
    asyncRoute(async (req, res) => {
      if (!ownerScoped(req, res)) return;
      const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
      const rows = Array.isArray(body.rows) ? body.rows : null;
      if (!rows?.length) return bad(res, "Send the confirmed rows to import.", "import_rows");
      if (rows.length > 500) return bad(res, "Import up to 500 rows at a time.", "import_rows");
      try {
        const result = await commitImport({
          stableId: st(req).id,
          userId: me(req).id,
          sheetName: typeof body.sheetName === "string" ? body.sheetName : typeof body.sheet === "string" ? body.sheet : undefined,
          mapping: readMapping(body.mapping),
          rows: rows as Record<string, unknown>[],
        });
        res.json(result);
      } catch (error) {
        if (missingSchema(res, error as { code?: string; message?: string })) return;
        unavailable(res);
      }
    }),
  );
}
