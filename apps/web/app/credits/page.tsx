import { CreditsView } from "../components/CreditsClient";
import { pageViewer } from "../api/_lib/viewer";

export const dynamic = "force-dynamic";

export default async function CreditsPage() {
  await pageViewer("/credits");
  return (
    <div style={{ maxWidth: 1000, margin: "0 auto", padding: "40px 32px", display: "grid", gap: 24 }}>
      <h1 style={{ margin: 0, fontSize: "2rem" }}>Credits</h1>
      <CreditsView />
    </div>
  );
}
