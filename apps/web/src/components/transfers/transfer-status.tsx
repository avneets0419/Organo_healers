import { TRANSFER_STATUS_LABEL, type TransferStatus } from "@organo/shared";
import { Badge } from "@/components/ui/badge";

const VARIANT: Record<TransferStatus, "warning" | "info" | "success" | "secondary" | "outline"> = {
  PENDING: "warning",
  APPROVED: "outline",
  DISPATCHED: "info",
  RECEIVED: "success",
  CANCELLED: "secondary",
};

export function TransferStatusBadge({ status }: { status: TransferStatus }) {
  return <Badge variant={VARIANT[status]}>{TRANSFER_STATUS_LABEL[status]}</Badge>;
}
