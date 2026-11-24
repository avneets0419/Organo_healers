import type { Metadata } from "next";
import { TransferDetail } from "@/components/transfers/transfer-detail";

export const metadata: Metadata = { title: "Stock transfer" };

export default async function TransferPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <TransferDetail id={id} />;
}
