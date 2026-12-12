import { rgb, type PDFDocument, type PDFPage } from "pdf-lib";

/** White markings the vision model may name. Anything else is dropped. */
export const FACE_MARKS = ["star", "strip", "blaze", "snip"] as const;
export const LEG_MARKS = ["none", "coronet", "pastern", "sock", "stocking"] as const;
export const LEGS = ["leftFore", "rightFore", "leftHind", "rightHind"] as const;

export type FaceMark = (typeof FACE_MARKS)[number];
export type LegMark = (typeof LEG_MARKS)[number];
export type LegName = (typeof LEGS)[number];

export type HorseMarkings = {
  face: FaceMark[];
  legs: Record<LegName, LegMark>;
  description: string;
};

const FACE_LABEL: Record<FaceMark, string> = { star: "Star", strip: "Strip", blaze: "Blaze", snip: "Snip" };
const LEG_LABEL: Record<LegMark, string> = { none: "", coronet: "Coronet", pastern: "Pastern", sock: "Sock", stocking: "Stocking" };
const LEG_WORD: Record<LegName, string> = {
  leftFore: "Left fore",
  rightFore: "Right fore",
  leftHind: "Left hind",
  rightHind: "Right hind",
};

/** The markings diagram on page 2 of the 2027 AQHA Registration Application. Inset so the border stays. */
export const DIAGRAM = { page: 1, x: 36, y: 56, width: 338, height: 372 };

export function emptyMarkings(): HorseMarkings {
  return {
    face: [],
    legs: { leftFore: "none", rightFore: "none", leftHind: "none", rightHind: "none" },
    description: "",
  };
}

function asFace(value: unknown): FaceMark[] {
  const raw = Array.isArray(value) ? value : [];
  const out: FaceMark[] = [];
  for (const item of raw) {
    if (typeof item === "string" && (FACE_MARKS as readonly string[]).includes(item) && !out.includes(item as FaceMark)) out.push(item as FaceMark);
  }
  return out;
}

function asLeg(value: unknown): LegMark {
  return typeof value === "string" && (LEG_MARKS as readonly string[]).includes(value) ? (value as LegMark) : "none";
}

/** Reads the model's JSON. Unknown codes are dropped. A missing object is null. */
export function parseVisionMarkings(text: string): HorseMarkings | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const body = parsed as { face?: unknown; legs?: Record<string, unknown> };
  const markings = emptyMarkings();
  markings.face = asFace(body.face);
  for (const leg of LEGS) markings.legs[leg] = asLeg(body.legs?.[leg]);
  markings.description = describeMarkings(markings);
  return markings;
}

/** Owner edit. A bad code is rejected instead of being stored as something else. */
export function markingsFromOwner(body: unknown): HorseMarkings | { error: string } {
  if (!body || typeof body !== "object") return { error: "Send the markings to confirm." };
  const input = body as { face?: unknown; legs?: unknown; description?: unknown };
  if (input.face !== undefined && !Array.isArray(input.face)) return { error: "Face markings have to be a list." };
  if (Array.isArray(input.face)) {
    for (const item of input.face) {
      if (typeof item !== "string" || !(FACE_MARKS as readonly string[]).includes(item)) return { error: "Face markings are star, strip, blaze, or snip." };
    }
  }
  const legs = (input.legs ?? {}) as Record<string, unknown>;
  if (input.legs !== undefined && (typeof input.legs !== "object" || Array.isArray(input.legs))) return { error: "Name each leg." };
  for (const leg of LEGS) {
    if (legs[leg] !== undefined && (typeof legs[leg] !== "string" || !(LEG_MARKS as readonly string[]).includes(legs[leg] as string))) {
      return { error: "Each leg is none, coronet, pastern, sock, or stocking." };
    }
  }
  const description = typeof input.description === "string" ? input.description.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 500) : "";
  const markings: HorseMarkings = {
    face: asFace(input.face),
    legs: {
      leftFore: asLeg(legs.leftFore),
      rightFore: asLeg(legs.rightFore),
      leftHind: asLeg(legs.leftHind),
      rightHind: asLeg(legs.rightHind),
    },
    description,
  };
  if (!markings.description) markings.description = describeMarkings(markings);
  if (!markings.description && markings.face.length === 0 && LEGS.every((leg) => markings.legs[leg] === "none")) {
    return { error: "Type the markings, or choose the white marks you see." };
  }
  return markings;
}

export function describeMarkings(markings: HorseMarkings) {
  const face = markings.face.map((mark) => FACE_LABEL[mark]).join(", ");
  const legs = LEGS.filter((leg) => markings.legs[leg] !== "none").map((leg) => `${LEG_WORD[leg]} ${LEG_LABEL[markings.legs[leg]].toLowerCase()}`);
  return [face, ...legs].filter(Boolean).join(". ").slice(0, 500);
}

