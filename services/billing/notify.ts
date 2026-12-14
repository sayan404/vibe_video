import { adminEmails } from "../auth/access.js";
import { appUrl, providerFor, type EmailMessage } from "../delivery/email.js";
import { rupees, type Payment } from "./upi.js";

/**
 * Payment emails, best effort (a failed email never fails the payment):
 * - to admins when a user submits a UTR (someone has to check the bank app);
 * - to the user when their credits are added or the payment is rejected.
 */

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

async function send(msg: EmailMessage, id: string): Promise<void> {
  try {
    await providerFor(msg.to).send(msg, id);
  } catch (e) {
    console.warn(`[payments] email ${id} not sent:`, e instanceof Error ? e.message : e);
  }
}

export async function emailAdminsPaymentSubmitted(p: Payment, userEmail: string): Promise<void> {
  const link = `${appUrl()}/admin/payments`;
  const line = `${userEmail} paid ₹${rupees(p.amountPaise)} for ${p.packName} (${p.credits} credits). Ref ${p.refCode}, UTR ${p.utr}.`;
  for (const to of adminEmails()) {
    await send({
      to,
      subject: `UPI payment to check: ₹${rupees(p.amountPaise)} (${p.refCode})`,
      text: `${line}\n\nCheck your bank app for exactly ₹${rupees(p.amountPaise)}, then approve or reject:\n${link}\n`,
      html: `<p>${esc(line)}</p><p>Check your bank app for exactly <b>₹${rupees(p.amountPaise)}</b>, then approve or reject:</p>` +
        `<p><a href="${link}">Open payments</a></p>`,
    }, `payment-submitted-${p.paymentId}-${to.replace(/[^a-z0-9]/gi, "_")}`);
  }
}

export async function emailUserPaymentReviewed(p: Payment, to: string): Promise<void> {
  const approved = p.status === "approved";
  const link = `${appUrl()}/credits`;
  const text = approved
    ? `${p.credits} credits were added to your Vibe Video account for your ₹${rupees(p.amountPaise)} UPI payment (${p.refCode}).`
    : `We could not match your UPI payment for ${p.refCode} (₹${rupees(p.amountPaise)}, UTR ${p.utr ?? "-"}).` +
      `${p.note ? ` Note: ${p.note}.` : ""} Reply to this email if you were charged.`;
  await send({
    to,
    subject: approved ? `${p.credits} credits added` : `Payment ${p.refCode} not confirmed`,
    text: `${text}\n\n${link}\n`,
    html: `<p>${esc(text)}</p><p><a href="${link}">Your credits</a></p>`,
  }, `payment-${p.status}-${p.paymentId}`);
}
