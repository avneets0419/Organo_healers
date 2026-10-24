import type { EntryStatus } from "@organo/shared";
import { Badge } from "@/components/ui/badge";

const LABEL: Record<EntryStatus, string> = { DRAFT: "Draft", POSTED: "Posted", REVERSED: "Reversed" };
const VARIANT: Record<EntryStatus, "outline" | "success" | "secondary"> = { DRAFT: "outline", POSTED: "success", REVERSED: "secondary" };

export function EntryStatusBadge({ status }: { status: EntryStatus }) {
  return (
    <Badge variant={VARIANT[status]} size="sm">
      {LABEL[status]}
    </Badge>
  );
}
