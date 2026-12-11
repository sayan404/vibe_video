import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { authOptions } from "../../../../services/auth/options";
import { ensureMigrated } from "../../../../services/db/migrations";

/** Created on first use (not at import), so building the app needs no database or secrets. */
function create() {
  return betterAuth({ ...authOptions(), plugins: [nextCookies()] });
}

type Auth = ReturnType<typeof create>;

/** The auth instance, once its tables exist. */
export async function readyAuth(): Promise<Auth> {
  await ensureMigrated();
  return getAuth();
}

export function getAuth(): Auth {
  const g = globalThis as { __vvAuth?: Auth };
  return (g.__vvAuth ??= create());
}
