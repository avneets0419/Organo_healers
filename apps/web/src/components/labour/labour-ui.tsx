"use client";

import { Store } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ATTENDANCE_STATUS_LABEL, LABOUR_JOB_STATUS_LABEL, type AttendanceStatus, type LabourJobStatus } from "@organo/shared";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

const TABS = [
  { href: "/labour", label: "Overview" },
  { href: "/labour/workers", label: "Workers" },
  { href: "/labour/attendance", label: "Daily attendance" },
  { href: "/labour/jobs", label: "Occasional jobs" },
  { href: "/labour/payroll", label: "Wage register" },
  { href: "/labour/payments", label: "Payments" },
  { href: "/labour/reports", label: "Reports" },
];

/** In-module navigation, under each labour page's header. */
export function LabourTabs() {
  const path = usePathname();
  const active = TABS.reduce<string | null>((best, t) => ((path === t.href || path.startsWith(`${t.href}/`)) && (!best || t.href.length > best.length) ? t.href : best), null);
  return (
    <nav className="-mx-1 mt-4 flex gap-1 overflow-x-auto border-b px-1" aria-label="Labour">
      {TABS.map((t) => (
        <Link
          key={t.href}
          href={t.href}
          className={cn(
            "-mb-px shrink-0 border-b-2 px-3 py-2 text-sm whitespace-nowrap transition-colors",
            active === t.href ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
          )}
          aria-current={active === t.href ? "page" : undefined}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

const STATUS_VARIANT: Record<AttendanceStatus, BadgeProps["variant"]> = {
  PRESENT: "success",
  ABSENT: "error",
  HALF_DAY: "warning",
  PAID_LEAVE: "info",
  UNPAID_LEAVE: "secondary",
  WEEKLY_OFF: "outline",
  HOLIDAY: "outline",
};

export function AttendanceBadge({ status }: { status: AttendanceStatus }) {
  return (
    <Badge variant={STATUS_VARIANT[status]} size="sm">
      {ATTENDANCE_STATUS_LABEL[status]}
    </Badge>
  );
}

const JOB_VARIANT: Record<LabourJobStatus, BadgeProps["variant"]> = { DRAFT: "secondary", ASSIGNED: "info", IN_PROGRESS: "warning", COMPLETED: "success", CANCELLED: "outline" };

export function JobStatusBadge({ status }: { status: LabourJobStatus }) {
  return (
    <Badge variant={JOB_VARIANT[status]} size="sm">
      {LABOUR_JOB_STATUS_LABEL[status]}
    </Badge>
  );
}

export function PayStatusBadge({ status }: { status: "UNPAID" | "PARTLY_PAID" | "PAID" }) {
  return (
    <Badge variant={status === "PAID" ? "success" : status === "PARTLY_PAID" ? "warning" : "secondary"} size="sm">
      {status === "PAID" ? "Paid" : status === "PARTLY_PAID" ? "Part paid" : "Unpaid"}
    </Badge>
  );
}

/** Outlet chooser for screens that always work at one outlet (register, payroll). */
export function WorkOutletSelect({ value, onChange, outlets, fixed }: { value: string | null; onChange: (id: string) => void; outlets: Array<{ id: string; name: string }>; fixed: boolean }) {
  if (fixed || outlets.length <= 1) {
    const name = outlets.find((o) => o.id === value)?.name;
    return name ? (
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <Store className="size-4" /> <span className="font-medium text-foreground">{name}</span>
      </span>
    ) : null;
  }
  return (
    <Select value={value ?? ""} onValueChange={(v) => v && onChange(v as string)}>
      <SelectTrigger className="w-48" aria-label="Outlet">
        <Store className="size-4 shrink-0 text-muted-foreground" />
        <SelectValue>{(v: string) => outlets.find((o) => o.id === v)?.name ?? "Choose outlet"}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {outlets.map((o) => (
          <SelectItem key={o.id} value={o.id}>
            {o.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** A labelled figure for summary strips. */
export function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: "warning" | "error" | "success" }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-1 text-lg font-semibold tabular", tone === "warning" && "text-warning-foreground", tone === "error" && "text-destructive-foreground", tone === "success" && "text-success-foreground")}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}
