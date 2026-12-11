import { readyAuth } from "../../../lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Better Auth: Google sign-in, callback, session and sign-out endpoints.
export async function GET(req: Request) {
  return (await readyAuth()).handler(req);
}

export async function POST(req: Request) {
  return (await readyAuth()).handler(req);
}
