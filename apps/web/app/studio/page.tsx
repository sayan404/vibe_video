import { StudioCreateForm, StudioRunsList } from "../components/StudioClient";
import { pageViewer } from "../api/_lib/viewer";

export const dynamic = "force-dynamic";

export default async function StudioPage() {
  await pageViewer("/studio");
  return (
    <div style={{ maxWidth: 1000, margin: "0 auto", padding: "40px 32px", display: "grid", gap: 32 }}>
      <section className="glass" style={{ borderRadius: 24, padding: 32, display: "grid", gap: 20 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: "2rem" }}>New video</h1>
          <p style={{ color: "var(--text-secondary)", margin: "8px 0 0" }}>
            Describe the lesson. You get a scene-by-scene plan to edit and approve; then each scene is built,
            checked and joined into the video.
          </p>
        </div>
        <StudioCreateForm />
      </section>
      <section style={{ display: "grid", gap: 14 }}>
        <h2 style={{ margin: 0, fontSize: "1.3rem" }}>Your videos</h2>
        <StudioRunsList />
      </section>
    </div>
  );
}
