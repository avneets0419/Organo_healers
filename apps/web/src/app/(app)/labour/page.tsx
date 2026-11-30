import type { Metadata } from "next";
import { LabourOverview } from "@/components/labour/labour-overview";

export const metadata: Metadata = { title: "Labour" };

export default function Page() {
  return <LabourOverview />;
}
