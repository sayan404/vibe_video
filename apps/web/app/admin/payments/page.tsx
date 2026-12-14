import { AdminPaymentsView } from "../../components/CreditsClient";
import { pageAdmin } from "../../api/_lib/viewer";

export const dynamic = "force-dynamic";

export default async function AdminPaymentsPage() {
  await pageAdmin("/admin/payments");
  return (
    <div style={{ maxWidth: 1000, margin: "0 auto", padding: "40px 32px", display: "grid", gap: 24 }}>
      <h1 style={{ margin: 0, fontSize: "2rem" }}>UPI payments</h1>
      <AdminPaymentsView />
    </div>
  );
}
