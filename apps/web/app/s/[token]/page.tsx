import { openShareLink } from "../../../../../services/delivery/videos";

export const dynamic = "force-dynamic";

const SUBJECT: Record<string, string> = { math: "Mathematics", physics: "Physics" };

/** Public, revocable share page: the video only (no login, no other run details). */
export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const shared = await openShareLink(token).catch(() => null);
  if (!shared) {
    return (
      <div style={{ maxWidth: 720, margin: "80px auto", padding: "0 24px", textAlign: "center", color: "var(--text-secondary)" }}>
        <h1 style={{ color: "#fff" }}>This link is not available</h1>
        <p>It may have been turned off by the person who shared it.</p>
      </div>
    );
  }
  const c = shared.curriculum;
  return (
    <div style={{ maxWidth: 1000, margin: "40px auto", padding: "0 24px", display: "grid", gap: 16 }}>
      {c?.board && (
        <div style={{ fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
          {c.board} Class {c.classLevel} · {SUBJECT[c.subject ?? ""] ?? c.subject}
        </div>
      )}
      <h1 style={{ margin: 0, fontSize: "2rem" }}>{shared.title}</h1>
      <video controls playsInline style={{ width: "100%", borderRadius: 16, background: "#000" }} src={shared.playUrl} />
      <div style={{ color: "var(--text-secondary)", fontSize: 13 }}>Made with Vibe Video</div>
    </div>
  );
}
