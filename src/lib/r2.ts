import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { serverSecret } from "@/lib/env";

// Cloudflare R2 (S3-compatible), private bucket. Credentials stay on the
// server; browsers only ever get short-lived signed URLs for one object.

let client: S3Client | undefined;

function r2() {
  client ??= new S3Client({
    region: "auto",
    endpoint: `https://${serverSecret("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: serverSecret("R2_ACCESS_KEY_ID"),
      secretAccessKey: serverSecret("R2_SECRET_ACCESS_KEY"),
    },
    // R2 doesn't use the SDK's default request checksums; with them on, a
    // presigned PUT would carry the checksum of an empty body and fail.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return client;
}

const bucket = () => serverSecret("R2_BUCKET");

/**
 * URL the browser can PUT exactly one file to: this key, this content type and
 * this byte size (both are signed, so R2 rejects anything else), for 10 minutes.
 */
export function signUpload(key: string, contentType: string, byteSize: number) {
  return getSignedUrl(
    r2(),
    new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: contentType, ContentLength: byteSize }),
    { expiresIn: 600, signableHeaders: new Set(["content-type", "content-length"]) },
  );
}

/** Short-lived read URL for one object (thumbnails in the guest page). */
export function signDownload(key: string, expiresIn = 600) {
  return getSignedUrl(r2(), new GetObjectCommand({ Bucket: bucket(), Key: key }), { expiresIn });
}

/** Size of an object, or null if it doesn't exist. */
export async function objectSize(key: string): Promise<number | null> {
  try {
    const head = await r2().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return head.ContentLength ?? null;
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw error;
  }
}

export async function getObjectBytes(key: string): Promise<Uint8Array> {
  const result = await r2().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  if (!result.Body) throw new Error(`Empty body for ${key}`);
  return result.Body.transformToByteArray();
}

export async function putObject(key: string, body: Uint8Array, contentType: string) {
  await r2().send(
    new PutObjectCommand({ Bucket: bucket(), Key: key, Body: body, ContentType: contentType }),
  );
}

export async function deleteObjects(keys: string[]) {
  if (keys.length === 0) return;
  await r2().send(
    new DeleteObjectsCommand({
      Bucket: bucket(),
      Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    }),
  );
}

/** Deletes every object under [prefix]; returns how many were deleted. */
export async function deletePrefix(prefix: string): Promise<number> {
  if (!prefix.endsWith("/") || prefix.length < 3) throw new Error(`Refusing to delete prefix "${prefix}"`);
  let deleted = 0;
  let token: string | undefined;
  do {
    const page = await r2().send(
      new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token, MaxKeys: 1000 }),
    );
    const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [o.Key] : []));
    await deleteObjects(keys);
    deleted += keys.length;
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return deleted;
}
