import type { Metadata } from "next";
import { PayrollView } from "@/components/labour/payroll-view";

export const metadata: Metadata = { title: "Wage register" };

export default function Page() {
  return <PayrollView />;
}
