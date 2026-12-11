"use client";

import { useState } from "react";
import { authClient } from "../lib/auth-client";

/** Only same-site paths, so a crafted ?next= can't send people elsewhere. */
function safeNext(next: string | undefined): string {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/studio";
}

export function GoogleSignInButton({ next }: { next?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div style={{ display: "grid", gap: 10, justifyItems: "center" }}>
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          const res = await authClient.signIn.social({ provider: "google", callbackURL: safeNext(next), errorCallbackURL: "/login?error=1" });
          if (res?.error) {
            setError(res.error.message ?? "Sign-in failed.");
            setBusy(false);
          }
        }}
        style={{
          display: "flex", alignItems: "center", gap: 12, padding: "14px 24px", borderRadius: 14, border: "1px solid #333",
          background: "#fff", color: "#111", fontSize: 16, fontWeight: 700, cursor: busy ? "wait" : "pointer",
        }}
      >
        <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
          <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
          <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
          <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
          <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
        </svg>
        {busy ? "Opening Google..." : "Continue with Google"}
      </button>
      {error && <div style={{ color: "#f87171", fontSize: 14 }}>{error}</div>}
    </div>
  );
}

export function SignOutButton() {
  return (
    <button
      onClick={async () => {
        await authClient.signOut();
        window.location.href = "/";
      }}
      style={{ background: "none", border: "1px solid #333", color: "#aaa", borderRadius: 10, padding: "6px 12px", fontSize: 13, cursor: "pointer" }}
    >
      Sign out
    </button>
  );
}
