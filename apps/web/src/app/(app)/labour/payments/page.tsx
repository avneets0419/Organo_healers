import type { Metadata } from "next";
import { LabourPaymentsView } from "@/components/labour/labour-payments-view";

export const metadata: Metadata = { title: "Labour payments" };

export default function Page() {
  return <LabourPaymentsView />;
}
