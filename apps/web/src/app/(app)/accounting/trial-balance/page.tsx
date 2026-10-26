import type { Metadata } from "next";
import { TrialBalanceView } from "@/components/accounting/trial-balance-view";

export const metadata: Metadata = { title: "Trial balance" };

export default function TrialBalancePage() {
  return <TrialBalanceView />;
}
