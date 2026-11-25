"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, CircleDashed, CircleSlash, Loader2, Mail, MessageCircle, RotateCw } from "lucide-react";
import { buildWhatsAppUrl, receiptText, type PaymentReceiptData } from "@organo/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCan } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDateTime, fmtRelative } from "@/lib/format";
import { toast } from "@/lib/toast";

export type ReceiptChannel = "WHATSAPP" | "EMAIL";
export type ReceiptState = "PENDING" | "SENDING" | "SENT" | "FAILED" | "SKIPPED";

export interface ReceiptRow {
  id: string;
  channel: ReceiptChannel;
  recipient: string | null;
  status: ReceiptState;
  errorMessage: string | null;
  attemptCount: number;
  nextAttemptAt: string | null;
  sentAt: string | null;
  templateName: string;
  payload?: PaymentReceiptData;
}

const LABEL: Record<ReceiptState, string> = {
  PENDING: "Pending",
  SENDING: "Sending",
  SENT: "Sent",
  FAILED: "Failed",
  SKIPPED: "Not sent",
};

const VARIANT: Record<ReceiptState, "success" | "warning" | "error" | "secondary" | "info"> = {
  PENDING: "info",
  SENDING: "info",
  SENT: "success",
  FAILED: "error",
  SKIPPED: "secondary",
};

const ICON = { PENDING: CircleDashed, SENDING: Loader2, SENT: CheckCircle2, FAILED: CircleAlert, SKIPPED: CircleSlash } as const;

const busy = (rows: ReceiptRow[] | undefined) => !!rows?.some((r) => r.status === "PENDING" || r.status === "SENDING");

/**
 * What happened to the payment receipt on each channel. Polls while anything is
 * still being sent; never claims "sent" before the provider accepted it.
 */
export function ReceiptStatus({ paymentId, compact = false }: { paymentId: string; compact?: boolean }) {
  const qc = useQueryClient();
  const canWrite = useCan("payments:write");
  const q = useQuery({
    queryKey: ["payments", paymentId, "notifications"],
    queryFn: () => api.get<ReceiptRow[]>(`/payments/${paymentId}/notifications`),
    // Sending happens after the payment is saved: check back until each channel settles.
    refetchInterval: (query) => (busy(query.state.data) ? 1500 : false),
  });
  const done = () => qc.invalidateQueries({ queryKey: ["payments", paymentId, "notifications"] });
  const retry = useMutation({
    mutationFn: (c: ReceiptChannel) => api.post(`/payments/${paymentId}/notifications/${c}/retry`),
    onSuccess: done,
    onError: (e) => toast.error(e),
  });
  const markSent = useMutation({
    mutationFn: (c: ReceiptChannel) => api.post(`/payments/${paymentId}/notifications/${c}/mark-sent`),
    onSuccess: () => {
      done();
      toast.success("Marked as sent");
    },
    onError: (e) => toast.error(e),
  });

  if (q.isLoading) return <p className="text-sm text-muted-foreground">Checking receipts…</p>;
  const rows = q.data ?? [];
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">No receipt was sent for this payment.</p>;

  return (
    <ul className="grid gap-3">
      {rows.map((r) => {
        const Icon = ICON[r.status];
        const name = r.channel === "WHATSAPP" ? "WhatsApp" : "Email";
        // With no WhatsApp API, the receipt can still go out from a prefilled chat.
        const chatUrl = r.channel === "WHATSAPP" && r.payload && r.recipient && (r.status === "SKIPPED" || r.status === "FAILED") ? buildWhatsAppUrl(r.recipient, receiptText(r.payload)) : null;
        const canRetry = canWrite && (r.status === "FAILED" || (r.status === "SKIPPED" && !/turned off|voided/i.test(r.errorMessage ?? "")));
        return (
          <li key={r.id} className="flex items-start gap-3 text-sm">
            <span className="mt-0.5 text-muted-foreground">{r.channel === "WHATSAPP" ? <MessageCircle className="size-4" /> : <Mail className="size-4" />}</span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{name}</span>
                <Badge variant={VARIANT[r.status]} size="sm">
                  <Icon className={r.status === "SENDING" ? "animate-spin" : undefined} />
                  {LABEL[r.status]}
                </Badge>
                {r.recipient && <span className="truncate text-xs text-muted-foreground">{r.recipient}</span>}
              </div>
              {!compact || r.status !== "SENT" ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {r.status === "SENT"
                    ? r.templateName === "manual"
                      ? `Sent by hand ${r.sentAt ? fmtRelative(r.sentAt) : ""}`
                      : `Accepted by ${name === "Email" ? "the email provider" : "WhatsApp"} ${r.sentAt ? fmtDateTime(r.sentAt) : ""}`
                    : r.status === "PENDING" && r.attemptCount > 0 && r.nextAttemptAt
                      ? `${r.errorMessage ?? "Temporary problem"} Next try ${fmtRelative(r.nextAttemptAt)}.`
                      : r.status === "PENDING" || r.status === "SENDING"
                        ? "Sending in the background. You can close this."
                        : r.errorMessage}
                </p>
              ) : null}
              {(canRetry || chatUrl) && (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {chatUrl && (
                    <>
                      <Button size="xs" variant="outline" render={<a href={chatUrl} target="_blank" rel="noreferrer" />}>
                        <MessageCircle /> Open WhatsApp chat
                      </Button>
                      {canWrite && (
                        <Button size="xs" variant="ghost" loading={markSent.isPending} onClick={() => markSent.mutate("WHATSAPP")}>
                          I sent it
                        </Button>
                      )}
                    </>
                  )}
                  {canRetry && !(r.channel === "WHATSAPP" && /isn't set up/.test(r.errorMessage ?? "")) && (
                    <Button size="xs" variant="ghost" loading={retry.isPending && retry.variables === r.channel} onClick={() => retry.mutate(r.channel)}>
                      <RotateCw /> Retry
                    </Button>
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
