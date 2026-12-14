import { NextResponse } from "next/server";
import { adminListPayments } from "../../../../../../services/billing/upi";
import { errorResponse } from "../../_lib/errors";
import { requireAdmin } from "../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Admins: UPI orders to check (?filter=all for every order). */
export async function GET(req: Request) {
  try {
    await requireAdmin(req);
    const all = new URL(req.url).searchParams.get("filter") === "all";
    return NextResponse.json({ payments: await adminListPayments(all ? "all" : "open") });
  } catch (error) {
    return errorResponse(error, "Admin payments");
  }
}
