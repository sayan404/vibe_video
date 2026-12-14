import { NextResponse } from "next/server";
import { z } from "zod";
import { createOrder } from "../../../../../../services/billing/upi";
import { errorResponse } from "../../_lib/errors";
import { requireViewer } from "../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ packId: z.string().min(1).max(40) });

/** Starts a UPI order for a pack (the price always comes from the database). */
export async function POST(req: Request) {
  try {
    const viewer = await requireViewer(req);
    const { packId } = Body.parse(await req.json().catch(() => ({})));
    return NextResponse.json({ payment: await createOrder(viewer.userId, packId) });
  } catch (error) {
    return errorResponse(error, "Create UPI order");
  }
}
