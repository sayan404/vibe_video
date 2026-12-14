import { NextResponse } from "next/server";
import { z } from "zod";
import { emailAdminsPaymentSubmitted } from "../../../../../../../services/billing/notify";
import { submitUtr } from "../../../../../../../services/billing/upi";
import { errorResponse } from "../../../_lib/errors";
import { requireViewer } from "../../../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({ utr: z.string().min(1).max(40) });

/** The user's UTR for one of their orders; admins get an email to check it. */
export async function POST(req: Request, { params }: { params: Promise<{ paymentId: string }> }) {
  try {
    const viewer = await requireViewer(req);
    const { paymentId } = await params;
    if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return NextResponse.json({ error: "Order not found." }, { status: 404 });
    const { utr } = Body.parse(await req.json().catch(() => ({})));
    const payment = await submitUtr(viewer.userId, paymentId, utr);
    await emailAdminsPaymentSubmitted(payment, viewer.email);
    return NextResponse.json({ payment });
  } catch (error) {
    return errorResponse(error, "Submit UTR");
  }
}
