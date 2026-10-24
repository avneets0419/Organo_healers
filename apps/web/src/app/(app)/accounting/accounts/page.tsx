import type { Metadata } from "next";
import { ChartOfAccounts } from "@/components/accounting/chart-of-accounts";

export const metadata: Metadata = { title: "Chart of accounts" };

export default function ChartOfAccountsPage() {
  return <ChartOfAccounts />;
}
