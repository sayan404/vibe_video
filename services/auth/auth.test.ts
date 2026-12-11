import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { adminEmails, mayAccess, viewerFrom, type Viewer } from "./access.js";
import { authOptions, googleConfigured } from "./options.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const alice: Viewer = { userId: "u1", email: "alice@example.com", name: "Alice", image: null, isAdmin: false };
const admin: Viewer = { ...alice, userId: "u9", email: "boss@example.com", isAdmin: true };

describe("who may open a run", () => {
  it("lets the owner in and keeps everyone else out", () => {
    assert.equal(mayAccess(alice, "u1"), true);
    assert.equal(mayAccess(alice, "u2"), false);
    assert.equal(mayAccess(alice, null), false, "runs made before login are for admins");
    assert.equal(mayAccess(alice, undefined), false, "no such run");
  });

  it("lets admins see every run, including runs without an owner", () => {
    assert.equal(mayAccess(admin, "u1"), true);
    assert.equal(mayAccess(admin, null), true);
    assert.equal(mayAccess(admin, undefined), false);
  });

  it("reads admin emails case-insensitively from VV_ADMIN_EMAILS", () => {
    assert.deepEqual([...adminEmails({ VV_ADMIN_EMAILS: " Boss@Example.com, ops@example.com " })], ["boss@example.com", "ops@example.com"]);
    const saved = process.env.VV_ADMIN_EMAILS;
    process.env.VV_ADMIN_EMAILS = "BOSS@example.com";
    assert.equal(viewerFrom({ id: "u9", email: "boss@example.com", name: "" }).isAdmin, true);
    assert.equal(viewerFrom({ id: "u1", email: "alice@example.com", name: "Alice" }).isAdmin, false);
    assert.equal(viewerFrom({ id: "u1", email: "alice@example.com", name: "" }).name, "alice@example.com");
    if (saved === undefined) delete process.env.VV_ADMIN_EMAILS;
    else process.env.VV_ADMIN_EMAILS = saved;
  });
});

describe("login settings", () => {
  it("offers Google sign-in only, with our table names", () => {
    const o = authOptions({} as never);
    assert.equal(o.emailAndPassword?.enabled, false);
    assert.deepEqual(Object.keys(o.socialProviders ?? {}), ["google"]);
    assert.equal(o.user?.modelName, "users");
    assert.equal(o.session?.modelName, "sessions");
    assert.equal(googleConfigured({ GOOGLE_CLIENT_ID: "x" }), false);
    assert.equal(googleConfigured({ GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "y" }), true);
  });

  it("migration 5 creates exactly the tables Better Auth expects", { skip: !process.env.DATABASE_URL && !existsSync(path.join(repoRoot, "apps", "web", ".env")) }, async () => {
    const envFile = path.join(repoRoot, "apps", "web", ".env");
    if (!process.env.DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);
    const { migrate } = await import("../db/migrations.js");
    const { getMigrations } = await import("better-auth/db/migration");
    const { closePool } = await import("../db/pool.js");
    try {
      await migrate();
      const plan = await getMigrations(authOptions(), { throwOnUnsafe: false });
      assert.deepEqual(plan.toBeCreated.map((t) => t.table), []);
      assert.deepEqual(plan.toBeAdded.map((t) => `${t.table}: ${Object.keys(t.fields).join(",")}`), []);
    } finally {
      await closePool();
    }
  });
});
