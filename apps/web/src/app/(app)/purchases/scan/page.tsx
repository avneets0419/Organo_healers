import type { Metadata } from "next";
import { ScanView } from "@/components/purchases/scan-view";

export const metadata: Metadata = { title: "Scan invoice" };

export default function ScanPage() {
  return <ScanView />;
}
