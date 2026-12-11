import { redirect } from "next/navigation";
import { googleConfigured } from "../../../../services/auth/options";
import { getViewer } from "../api/_lib/viewer";
import { GoogleSignInButton } from "../components/AuthButtons";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  const viewer = await getViewer().catch(() => null);
  if (viewer) redirect(next && next.startsWith("/") && !next.startsWith("//") ? next : "/studio");
  return (
    <div style={{ maxWidth: 480, margin: "120px auto", padding: "0 24px", textAlign: "center", display: "grid", gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: "2.2rem" }}>Sign in to Vibe Video</h1>
      <p style={{ color: "var(--text-secondary)", margin: 0 }}>
        Make school explainer videos for Mathematics and Physics. Your first videos are free.
      </p>
      {error && <div style={{ color: "#f87171", fontSize: 14 }}>Sign-in did not complete. Please try again.</div>}
      {googleConfigured()
        ? <GoogleSignInButton next={next} />
        : <div style={{ color: "#fbbf24", fontSize: 14 }}>Google sign-in is not set up yet (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).</div>}
    </div>
  );
}
