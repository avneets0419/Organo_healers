import { BillPage } from "@/components/purchases/bill-page";

export default async function BillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <BillPage id={id} />;
}
