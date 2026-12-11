import { existsSync } from "node:fs";
import path from "node:path";

import { getPool } from "../db/pool.js";
import { mergeArtifacts } from "../orchestrator/store.js";
import { randomToken } from "./signing.js";
import {
  downloadFileName, parseStoredObject, RUNS_ROOT, storage, storageFor, type StoredObject,
} from "./storage.js";

/**
 * Delivered videos (one per delivery round) and the links to them: short-lived signed
 * play / download links for the app, and revocable public share pages.
 */

function localFinal(runId: string, round: number): string {
  return path.join(RUNS_ROOT, runId, "deliveries", `r${round}`, "final.mp4");
}

async function artifacts(runId: string): Promise<Record<string, string | undefined>> {
  const { rows } = await getPool().query<{ artifacts: Record<string, string | undefined> }>(
    "SELECT artifacts FROM runs WHERE run_id = $1", [runId]
  );
  return rows[0]?.artifacts ?? {};
}

function objectMap(a: Record<string, string | undefined>): Record<string, StoredObject> {
  try {
    return a.videoObjects ? (JSON.parse(a.videoObjects) as Record<string, StoredObject>) : {};
  } catch {
    return {};
  }
}

/** Stores a round's final video (uploads it when R2 is configured) and records where. */
export async function publishVideo(runId: string, round: number, localPath: string): Promise<StoredObject> {
  const obj = await storage().putFile(`videos/${runId}/r${round}.mp4`, localPath, "video/mp4");
  const map = objectMap(await artifacts(runId));
  map[String(round)] = obj;
  await mergeArtifacts(runId, { videoObjects: JSON.stringify(map), videoObject: JSON.stringify(obj) });
  return obj;
}

/** The stored video of a round (default: the latest), or null if there is none. */
export async function videoObjectFor(runId: string, round?: number): Promise<StoredObject | null> {
  const a = await artifacts(runId);
  if (round === undefined) {
    const latest = parseStoredObject(a.videoObject);
    if (latest) return latest;
    const rounds = Object.keys(objectMap(a)).map(Number);
    round = rounds.length ? Math.max(...rounds) : 0;
  }
  const obj = objectMap(a)[String(round)];
  if (obj) return obj;
  const local = localFinal(runId, round);
  return existsSync(local) ? { backend: "local", key: local } : null;
}

export interface VideoLinks {
  play: string;
  download: string;
  expiresAt: string;
}

export async function videoLinks(runId: string, title: string, round?: number, ttlSeconds = 60 * 60): Promise<VideoLinks | null> {
  const obj = await videoObjectFor(runId, round);
  if (!obj) return null;
  const s = storageFor(obj);
  return {
    play: await s.link(obj, { ttlSeconds }),
    download: await s.link(obj, { ttlSeconds, downloadName: downloadFileName(title) }),
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
  };
}

/** Latest delivered round (the number of the last successful assemble), or null. */
export async function latestRound(runId: string): Promise<number | null> {
  const { rows } = await getPool().query<{ r: number | null }>(
    `SELECT max(substring(node_id from 'assemble\\.r(\\d+)')::int) AS r FROM nodes
     WHERE run_id = $1 AND route = 'assemble' AND status = 'succeeded'`,
    [runId]
  );
  return rows[0]?.r ?? null;
}

// ---- share links ----------------------------------------------------------------------

export class NothingToShareError extends Error {
  constructor() {
    super("There is no finished video to share yet.");
    this.name = "NothingToShareError";
  }
}

export interface ShareLink {
  token: string;
  round: number;
  createdAt: string;
  views: number;
}

/** The run's active share link, creating one for the latest video if there is none. */
export async function createShareLink(runId: string): Promise<ShareLink> {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new NothingToShareError();
  const round = await latestRound(runId);
  if (round === null) throw new NothingToShareError();
  const existing = await activeShareLink(runId);
  if (existing && existing.round === round) return existing;
  // A newer version of the video replaces the old link.
  await revokeShareLinks(runId);
  const token = randomToken();
  const { rows } = await getPool().query<{ created_at: Date }>(
    "INSERT INTO share_links (token, run_id, round) VALUES ($1, $2, $3) RETURNING created_at",
    [token, runId, round]
  );
  return { token, round, createdAt: rows[0]!.created_at.toISOString(), views: 0 };
}

export async function activeShareLink(runId: string): Promise<ShareLink | null> {
  const { rows } = await getPool().query<{ token: string; round: number; created_at: Date; views: number }>(
    "SELECT token, round, created_at, views FROM share_links WHERE run_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [runId]
  );
  const r = rows[0];
  return r ? { token: r.token, round: r.round, createdAt: r.created_at.toISOString(), views: r.views } : null;
}

export async function revokeShareLinks(runId: string): Promise<number> {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return 0;
  const res = await getPool().query(
    "UPDATE share_links SET revoked_at = now() WHERE run_id = $1 AND revoked_at IS NULL", [runId]
  );
  return res.rowCount ?? 0;
}

export interface SharedVideo {
  runId: string;
  round: number;
  title: string;
  curriculum: { board?: string; classLevel?: number; subject?: string } | null;
  playUrl: string;
}

/** What a public share page shows; null for unknown or revoked links. Counts the view. */
export async function openShareLink(token: string): Promise<SharedVideo | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const { rows } = await getPool().query<{ run_id: string; round: number; title: string | null; curriculum: SharedVideo["curriculum"] }>(
    `UPDATE share_links s SET views = views + 1, last_viewed_at = now()
     FROM runs r
     WHERE s.token = $1 AND s.revoked_at IS NULL AND r.run_id = s.run_id
     RETURNING s.run_id, s.round,
       coalesce((SELECT plan->>'title' FROM plans p WHERE p.run_id = s.run_id ORDER BY version DESC LIMIT 1), r.brief->>'title') AS title,
       r.input->'curriculum' AS curriculum`,
    [token]
  );
  const r = rows[0];
  if (!r) return null;
  const links = await videoLinks(r.run_id, r.title ?? "video", r.round, 2 * 60 * 60);
  if (!links) return null;
  return { runId: r.run_id, round: r.round, title: r.title ?? "Video", curriculum: r.curriculum, playUrl: links.play };
}
