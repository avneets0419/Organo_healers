import type { Metadata } from "next";
import { Suspense } from "react";
import { FinancialReports } from "@/components/accounting/financial-reports";

export const metadata: Metadata = { title: "Financial reports" };

export default function FinancialReportsPage() {
  return (
    <Suspense>
      <FinancialReports />
    </Suspense>
  );
}
