/**
 * Photos as anyone on the internet may get them: the same picture without what the camera or phone wrote into the file
 * (GPS position, owner's name, captions). Small photos are uploaded untouched, so that data can still be in there.
 * Only a JPEG's rotation is kept, so it still shows the right way up. Returns null when the file can't be read safely.
 */
export function withoutMetadata(file: Buffer, type: string): Buffer | null {
  if (type === "image/jpeg") return jpeg(file);
  if (type === "image/png") return png(file);
  if (type === "image/webp") return webp(file);
  return null;
}

function jpeg(file: Buffer): Buffer | null {
  if (file.length < 4 || file.readUInt16BE(0) !== 0xffd8) return null;
  const kept: Buffer[] = [];
  let turn = 1;
  let at = 2;
  while (at + 4 <= file.length) {
    if (file[at] !== 0xff) return null;
    const marker = file[at + 1];
    if (marker === 0xff) {
      at++; // padding
      continue;
    }
    if (marker === 0xd9) break; // end of the picture: anything after it (a phone's second copy, a clip) is dropped
    const end = at + 2 + file.readUInt16BE(at + 2);
    if (end > file.length || end < at + 4) return null;
    const segment = file.subarray(at, end);
    if (marker === 0xe1 && turn === 1) turn = rotation(segment);
    const app = marker >= 0xe0 && marker <= 0xef;
    // Of the "application" blocks only the basic header, the colour profile and Adobe's colour flag affect the picture.
    const needed = marker === 0xe0 || marker === 0xee || (marker === 0xe2 && segment.toString("latin1", 4, 15) === "ICC_PROFILE");
    if (app ? needed : marker !== 0xfe) kept.push(segment);
    at = end;
    if (marker !== 0xda) continue;
    // Picture data follows, up to the next real marker (FF00 and FFD0–FFD7 belong to the data).
    let next = at;
    for (;;) {
      next = file.indexOf(0xff, next);
      if (next < 0 || next + 1 >= file.length) {
        next = file.length;
        break;
      }
      const m = file[next + 1];
      if (m !== 0x00 && m !== 0xff && !(m >= 0xd0 && m <= 0xd7)) break;
      next += m === 0xff ? 1 : 2;
    }
    kept.push(file.subarray(at, next));
    at = next;
  }
  if (!kept.length) return null;
  return Buffer.concat([file.subarray(0, 2), ...(turn > 1 ? [rotationOnly(turn)] : []), ...kept, Buffer.from([0xff, 0xd9])]);
}

/** The EXIF rotation (1–8) in a JPEG's APP1 block; 1 = upright or not given. */
function rotation(segment: Buffer): number {
  if (segment.length < 18 || segment.toString("latin1", 4, 10) !== "Exif\0\0") return 1;
  const t = segment.subarray(10);
  const little = t.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (o + 2 > t.length ? 0 : little ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const first = little ? t.readUInt32LE(4) : t.readUInt32BE(4);
  for (let i = 0, n = u16(first); i < n; i++) {
    const entry = first + 2 + i * 12;
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

const rotationOnly = (turn: number) =>
  Buffer.concat([
    Buffer.from([0xff, 0xe1, 0x00, 0x22]),
    Buffer.from("Exif\0\0MM\0*\0\0\0\x08", "latin1"),
    Buffer.from([0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0]),
  ]);

function png(file: Buffer): Buffer | null {
  const kept = [file.subarray(0, 8)];
  let at = 8;
  while (at + 12 <= file.length) {
    const end = at + 12 + file.readUInt32BE(at);
    if (end > file.length) return null;
    const name = file.toString("latin1", at + 4, at + 8);
    if (!["eXIf", "tEXt", "zTXt", "iTXt", "tIME"].includes(name)) kept.push(file.subarray(at, end));
    if (name === "IEND") return Buffer.concat(kept);
    at = end;
  }
  return null;
}

function webp(file: Buffer): Buffer | null {
  if (file.length < 20 || file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WEBP") return null;
  const stop = Math.min(file.length, 8 + file.readUInt32LE(4));
  const kept: Buffer[] = [];
  let at = 12;
  while (at + 8 <= stop) {
    const size = file.readUInt32LE(at + 4);
    if (at + 8 + size > stop) return null;
    const end = Math.min(stop, at + 8 + size + (size % 2));
    const name = file.toString("latin1", at, at + 4);
    if (name !== "EXIF" && name !== "XMP ") {
      const chunk = Buffer.from(file.subarray(at, end));
      if (name === "VP8X" && size > 0) chunk[8] &= ~0x0c; // "has EXIF" and "has XMP"
      kept.push(chunk);
    }
    at = end;
  }
  if (!kept.length) return null;
  const body = Buffer.concat(kept);
  const head = Buffer.from(file.subarray(0, 12));
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}
