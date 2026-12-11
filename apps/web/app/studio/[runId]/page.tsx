import { StudioRunView } from "../../components/StudioClient";
import { pageViewer } from "../../api/_lib/viewer";

export const dynamic = "force-dynamic";

export default async function StudioRunPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  await pageViewer(`/studio/${runId}`);
  return (
    <div style={{ maxWidth: 1100, margin: "0 auto", padding: "40px 32px", display: "grid", gap: 24 }}>
      <a href="/studio" className="brand back-link"
        style={{ fontSize: 14, textDecoration: "none", color: "var(--text-secondary)", fontWeight: 700 }}>
        ← All videos
      </a>
      <StudioRunView runId={runId} />
    </div>
  );
}
