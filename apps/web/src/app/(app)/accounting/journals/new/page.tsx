import type { Metadata } from "next";
import { JournalPage } from "@/components/accounting/journal-editor";

export const metadata: Metadata = { title: "New journal" };

export default function NewJournalPage() {
  return <JournalPage />;
}
