import sharp from "sharp";

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // PRD 5.5; same limit in media_assets
export const ACCEPTED_TYPES = ["image/jpeg", "image/png"] as const;
export type AcceptedType = (typeof ACCEPTED_TYPES)[number];

const SHARP_FORMAT: Record<AcceptedType, string> = { "image/jpeg": "jpeg", "image/png": "png" };

export type Derivatives = {
  width: number;
  height: number;
  thumbnail: Uint8Array; // 480 px longest side
  optimized: Uint8Array; // 1920 px longest side
};

/**
 * Checks the file really is the declared image type (by decoding it, not by
 * its name or the browser's claim) and makes the WebP thumbnail and
 * optimized copy. Orientation is applied, then all metadata (GPS, camera
 * EXIF) is dropped: sharp writes none unless asked. The original is kept
 * unchanged elsewhere. Throws if the file isn't a valid image of that type.
 */
export async function makeDerivatives(bytes: Uint8Array, declared: AcceptedType): Promise<Derivatives> {
  // limitInputPixels guards against decompression bombs (100 MP).
  const image = sharp(bytes, { failOn: "error", limitInputPixels: 100_000_000 });
  const meta = await image.metadata();
  if (meta.format !== SHARP_FORMAT[declared]) {
    throw new Error(`Declared ${declared} but file is ${meta.format ?? "unknown"}`);
  }

  const resize = (size: number, quality: number) =>
    image
      .clone()
      .rotate() // apply EXIF orientation before metadata is dropped
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      // effort 6: smallest files at the same quality (slower to encode).
      .webp({ quality, effort: 6, smartSubsample: true })
      .toBuffer();

  const [thumbnail, optimized] = await Promise.all([resize(480, 75), resize(1920, 82)]);
  // Width/height as displayed (after orientation).
  const rotated = (meta.orientation ?? 1) >= 5;
  return {
    width: (rotated ? meta.height : meta.width) ?? 0,
    height: (rotated ? meta.width : meta.height) ?? 0,
    thumbnail: new Uint8Array(thumbnail),
    optimized: new Uint8Array(optimized),
  };
}