export function markingsAreBlank(markings: HorseMarkings) {
  return markings.face.length === 0 && LEGS.every((leg) => markings.legs[leg] === "none");
}

/** Text boxes on the registration application. Blank means the field stays empty. */
export function markingsFieldValues(markings: HorseMarkings) {
  const generated = describeMarkings(markings);
  const extra = markings.description && markings.description !== generated ? markings.description : "";
  return {
    "horse.markings.head": markings.face.map((mark) => FACE_LABEL[mark]).join(", "),
    "horse.markings.left_fore": LEG_LABEL[markings.legs.leftFore],
    "horse.markings.right_fore": LEG_LABEL[markings.legs.rightFore],
    "horse.markings.left_hind": LEG_LABEL[markings.legs.leftHind],
    "horse.markings.right_hind": LEG_LABEL[markings.legs.rightHind],
    "horse.markings.other": extra,
    "horse.markings.none": markingsAreBlank(markings) ? "yes" : "",
  };
}

const LEG_HEIGHT: Record<LegMark, number> = { none: 0, coronet: 14, pastern: 28, sock: 46, stocking: 72 };

function panel(name: string, x: number, y: number, width: number, height: number) {
  return `<g id="view-${name}"><rect x="${x}" y="${y}" width="${width}" height="${height}" fill="none" stroke="#c8c2b4" stroke-width="1"/>`;
}

function sideHorse(x: number, y: number, flip: boolean) {
  const transform = flip ? `translate(${x + 150} ${y}) scale(-1 1)` : `translate(${x} ${y})`;
  return `<g transform="${transform}"><path d="M18 78 C30 70 48 62 78 64 C108 66 124 58 132 48 C138 40 136 30 128 26 C122 22 114 24 110 30 L104 28 C110 16 100 10 90 16 L86 28 C70 24 40 28 28 46 C18 60 14 72 18 78 Z" fill="none" stroke="#2c2416" stroke-width="1.4"/><path d="M40 78 L36 118 M78 80 L82 120" fill="none" stroke="#2c2416" stroke-width="1.4"/></g>`;
}

function frontHorse(x: number, y: number) {
  return `<g transform="translate(${x} ${y})"><circle cx="75" cy="36" r="16" fill="none" stroke="#2c2416" stroke-width="1.4"/><path d="M59 50 L52 118 M91 50 L98 118" fill="none" stroke="#2c2416" stroke-width="1.4"/></g>`;
}

function rearHorse(x: number, y: number) {
  return `<g transform="translate(${x} ${y})"><path d="M48 40 C48 24 102 24 102 40 L96 70 L54 70 Z" fill="none" stroke="#2c2416" stroke-width="1.4"/><path d="M58 70 L52 118 M92 70 L98 118" fill="none" stroke="#2c2416" stroke-width="1.4"/></g>`;
}

function faceMarks(markings: HorseMarkings, cx: number, top: number) {
  const parts: string[] = [];
  if (markings.face.includes("star")) parts.push(`<ellipse id="mark-face-star" cx="${cx}" cy="${top + 10}" rx="5" ry="4" fill="#f4f1ea" stroke="#2c2416" stroke-width="0.8"/>`);
  if (markings.face.includes("blaze")) parts.push(`<rect id="mark-face-blaze" x="${cx - 5}" y="${top + 14}" width="10" height="18" fill="#f4f1ea" stroke="#2c2416" stroke-width="0.8"/>`);
  else if (markings.face.includes("strip")) parts.push(`<rect id="mark-face-strip" x="${cx - 2}" y="${top + 14}" width="4" height="18" fill="#f4f1ea" stroke="#2c2416" stroke-width="0.8"/>`);
  if (markings.face.includes("snip")) parts.push(`<ellipse id="mark-face-snip" cx="${cx}" cy="${top + 36}" rx="4" ry="3" fill="#f4f1ea" stroke="#2c2416" stroke-width="0.8"/>`);
  return parts.join("");
}

function legMark(id: string, x: number, hoof: number, kind: LegMark) {
  const height = LEG_HEIGHT[kind];
  if (!height) return "";
  return `<rect id="${id}" x="${x}" y="${hoof - height}" width="8" height="${height}" fill="#f4f1ea" stroke="#2c2416" stroke-width="0.8"/>`;
}

