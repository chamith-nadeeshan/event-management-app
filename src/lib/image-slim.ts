import { createHash } from "node:crypto";
import sharp from "sharp";

// Lossless storage savings for originals. Pixels are never re-encoded:
//  - JPEG: the compressed image data is copied byte for byte; only metadata
//    segments are dropped (camera EXIF incl. GPS and its embedded preview,
//    IPTC, comments). Orientation is kept in a minimal EXIF block. Colour
//    profile (APP2 ICC), Adobe colour info (APP14), XMP (holds HDR gain-map
//    info) and anything after the image (HDR / depth images) are kept.
//  - PNG: re-compressed at maximum zlib effort (PNG is lossless) and kept
//    only if smaller.
// Every result is decoded and compared pixel by pixel with the upload; on
// any difference the upload is stored unchanged.

export type Slimmed = { bytes: Uint8Array; changed: boolean };

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const SOI = 0xd8;
const SOS = 0xda;
const EOI = 0xd9;
const COM = 0xfe;
const APP1 = 0xe1;
const APP2 = 0xe2;

function startsWith(bytes: Uint8Array, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  return true;
}

/** APP1 "Exif" block containing only the Orientation tag (big-endian TIFF). */
function orientationExif(orientation: number): Uint8Array {
  const body = [
    ...[0x45, 0x78, 0x69, 0x66, 0, 0], // "Exif\0\0"
    ...[0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8], // "MM", 42, IFD0 at offset 8
    0, 1, // 1 entry
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, // Orientation, SHORT, 1, value
    0, 0, 0, 0, // no next IFD
  ];
  const length = body.length + 2;
  return Uint8Array.from([0xff, APP1, length >> 8, length & 0xff, ...body]);
}

type Segment = { marker: number; start: number; end: number };

/** Metadata segments before the scan, or null if the layout is unexpected. */
function jpegSegments(bytes: Uint8Array): { segments: Segment[]; scanStart: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== SOI) return null;
  const segments: Segment[] = [];
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    const marker = bytes[pos + 1];
    if (marker === 0xff) { pos++; continue; } // fill byte
    if (marker === SOS) return { segments, scanStart: pos };
    if (marker === EOI || (marker >= 0xd0 && marker <= 0xd7)) return null;
    const length = (bytes[pos + 2] << 8) | bytes[pos + 3];
    if (length < 2 || pos + 2 + length > bytes.length) return null;
    segments.push({ marker, start: pos, end: pos + 2 + length });
    pos += 2 + length;
  }
  return null;
}

function isDroppable(bytes: Uint8Array, s: Segment): boolean {
  if (s.marker === COM) return true;
  if (s.marker === APP1) return startsWith(bytes, s.start + 4, "Exif\0"); // keep XMP
  // APP3..APP13 and APP15: vendor/IPTC data; APP0 (JFIF), APP2 (ICC, MPF) and
  // APP14 (Adobe colour transform) affect how the image decodes, so stay.
  return (s.marker >= 0xe3 && s.marker <= 0xed) || s.marker === 0xef;
}

function slimJpegBytes(bytes: Uint8Array, orientation: number): Uint8Array | null {
  const parsed = jpegSegments(bytes);
  if (!parsed) return null;
  const { segments, scanStart } = parsed;

  // Multi-picture (MPF) offsets point from the MPF block to images after the
  // main one; only segments before it can be removed without breaking them.
  const mpf = segments.find((s) => s.marker === APP2 && startsWith(bytes, s.start + 4, "MPF\0"));
  const limit = mpf ? mpf.start : Infinity;
  const drop = segments.filter((s) => s.start < limit && isDroppable(bytes, s));
  if (drop.length === 0) return null;

  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  // Re-add orientation only where an Exif block was removed.
  const droppedExif = drop.some((s) => s.marker === APP1);
  let insertedExif = orientation === 1 || !droppedExif;
  for (const s of segments) {
    if (drop.includes(s)) {
      if (!insertedExif && s.marker === APP1) {
        parts.push(orientationExif(orientation));
        insertedExif = true;
      }
      continue;
    }
    parts.push(bytes.subarray(s.start, s.end));
  }
  parts.push(bytes.subarray(scanStart)); // compressed image + anything after it, untouched

  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out.length < bytes.length ? out : null;
}

async function samePixels(a: Uint8Array, b: Uint8Array): Promise<boolean> {
  const decode = async (bytes: Uint8Array) => {
    const image = sharp(bytes, { failOn: "error" });
    const meta = await image.metadata();
    const { data, info } = await image.raw({ depth: meta.depth === "ushort" ? "ushort" : "uchar" }).toBuffer({ resolveWithObject: true });
    return { data, info, orientation: meta.orientation ?? 1, icc: meta.icc ? sha256Hex(meta.icc) : null };
  };
  const [x, y] = await Promise.all([decode(a), decode(b)]);
  return (
    x.orientation === y.orientation &&
    x.icc === y.icc &&
    x.info.width === y.info.width &&
    x.info.height === y.info.height &&
    x.info.channels === y.info.channels &&
    x.data.equals(y.data)
  );
}

export async function slimOriginal(bytes: Uint8Array, type: "image/jpeg" | "image/png"): Promise<Slimmed> {
  let candidate: Uint8Array | null = null;
  try {
    if (type === "image/jpeg") {
      const { orientation = 1 } = await sharp(bytes).metadata();
      candidate = slimJpegBytes(bytes, orientation);
    } else {
      const meta = await sharp(bytes).metadata();
      const out = await sharp(bytes)
        .keepIccProfile()
        .png({ compressionLevel: 9, adaptiveFiltering: true, effort: 10, palette: false })
        .toBuffer();
      // 16-bit PNGs come back 8-bit; never accept a lower bit depth.
      const outMeta = await sharp(out).metadata();
      if (out.length < bytes.length && outMeta.depth === meta.depth) candidate = new Uint8Array(out);
    }
    if (candidate && (await samePixels(bytes, candidate))) return { bytes: candidate, changed: true };
  } catch (error) {
    console.warn("Lossless slimming skipped", error instanceof Error ? error.message : error);
  }
  return { bytes, changed: false };
}
