import { NextResponse } from "next/server";
import QRCode from "qrcode";
import { allowanceFor } from "../../../../../services/auth/access";
import { creditMarkup, usdToInrRate } from "../../../../../services/llm/usage";
import { ledgerOf } from "../../../../../services/billing/credits";
import { listPacks, listPayments, upiConfig, upiLink } from "../../../../../services/billing/upi";
import { errorResponse } from "../_lib/errors";
import { requireViewer } from "../_lib/viewer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The signed-in user's credits: balance, packs, their UPI orders (with QR) and history. */
export async function GET(req: Request) {
  try {
    const viewer = await requireViewer(req);
    const cfg = upiConfig();
    const [allowance, packs, payments, ledger] = await Promise.all([
      allowanceFor(viewer), listPacks(), listPayments(viewer.userId), ledgerOf(viewer.userId),
    ]);
    const withQr = await Promise.all(payments.map(async (p) => {
      if (!cfg || p.status !== "awaiting_utr") return { ...p, upi: null };
      const link = upiLink(cfg, p.amountPaise, p.refCode);
      return { ...p, upi: { link, qr: await QRCode.toDataURL(link, { margin: 1, width: 240 }) } };
    }));
    return NextResponse.json({
      balance: allowance.credits,
      allowance,
      packs,
      payments: withQr,
      ledger,
      upi: cfg ? { payee: cfg.payee, vpa: cfg.vpa } : null,
      pricing: { usdToInr: usdToInrRate(), markup: creditMarkup() },
    });
  } catch (error) {
    return errorResponse(error, "Credits");
  }
}
