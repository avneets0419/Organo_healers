import type { Metadata } from "next";
import { BillPage } from "@/components/purchases/bill-page";

export const metadata: Metadata = { title: "Record expense" };

export default function NewExpensePage() {
  return <BillPage kind="EXPENSE" />;
}
