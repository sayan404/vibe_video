import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { videoEmail } from "./email.js";
import { directDatabaseUrl } from "./live.js";
import { randomToken, signToken, verifyToken } from "./signing.js";
import { downloadFileName, parseStoredObject, r2Configured, r2Endpoint, RUNS_ROOT, storage } from "./storage.js";

process.env.VV_SIGNING_SECRET = "test-secret-0123456789abcdef";

describe("signed tokens", () => {
  it("round-trips a payload", () => {
    const t = signToken({ p: "a/b.mp4" }, 60);
    assert.equal(verifyToken<{ p: string }>(t)?.p, "a/b.mp4");
  });

  it("rejects tampered and expired tokens", () => {
    const t = signToken({ p: "a.mp4" }, 60);
    const [body, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ p: "../secret.mp4", exp: 9e9 })).toString("base64url");
    assert.equal(verifyToken(`${forged}.${sig}`), null);
    assert.equal(verifyToken(`${body}.x${sig!.slice(1)}`), null);
    assert.equal(verifyToken("garbage"), null);
    const old = signToken({ p: "a.mp4" }, 60, Date.now() - 120_000);
    assert.equal(verifyToken(old), null);
  });

  it("makes url-safe random ids", () => {
    const a = randomToken();
    assert.match(a, /^[A-Za-z0-9_-]{24}$/);
    assert.notEqual(a, randomToken());
  });
});

describe("storage", () => {
  it("uses local disk unless R2 is fully configured", () => {
    assert.equal(r2Configured({ R2_ACCOUNT_ID: "a", R2_ACCESS_KEY_ID: "b", R2_SECRET_ACCESS_KEY: "c" }), false);
    assert.equal(r2Configured({ R2_ACCOUNT_ID: "a", R2_ACCESS_KEY_ID: "b", R2_SECRET_ACCESS_KEY: "c", R2_BUCKET: "d" }), true);
  });

  it("adds the jurisdiction to the R2 address when one is set", () => {
    assert.equal(r2Endpoint("acc", ""), "https://acc.r2.cloudflarestorage.com");
    assert.equal(r2Endpoint("acc", "us"), "https://acc.us.r2.cloudflarestorage.com");
    assert.equal(r2Endpoint("acc", " EU "), "https://acc.eu.r2.cloudflarestorage.com");
  });

  it("signs local links to files under runs/ only", async () => {
    const local = storage();
    if (local.backend !== "local") return; // R2 configured in this environment
    const file = path.join(RUNS_ROOT, "x", "deliveries", "r0", "final.mp4");
    const url = await local.link({ backend: "local", key: file }, { downloadName: "Fractions.mp4" });
    const payload = verifyToken<{ p: string; d: string }>(url.replace("/api/media/", ""));
    assert.equal(payload?.p, "x/deliveries/r0/final.mp4");
    assert.equal(payload?.d, "Fractions.mp4");
    await assert.rejects(local.link({ backend: "local", key: path.resolve(RUNS_ROOT, "..", "package.json") }));
  });

  it("makes safe download names and parses stored objects", () => {
    assert.equal(downloadFileName('Adding "unlike" fractions: part 1/2'), "Adding_unlike_fractions_part_12.mp4");
    assert.equal(downloadFileName("???"), "video.mp4");
    assert.deepEqual(parseStoredObject('{"backend":"r2","key":"videos/a/r0.mp4"}'), { backend: "r2", key: "videos/a/r0.mp4" });
    assert.equal(parseStoredObject("{bad"), null);
    assert.equal(parseStoredObject('{"backend":"ftp","key":"x"}'), null);
  });
});

describe("live updates", () => {
  it("uses the direct (non-pooled) Neon host for LISTEN", () => {
    assert.equal(
      directDatabaseUrl({ DATABASE_URL: "postgresql://u:p@ep-cool-123-pooler.ap-southeast-1.aws.neon.tech/db?sslmode=require" }),
      "postgresql://u:p@ep-cool-123.ap-southeast-1.aws.neon.tech/db?sslmode=require"
    );
    assert.equal(directDatabaseUrl({ DATABASE_URL: "postgres://localhost/db", DATABASE_URL_DIRECT: "postgres://direct/db" }), "postgres://direct/db");
    assert.equal(directDatabaseUrl({ DATABASE_URL: "postgres://localhost:5432/db" }), "postgres://localhost:5432/db");
  });
});

describe("emails", () => {
  it("writes ready and failed emails with a link to the run", () => {
    process.env.VV_APP_URL = "https://vibe.example/";
    const ready = videoEmail({ kind: "video_ready", runId: "r1", title: "Fractions <b>", seconds: 61.4 }, "a@b.c");
    assert.match(ready.subject, /ready: Fractions <b>/);
    assert.match(ready.text, /https:\/\/vibe\.example\/studio\/r1/);
    assert.match(ready.html, /Fractions &lt;b&gt;/);
    assert.match(ready.text, /61 s/);
    const updated = videoEmail({ kind: "video_ready", runId: "r1", title: "T", round: 1 }, null);
    assert.match(updated.subject, /updated video/);
    const failed = videoEmail({ kind: "video_failed", runId: "r1", title: "T", error: "Budget too low\nstack" }, null);
    assert.match(failed.subject, /couldn't finish/);
    assert.match(failed.text, /Budget too low/);
    assert.doesNotMatch(failed.text, /stack/);
  });
});
