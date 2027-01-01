import { crc32 } from "node:zlib";

/** A real .xlsx (Office Open XML) with several sheets and Excel formulas. No extra package. */

export type Cell =
  | string
  | number
  | null
  | { formula: string; value?: number | string }
  | { date: string }
  | { currencyCents: number }
  | { text: string; bold?: boolean };

export type Sheet = {
  name: string;
  columns: number[];
  rows: Cell[][];
  freeze?: { row: number; col: number };
  /** First row is a bold header. Sale shortlists leave this off. */
  boldHeader?: boolean;
};

const STYLE_DEFAULT = 0;
const STYLE_BOLD = 1;
const STYLE_CURRENCY = 2;
const STYLE_DATE = 3;
const STYLE_BOLD_CURRENCY = 4;

const esc = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function colName(index: number) {
  let n = index + 1;
  let name = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** Excel 1900 date system serial for a YYYY-MM-DD calendar day. */
export function excelSerial(isoDate: string) {
  const day = isoDate.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const utc = Date.UTC(year, month - 1, date);
  if (!Number.isFinite(utc)) return null;
  return Math.round((utc - Date.UTC(1899, 11, 30)) / 86_400_000);
}

function styleAttr(style: number) {
  return style ? ` s="${style}"` : "";
}

function cellXml(cell: Cell, ref: string, bold: boolean) {
  if (cell == null || cell === "") return `<c r="${ref}"${styleAttr(bold ? STYLE_BOLD : STYLE_DEFAULT)}/>`;
  if (typeof cell === "number" && Number.isFinite(cell)) {
    return `<c r="${ref}"${styleAttr(bold ? STYLE_BOLD : STYLE_DEFAULT)}><v>${cell}</v></c>`;
  }
  if (typeof cell === "object" && "formula" in cell) {
    const cached = typeof cell.value === "number" ? `<v>${cell.value}</v>` : "";
    return `<c r="${ref}"${styleAttr(bold ? STYLE_BOLD : STYLE_DEFAULT)}><f>${esc(cell.formula)}</f>${cached}</c>`;
  }
  if (typeof cell === "object" && "date" in cell) {
    const serial = excelSerial(cell.date);
    if (serial == null) return `<c r="${ref}"${styleAttr(bold ? STYLE_BOLD : STYLE_DEFAULT)}/>`;
    return `<c r="${ref}" s="${STYLE_DATE}"><v>${serial}</v></c>`;
  }
  if (typeof cell === "object" && "currencyCents" in cell) {
    const dollars = Math.round(cell.currencyCents) / 100;
    const style = bold ? STYLE_BOLD_CURRENCY : STYLE_CURRENCY;
    return `<c r="${ref}" s="${style}"><v>${dollars}</v></c>`;
  }
  const text = typeof cell === "object" && "text" in cell ? cell.text : String(cell);
  const useBold = bold || (typeof cell === "object" && "text" in cell && cell.bold === true);
  return `<c r="${ref}" t="inlineStr"${styleAttr(useBold ? STYLE_BOLD : STYLE_DEFAULT)}><is><t>${esc(text)}</t></is></c>`;
}

function sheetXml(sheet: Sheet) {
  const rows = sheet.rows
    .map((row, r) => {
      const bold = sheet.boldHeader === true && r === 0;
      const cells = row.map((cell, c) => cellXml(cell, `${colName(c)}${r + 1}`, bold)).join("");
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join("");
  const widths = sheet.columns.map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join("");
  const freeze = sheet.freeze
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${sheet.freeze.row}" xSplit="${sheet.freeze.col}" topLeftCell="${colName(sheet.freeze.col)}${sheet.freeze.row + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${freeze}<cols>${widths}</cols><sheetData>${rows}</sheetData></worksheet>`;
}

function zip(files: { name: string; data: Buffer }[]) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, file.data);
    centrals.push(central, name);
    offset += local.length + name.length + file.data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

export function buildXlsx(sheets: Sheet[]) {
  const files: { name: string; data: Buffer }[] = [];
  const overrides = sheets
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join("");
  files.push({
    name: "[Content_Types].xml",
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${overrides}</Types>`),
  });
  files.push({
    name: "_rels/.rels",
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`),
  });
  const sheetRefs = sheets
    .map((sheet, i) => `<sheet name="${esc(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join("");
  files.push({
    name: "xl/workbook.xml",
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheetRefs}</sheets><calcPr calcMode="auto" fullCalcOnLoad="1"/>
</workbook>`),
  });
  const rels = sheets
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join("");
  files.push({
    name: "xl/_rels/workbook.xml.rels",
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`),
  });
  files.push({
    name: "xl/styles.xml",
    data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="&quot;$&quot;#,##0.00"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="5">
<xf/>
<xf fontId="1" applyFont="1"/>
<xf numFmtId="165" applyNumberFormat="1"/>
<xf numFmtId="164" applyNumberFormat="1"/>
<xf fontId="1" numFmtId="165" applyFont="1" applyNumberFormat="1"/>
</cellXfs>
</styleSheet>`),
  });
  sheets.forEach((sheet, i) => {
    files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(sheet)) });
  });
  return zip(files);
}
