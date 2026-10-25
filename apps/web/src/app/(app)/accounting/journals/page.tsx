import type { Metadata } from "next";
import { JournalsView } from "@/components/accounting/journals-view";

export const metadata: Metadata = { title: "Journals" };

export default function JournalsPage() {
  return <JournalsView />;
}
