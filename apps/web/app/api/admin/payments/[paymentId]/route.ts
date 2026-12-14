import { NextResponse } from "next/server";
import { z } from "zod";
import { emailUserPaymentReviewed } from "../../../../../../../services/billing/notify";
import { reviewPayment } from "../../../../../../../services/billing/upi";
import { errorResponse } from "../../../_lib/errors";
import { requireAdmin } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ action: z.enum(["approve", "reject"]), note: z.string().max(500).optional() });

/** Admins: approve (credits added once) or reject a UPI order; the user gets an email. */
export async function POST(req: Request, { params }: { params: Promise<{ paymentId: string }> }) {
  try {
    const admin = await requireAdmin(req);
    const { paymentId } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return NextResponse.json({ error: "Order not found." }, { status: 404 });
    const { action, note } = Body.parse(await req.json().catch(() => ({})));
    const payment = await reviewPayment(paymentId, action, admin.email, note);
    await emailUserPaymentReviewed(payment, payment.email);
    return NextResponse.json({ payment });
  } catch (error) {
    return errorResponse(error, "Review payment");
  }
}
