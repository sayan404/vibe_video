import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import nodemailer from "nodemailer";

import { RUNS_ROOT } from "./storage.js";

/**
 * Email senders behind one interface:
 * - smtp: Gmail SMTP (smtp.gmail.com:465) with SMTP_USER + SMTP_APP_PASSWORD (an app
 *   password from Google 2-Step Verification). Other SMTP hosts via SMTP_HOST / SMTP_PORT.
 * - file: writes each email as an .eml file to runs/_outbox/ (no recipient yet, or no
 *   SMTP configured). Open one in any mail client to see exactly what would be sent.
 * Moving to Resend / SES later means another implementation of EmailProvider.
 */

export interface EmailMessage {
  to: string | null;
  subject: string;
  text: string;
  html: string;
}

export interface EmailProvider {
  readonly name: "smtp" | "file";
  /** Returns where it went (message id or file path). */
  send(msg: EmailMessage, id: string): Promise<string>;
}

function fromAddress(): string {
  const user = process.env.SMTP_FROM || process.env.SMTP_USER || "vibe-video@localhost";
  return `"Vibe Video" <${user}>`;
}

export function smtpConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SMTP_USER && env.SMTP_APP_PASSWORD);
}

class SmtpProvider implements EmailProvider {
  readonly name = "smtp" as const;
  private transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: Number(process.env.SMTP_PORT) || 465,
    secure: (Number(process.env.SMTP_PORT) || 465) === 465,
    auth: { user: process.env.SMTP_USER!, pass: process.env.SMTP_APP_PASSWORD! },
  });

  async send(msg: EmailMessage): Promise<string> {
    if (!msg.to) throw new Error("No recipient.");
    const info = await this.transport.sendMail({
      from: fromAddress(), replyTo: process.env.SMTP_USER, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html,
    });
    return String(info.messageId ?? "sent");
  }
}

export const OUTBOX_DIR = path.join(RUNS_ROOT, "_outbox");

class FileProvider implements EmailProvider {
  readonly name = "file" as const;
  private transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });

  async send(msg: EmailMessage, id: string): Promise<string> {
    const info = await this.transport.sendMail({
      from: fromAddress(), to: msg.to ?? "owner-not-set@localhost", subject: msg.subject, text: msg.text, html: msg.html,
    });
    await mkdir(OUTBOX_DIR, { recursive: true });
    const file = path.join(OUTBOX_DIR, `${id}.eml`);
    await writeFile(file, info.message as Buffer);
    return file;
  }
}

let smtp: SmtpProvider | null = null;
const file = new FileProvider();

/**
 * Real email only when there is a recipient (the run owner's address, from login) and
 * SMTP is configured; otherwise the file provider.
 */
export function providerFor(recipient: string | null): EmailProvider {
  if (recipient && smtpConfigured() && process.env.VV_EMAIL !== "file") return (smtp ??= new SmtpProvider());
  return file;
}

// ---- messages -------------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function appUrl(): string {
  return (process.env.VV_APP_URL || "http://localhost:3000").replace(/\/+$/, "");
}

export interface VideoMailInfo {
  kind: "video_ready" | "video_failed";
  runId: string;
  title: string;
  seconds?: number;
  error?: string;
  /** A refinement (round > 0) rather than the first video. */
  round?: number;
}

export function videoEmail(info: VideoMailInfo, to: string | null): EmailMessage {
  const link = `${appUrl()}/studio/${info.runId}`;
  const changed = (info.round ?? 0) > 0;
  if (info.kind === "video_ready") {
    const subject = changed ? `Your updated video is ready: ${info.title}` : `Your video is ready: ${info.title}`;
    const length = info.seconds ? ` (${Math.round(info.seconds)} s)` : "";
    const text = `${subject}${length}.\n\nWatch it here: ${link}\n\n- Vibe Video`;
    const html = `<p><b>${esc(subject)}</b>${esc(length)}.</p><p><a href="${esc(link)}">Watch it here</a></p><p style="color:#888">Vibe Video</p>`;
    return { to, subject, text, html };
  }
  const subject = `We couldn't finish your video: ${info.title}`;
  const reason = info.error ? `\n\nWhat went wrong: ${info.error.split("\n")[0]!.slice(0, 200)}` : "";
  const text = `${subject}.${reason}\n\nSee what was built and try again: ${link}\n\n- Vibe Video`;
  const html = `<p><b>${esc(subject)}</b>.</p>${reason ? `<p>${esc(reason.trim())}</p>` : ""}<p><a href="${esc(link)}">See what was built</a></p><p style="color:#888">Vibe Video</p>`;
  return { to, subject, text, html };
}
