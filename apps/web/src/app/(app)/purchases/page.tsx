import type { Metadata } from "next";
import { BillsView } from "@/components/purchases/bills-view";

export const metadata: Metadata = { title: "Purchase bills" };

export default function PurchasesPage() {
  return <BillsView mode="purchases" />;
}
