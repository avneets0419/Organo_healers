import type { Metadata } from "next";
import { BillPage } from "@/components/purchases/bill-page";

export const metadata: Metadata = { title: "New bill" };

export default async function NewBillPage({ searchParams }: { searchParams: Promise<{ vendorId?: string }> }) {
  const { vendorId } = await searchParams;
  return <BillPage kind="PURCHASE" vendorId={vendorId} />;
}
