import type { Metadata } from "next";
import { OpeningBalances } from "@/components/accounting/opening-balances";

export const metadata: Metadata = { title: "Opening balances" };

export default function OpeningBalancesPage() {
  return <OpeningBalances />;
}