/** SVG the website shows. Four views, white marks drawn on a plain outline. */
export function markingsSvg(markings: HorseMarkings) {
  const marks = [
    faceMarks(markings, 75, 198),
    legMark("mark-left-fore", 52, 308, markings.legs.leftFore),
    legMark("mark-right-fore", 90, 308, markings.legs.rightFore),
    legMark("mark-left-hind", 219, 308, markings.legs.leftHind),
    legMark("mark-right-hind", 257, 308, markings.legs.rightHind),
    legMark("mark-left-side-fore", 36, 118, markings.legs.leftFore),
    legMark("mark-left-side-hind", 78, 120, markings.legs.leftHind),
    legMark("mark-right-side-fore", 224, 118, markings.legs.rightFore),
    legMark("mark-right-side-hind", 266, 120, markings.legs.rightHind),
  ].join("");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 338 372" width="338" height="372">`,
    panel("left", 8, 8, 155, 170),
    `<text x="16" y="24" font-size="11" fill="#5c5346">Left</text>`,
    sideHorse(8, 28, false),
    `</g>`,
    panel("right", 175, 8, 155, 170),
    `<text x="183" y="24" font-size="11" fill="#5c5346">Right</text>`,
    sideHorse(175, 28, true),
    `</g>`,
    panel("front", 8, 186, 155, 176),
    `<text x="16" y="202" font-size="11" fill="#5c5346">Front</text>`,
    frontHorse(8, 200),
    `</g>`,
    panel("rear", 175, 186, 155, 176),
    `<text x="183" y="202" font-size="11" fill="#5c5346">Rear</text>`,
    rearHorse(175, 200),
    `</g>`,
    marks,
    `</svg>`,
  ].join("");
}

type OverlayPath = { d: string; fill: boolean };

function rectPath(x: number, y: number, width: number, height: number) {
  return `M ${x} ${y} h ${width} v ${height} h ${-width} Z`;
}

function ellipsePath(cx: number, cy: number, rx: number, ry: number) {
  return `M ${cx - rx} ${cy} a ${rx} ${ry} 0 1 0 ${rx * 2} 0 a ${rx} ${ry} 0 1 0 ${-rx * 2} 0`;
}

/** Paths in the diagram box, y down, for pdf-lib to flip onto the blank form. */
export function markingsOverlay(markings: HorseMarkings): OverlayPath[] {
  const paths: OverlayPath[] = [
    { d: "M26 70 C38 62 56 54 86 56 C116 58 132 50 140 40 C146 32 144 22 136 18 C130 14 122 16 118 22 L112 20 C118 8 108 2 98 8 L94 20 C78 16 48 20 36 38 C26 52 22 64 26 70 Z", fill: false },
    { d: "M48 70 L44 110 M86 72 L90 112", fill: false },
    { d: "M212 70 C200 62 182 54 152 56 C122 58 106 50 98 40 C92 32 94 22 102 18 C108 14 116 16 120 22 L126 20 C120 8 130 2 140 8 L144 20 C160 16 190 20 202 38 C212 52 216 64 212 70 Z", fill: false },
    { d: "M190 70 L194 110 M148 72 L144 112", fill: false },
    { d: ellipsePath(75, 236, 16, 16), fill: false },
    { d: "M59 250 L52 318 M91 250 L98 318", fill: false },
    { d: "M223 226 C223 210 277 210 277 226 L271 256 L229 256 Z", fill: false },
    { d: "M233 256 L227 318 M267 256 L273 318", fill: false },
  ];
  if (markings.face.includes("star")) paths.push({ d: ellipsePath(75, 226, 5, 4), fill: true });
  if (markings.face.includes("blaze")) paths.push({ d: rectPath(70, 232, 10, 18), fill: true });
  else if (markings.face.includes("strip")) paths.push({ d: rectPath(73, 232, 4, 18), fill: true });
  if (markings.face.includes("snip")) paths.push({ d: ellipsePath(75, 254, 4, 3), fill: true });
  const legs: [LegName, number, number][] = [
    ["leftFore", 48, 318],
    ["rightFore", 94, 318],
    ["leftHind", 223, 318],
    ["rightHind", 269, 318],
  ];
  for (const [leg, x, hoof] of legs) {
    const height = LEG_HEIGHT[markings.legs[leg]];
    if (height) paths.push({ d: rectPath(x, hoof - height, 8, height), fill: true });
  }
  return paths;
}

/** Draws the confirmed outline into the diagram box. Official text and the blank asset stay as they are. */
export function stampMarkings(pdf: PDFDocument, markings: HorseMarkings) {
  const page = pdf.getPages()[DIAGRAM.page] as PDFPage | undefined;
  if (!page) return;
  const ink = rgb(0.17, 0.14, 0.09);
  const paper = rgb(0.96, 0.94, 0.91);
  for (const path of markingsOverlay(markings)) {
    page.drawSvgPath(path.d, {
      x: DIAGRAM.x,
      y: DIAGRAM.y + DIAGRAM.height,
      borderColor: ink,
      borderWidth: path.fill ? 0.6 : 0.9,
      color: path.fill ? paper : undefined,
    });
  }
}
