import type { ReactNode } from "react";
import { pageAdmin } from "../api/_lib/viewer";

export const dynamic = "force-dynamic";

/** The older phase pipeline: admins only (VV_ADMIN_EMAILS). */
export default async function AdminOnlyLayout({ children }: { children: ReactNode }) {
  await pageAdmin("/dashboard");
  return <>{children}</>;
}
