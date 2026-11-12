import type { Metadata } from "next";
import { BankingView } from "@/components/banking/banking-view";

export const metadata: Metadata = { title: "Bank & cash" };

export default function BankingPage() {
  return <BankingView />;
}
