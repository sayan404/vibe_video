"use client";

import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";

/** Credits page (users) and the UPI payments page (admins). */

const C = { border: "#222", soft: "#a1a1a1", ok: "#22c55e", warn: "#f59e0b", bad: "#ef4444", run: "#a855f7" };
const card: CSSProperties = { borderRadius: 20, padding: 24 };
const input: CSSProperties = {
  width: "100%", padding: "10px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: "#050505", color: "#eee", fontSize: 14,
};
const label: CSSProperties = { fontSize: 12, fontWeight: 700, color: C.soft, textTransform: "uppercase", letterSpacing: "0.08em" };

function Button(props: { onClick?: () => void; children: ReactNode; kind?: "primary" | "ghost" | "danger"; disabled?: boolean }) {
  const kind = props.kind ?? "ghost";
  return (
    <button type="button" onClick={props.onClick} disabled={props.disabled} style={{
      padding: "10px 18px", borderRadius: 12, fontWeight: 700, fontSize: 14, cursor: props.disabled ? "not-allowed" : "pointer",
      opacity: props.disabled ? 0.5 : 1, border: `1px solid ${kind === "danger" ? "#4a1d1d" : C.border}`,
      background: kind === "primary" ? "#fff" : "rgba(255,255,255,0.03)", color: kind === "primary" ? "#000" : kind === "danger" ? "#f87171" : "#eee",
    }}>{props.children}</button>
  );
}

