import type { BetterAuthOptions } from "better-auth";

import { getPool } from "../db/pool.js";

/**
 * Login (milestone 8): Better Auth with Google sign-in only. The tables (users,
 * sessions, accounts, verifications) are created by migration 5; these options map
 * Better Auth's models onto them, with snake_case columns like the rest of the schema.
 *
 * Settings: BETTER_AUTH_SECRET (32+ random characters), BETTER_AUTH_URL (the app's
 * public URL), GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (Google Cloud Console, OAuth
 * client of type "Web application", redirect URI <BETTER_AUTH_URL>/api/auth/callback/google).
 */
export function authOptions(database: BetterAuthOptions["database"] = getPool()): BetterAuthOptions {
  return {
    appName: "Vibe Video",
    database,
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: process.env.BETTER_AUTH_URL || process.env.VV_APP_URL || "http://localhost:3000",
    emailAndPassword: { enabled: false },
    socialProviders: {
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID ?? "",
        clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
        prompt: "select_account",
      },
    },
    session: {
      modelName: "sessions",
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      fields: {
        expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at",
        ipAddress: "ip_address", userAgent: "user_agent", userId: "user_id",
      },
    },
    user: {
      modelName: "users",
      fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
    },
    account: {
      modelName: "accounts",
      fields: {
        accountId: "account_id", providerId: "provider_id", userId: "user_id", accessToken: "access_token",
        refreshToken: "refresh_token", idToken: "id_token", accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at", createdAt: "created_at", updatedAt: "updated_at",
      },
    },
    verification: {
      modelName: "verifications",
      fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
    },
  };
}

/** True when Google sign-in can work (shown on the login page otherwise). */
export function googleConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}
