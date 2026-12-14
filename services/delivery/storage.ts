import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { signToken } from "./signing.js";

/**
 * Where delivered videos live and how they are reached:
 * - local (default): files stay under runs/; links are /api/media/<signed token>.
 * - r2: Cloudflare R2 (S3 API), on when R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
 *   R2_SECRET_ACCESS_KEY and R2_BUCKET are set (plus R2_JURISDICTION for a US / EU / FedRAMP
 *   bucket); links are presigned R2 URLs.
 * Links expire (default 1 h); a download link asks the browser to save the file.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RUNS_ROOT = path.join(REPO_ROOT, "runs");

export interface StoredObject {
  backend: "local" | "r2";
  /** local: absolute path; r2: object key. */
  key: string;
}

export interface LinkOptions {
  ttlSeconds?: number;
  /** File name for a download; omitted = play in the browser. */
  downloadName?: string;
}

export interface Storage {
  readonly backend: "local" | "r2";
  /** Stores a local file under `key` (local backend: the file stays where it is). */
  putFile(key: string, localPath: string, contentType: string): Promise<StoredObject>;
  exists(obj: StoredObject): Promise<boolean>;
  link(obj: StoredObject, opts?: LinkOptions): Promise<string>;
}

const DEFAULT_TTL = 60 * 60;

/** Safe file name for Content-Disposition. */
export function downloadFileName(title: string): string {
  const base = title.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "_").slice(0, 60) || "video";
  return `${base}.mp4`;
}

class LocalStorage implements Storage {
  readonly backend = "local" as const;

  async putFile(_key: string, localPath: string): Promise<StoredObject> {
    return { backend: "local", key: path.resolve(localPath) };
  }

  async exists(obj: StoredObject): Promise<boolean> {
    return await stat(obj.key).then((s) => s.isFile(), () => false);
  }

  async link(obj: StoredObject, opts: LinkOptions = {}): Promise<string> {
    const rel = path.relative(RUNS_ROOT, obj.key).replaceAll("\\", "/");
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Only files under runs/ can be linked.");
    const token = signToken({ p: rel, ...(opts.downloadName ? { d: opts.downloadName } : {}) }, opts.ttlSeconds ?? DEFAULT_TTL);
    return `/api/media/${token}`;
  }
}

class R2Storage implements Storage {
  readonly backend = "r2" as const;
  private client: S3Client;

  constructor(private bucket: string, accountId: string, accessKeyId: string, secretAccessKey: string) {
    this.client = new S3Client({
      region: "auto",
      endpoint: r2Endpoint(accountId),
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  async putFile(key: string, localPath: string, contentType: string): Promise<StoredObject> {
    const { size } = await stat(localPath);
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: createReadStream(localPath), ContentLength: size, ContentType: contentType,
    }));
    return { backend: "r2", key };
  }

  async exists(obj: StoredObject): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: obj.key }));
      return true;
    } catch {
      return false;
    }
  }

  async link(obj: StoredObject, opts: LinkOptions = {}): Promise<string> {
    return await getSignedUrl(this.client, new GetObjectCommand({
      Bucket: this.bucket,
      Key: obj.key,
      ResponseContentDisposition: opts.downloadName ? `attachment; filename="${opts.downloadName}"` : "inline",
      ResponseContentType: "video/mp4",
    }), { expiresIn: opts.ttlSeconds ?? DEFAULT_TTL });
  }
}

/**
 * The bucket's S3 address. Buckets made with a jurisdiction (US, EU, FedRAMP; shown next to
 * the bucket name in Cloudflare) answer only at <account>.<jurisdiction>.r2.cloudflarestorage.com:
 * set R2_JURISDICTION=us / eu / fedramp for them, or the default address returns Access Denied.
 */
export function r2Endpoint(accountId: string, jurisdiction = process.env.R2_JURISDICTION): string {
  const j = (jurisdiction ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
  return `https://${accountId}.${j ? `${j}.` : ""}r2.cloudflarestorage.com`;
}

export function r2Configured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET);
}

let local: LocalStorage | null = null;
let r2: R2Storage | null = null;

/** Storage for new uploads: R2 when configured, else local disk. */
export function storage(): Storage {
  if (r2Configured()) {
    r2 ??= new R2Storage(process.env.R2_BUCKET!, process.env.R2_ACCOUNT_ID!, process.env.R2_ACCESS_KEY_ID!, process.env.R2_SECRET_ACCESS_KEY!);
    return r2;
  }
  return (local ??= new LocalStorage());
}

/** The backend an object was stored with (an R2 object stays reachable only while R2 is configured). */
export function storageFor(obj: StoredObject): Storage {
  if (obj.backend === "r2") {
    if (!r2Configured()) throw new Error("This video is stored in R2, but R2 is not configured.");
    return storage();
  }
  return (local ??= new LocalStorage());
}

export function parseStoredObject(value: string | undefined | null): StoredObject | null {
  if (!value) return null;
  try {
    const o = JSON.parse(value) as StoredObject;
    return o && (o.backend === "local" || o.backend === "r2") && typeof o.key === "string" ? o : null;
  } catch {
    return null;
  }
}
