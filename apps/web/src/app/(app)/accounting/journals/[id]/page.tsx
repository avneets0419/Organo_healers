import { JournalPage } from "@/components/accounting/journal-editor";

export default async function JournalEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <JournalPage id={id} />;
}
