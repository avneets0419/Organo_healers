import { BankAccountView } from "@/components/banking/bank-account-view";

export default async function BankAccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <BankAccountView id={id} />;
}