async function call(url: string, body?: unknown): Promise<any> {
  const res = await fetch(url, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

const STATUS: Record<string, [string, string]> = {
  awaiting_utr: ["Waiting for payment", C.warn],
  submitted: ["Checking your payment", C.run],
  approved: ["Credits added", C.ok],
  rejected: ["Not confirmed", C.bad],
  expired: ["Expired", C.soft],
};

function Status({ status }: { status: string }) {
  const [text, color] = STATUS[status] ?? [status, C.soft];
  return <span style={{ fontSize: 12, fontWeight: 700, color, border: `1px solid ${color}55`, borderRadius: 999, padding: "3px 10px", whiteSpace: "nowrap" }}>{text}</span>;
}

const KIND: Record<string, string> = {
  purchase: "Bought", hold: "Held for a video", release: "Hold returned", charge: "Charged", admin: "Adjustment",
};

// ---- user ---------------------------------------------------------------------------------

interface Pack { packId: string; name: string; pricePaise: number; credits: number }
interface Payment {
  paymentId: string; packName: string; credits: number; amountPaise: number; refCode: string; utr: string | null;
  status: string; createdAt: string; note: string | null; email?: string; upi?: { link: string; qr: string } | null;
}
interface CreditsData {
  balance: number;
  allowance: { unlimited: boolean; videosUsed: number; videosAllowed: number };
  packs: Pack[];
  payments: Payment[];
  ledger: Array<{ at: string; delta: number; kind: string; runId: string | null; title: string | null; note: string | null }>;
  upi: { payee: string; vpa: string } | null;
  pricing: { usdToInr: number; markup: number };
}

export function CreditsView() {
  const [data, setData] = useState<CreditsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [utr, setUtr] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      setData(await call("/api/credits"));
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(null);
    }
  };

  if (!data) return <div style={{ color: error ? C.bad : C.soft }}>{error ?? "Loading..."}</div>;
  const open = data.payments.filter((p) => p.status === "awaiting_utr");
  const freeLeft = Math.max(0, data.allowance.videosAllowed - data.allowance.videosUsed);
  const perVideo = Math.round(0.6 * data.pricing.usdToInr * data.pricing.markup / 10) * 10;

  return (
    <div style={{ display: "grid", gap: 24 }}>
      <section className="glass" style={{ ...card, display: "flex", justifyContent: "space-between", gap: 24, flexWrap: "wrap", alignItems: "center" }}>
        <div>
          <div style={label}>Your credits</div>
          <div className="brand" style={{ fontSize: "2.6rem", fontWeight: 800 }}>{data.balance.toLocaleString()}</div>
          <div style={{ color: C.soft, fontSize: 13 }}>
            1 credit = ₹1{!data.allowance.unlimited && <> · free videos left: {freeLeft} of {data.allowance.videosAllowed}</>}
          </div>
        </div>
        <div style={{ color: C.soft, fontSize: 13, maxWidth: 460, lineHeight: 1.6 }}>
          A video costs what its AI work really costs, times {data.pricing.markup}. A 1-minute video is usually about {perVideo} credits.
          When you approve a plan, a little more than the estimate is held; when the video is ready you pay the real cost and the rest
          comes back. If a video fails, everything comes back.
        </div>
      </section>

      {error && <div style={{ color: C.bad, fontSize: 14 }}>{error}</div>}

      {open.map((p) => (
        <section key={p.paymentId} className="glass" style={{ ...card, display: "grid", gap: 16, borderColor: `${C.warn}55` }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center" }}>
            <div className="brand" style={{ fontSize: "1.2rem", fontWeight: 800 }}>Pay {rupees(p.amountPaise)} for {p.packName} ({p.credits} credits)</div>
            <Status status={p.status} />
          </div>
          <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
            {p.upi && <img src={p.upi.qr} alt="UPI QR code" width={200} height={200} style={{ borderRadius: 12, background: "#fff" }} />}
            <div style={{ display: "grid", gap: 10, fontSize: 14, minWidth: 260, flex: 1 }}>
              <div>1. Scan the QR with any UPI app (GPay, PhonePe, Paytm, BHIM), or on your phone tap{" "}
                {p.upi ? <a href={p.upi.link} style={{ color: C.run, fontWeight: 700 }}>Open UPI app</a> : "the UPI link"}.</div>
              <div>2. Pay exactly <b>{rupees(p.amountPaise)}</b> to <b>{data.upi?.payee}</b> ({data.upi?.vpa}).
                The extra paise help us find your payment. Reference: <b>{p.refCode}</b>.</div>
              <div>3. Copy the 12-digit <b>UTR / UPI reference number</b> from the payment details in your app, and send it here:</div>
              <div style={{ display: "flex", gap: 10 }}>
                <input style={{ ...input, maxWidth: 260 }} inputMode="numeric" placeholder="e.g. 412345678901"
                  value={utr[p.paymentId] ?? ""} onChange={(e) => setUtr({ ...utr, [p.paymentId]: e.target.value })} />
                <Button kind="primary" disabled={!!busy || (utr[p.paymentId] ?? "").replace(/\D/g, "").length !== 12}
                  onClick={() => act(`utr-${p.paymentId}`, () => call(`/api/credits/orders/${p.paymentId}`, { utr: utr[p.paymentId] }))}>
                  {busy === `utr-${p.paymentId}` ? "Sending..." : "I have paid"}
                </Button>
              </div>
              <div style={{ color: C.soft, fontSize: 12 }}>We check payments by hand, usually within a few hours. Unpaid orders expire after a day.</div>
            </div>
          </div>
        </section>
      ))}

      <section style={{ display: "grid", gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: "1.3rem" }}>Buy credits</h2>
        {!data.upi && <div style={{ color: C.warn, fontSize: 14 }}>Payments are not set up yet. Please check back soon.</div>}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 14 }}>
          {data.packs.map((pk) => (
            <div key={pk.packId} className="glass" style={{ ...card, display: "grid", gap: 10 }}>
              <div style={label}>{pk.name}</div>
              <div className="brand" style={{ fontSize: "1.8rem", fontWeight: 800 }}>{pk.credits.toLocaleString()} credits</div>
              <div style={{ color: C.soft, fontSize: 14 }}>
                {rupees(pk.pricePaise)}{pk.credits > pk.pricePaise / 100 && <> · +{Math.round((pk.credits / (pk.pricePaise / 100) - 1) * 100)}% bonus</>}
              </div>
              <Button kind="primary" disabled={!data.upi || !!busy} onClick={() => act(`buy-${pk.packId}`, () => call("/api/credits/orders", { packId: pk.packId }))}>
                {busy === `buy-${pk.packId}` ? "Starting..." : "Pay with UPI"}
              </Button>
            </div>
          ))}
        </div>
      </section>

      {data.payments.some((p) => p.status !== "awaiting_utr") && (
        <section style={{ display: "grid", gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: "1.3rem" }}>Payments</h2>
          {data.payments.filter((p) => p.status !== "awaiting_utr").map((p) => (
            <div key={p.paymentId} className="glass" style={{ ...card, padding: 16, display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center" }}>
              <div style={{ fontSize: 14 }}>
                <b>{p.packName}</b> · {p.credits} credits · {rupees(p.amountPaise)} · {p.refCode}{p.utr ? ` · UTR ${p.utr}` : ""}
                <div style={{ color: C.soft, fontSize: 12, marginTop: 4 }}>{when(p.createdAt)}{p.note ? ` · ${p.note}` : ""}</div>
              </div>
              <Status status={p.status} />
            </div>
          ))}
        </section>
      )}

      {data.ledger.length > 0 && (
        <section style={{ display: "grid", gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: "1.3rem" }}>History</h2>
          <div className="glass" style={{ ...card, padding: 8 }}>
            {data.ledger.map((l, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderTop: i ? `1px solid ${C.border}` : "none", fontSize: 14 }}>
                <div>
                  {KIND[l.kind] ?? l.kind}
                  {l.runId ? <> · <a href={`/studio/${l.runId}`} style={{ color: C.soft }}>{l.title ?? "video"}</a></> : l.note ? <span style={{ color: C.soft }}> · {l.note}</span> : null}
                  <div style={{ color: C.soft, fontSize: 12 }}>{when(l.at)}</div>
                </div>
                <div style={{ fontWeight: 700, color: l.delta >= 0 ? C.ok : "#eee", whiteSpace: "nowrap" }}>{l.delta >= 0 ? "+" : ""}{l.delta}</div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// ---- admin --------------------------------------------------------------------------------

export function AdminPaymentsView() {
  const [payments, setPayments] = useState<Payment[] | null>(null);
  const [all, setAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      setPayments((await call(`/api/admin/payments${all ? "?filter=all" : ""}`)).payments);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }, [all]);
  useEffect(() => { void load(); }, [load]);

  const review = async (p: Payment, action: "approve" | "reject") => {
    if (action === "approve" && !confirm(`Approve ${rupees(p.amountPaise)} from ${p.email}? Only if you can see exactly this amount${p.utr ? ` with UTR ${p.utr}` : ""} in your bank app.`)) return;
    setBusy(p.paymentId);
    setError(null);
    try {
      await call(`/api/admin/payments/${p.paymentId}`, { action, note: notes[p.paymentId] || undefined });
      await load();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div style={{ color: C.soft, fontSize: 14 }}>
          Match each payment in your bank app by its exact amount (the paise are unique) and UTR, then approve. Approving adds the credits once.
        </div>
        <label style={{ fontSize: 14, color: C.soft, whiteSpace: "nowrap" }}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show all
        </label>
      </div>
      {error && <div style={{ color: C.bad, fontSize: 14 }}>{error}</div>}
      {!payments ? <div style={{ color: C.soft }}>Loading...</div> : payments.length === 0 ? <div style={{ color: C.soft }}>Nothing to check.</div> : payments.map((p) => (
        <div key={p.paymentId} className="glass" style={{ ...card, display: "grid", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center" }}>
            <div className="brand" style={{ fontSize: "1.3rem", fontWeight: 800 }}>{rupees(p.amountPaise)}</div>
            <Status status={p.status} />
          </div>
          <div style={{ fontSize: 14 }}>
            {p.email} · {p.packName} ({p.credits} credits) · ref <b>{p.refCode}</b> · UTR <b>{p.utr ?? "not sent yet"}</b>
            <div style={{ color: C.soft, fontSize: 12, marginTop: 4 }}>Ordered {when(p.createdAt)}{p.note ? ` · ${p.note}` : ""}</div>
          </div>
          {["awaiting_utr", "submitted", "expired"].includes(p.status) && (
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <input style={{ ...input, maxWidth: 320 }} placeholder="Note (optional, shown to the user)"
                value={notes[p.paymentId] ?? ""} onChange={(e) => setNotes({ ...notes, [p.paymentId]: e.target.value })} />
              <Button kind="primary" disabled={busy === p.paymentId} onClick={() => review(p, "approve")}>Approve</Button>
              <Button kind="danger" disabled={busy === p.paymentId} onClick={() => review(p, "reject")}>Reject</Button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
