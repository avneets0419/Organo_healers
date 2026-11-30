import type { Metadata } from "next";
import { LabourReports } from "@/components/labour/labour-reports";

export const metadata: Metadata = { title: "Labour reports" };

export default function Page() {
  return <LabourReports />;
}
