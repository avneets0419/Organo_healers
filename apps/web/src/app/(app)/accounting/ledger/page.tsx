import type { Metadata } from "next";
import { Suspense } from "react";
import { LedgerView } from "@/components/accounting/ledger-view";

export const metadata: Metadata = { title: "Ledger" };

export default function LedgerPage() {
  return (
    <Suspense>
      <LedgerView />
    </Suspense>
  );
}
