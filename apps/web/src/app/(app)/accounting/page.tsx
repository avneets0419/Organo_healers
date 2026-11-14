import type { Metadata } from "next";
import { AccountingDashboard } from "@/components/accounting/accounting-dashboard";

export const metadata: Metadata = { title: "Accounting" };

export default function AccountingPage() {
  return <AccountingDashboard />;
}
