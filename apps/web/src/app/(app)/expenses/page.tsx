import type { Metadata } from "next";
import { BillsView } from "@/components/purchases/bills-view";

export const metadata: Metadata = { title: "Expenses" };

export default function ExpensesPage() {
  return <BillsView mode="expenses" />;
}
