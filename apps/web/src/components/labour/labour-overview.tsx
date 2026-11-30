"use client";

import { useQuery } from "@tanstack/react-query";
import { CalendarCheck, Plus } from "lucide-react";
import Link from "next/link";
import { dec, formatINR } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { SectionCard } from "@/components/common/section-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCan } from "@/hooks/use-me";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { jobHref, workerHref, type LabourOverview as Overview } from "@/lib/labour";
import { JobStatusBadge, LabourTabs, Stat } from "./labour-ui";

export function LabourOverview() {
  const canWrite = useCan("labour:write");
  const { current } = useOutlet();
  const q = useQuery({ queryKey: ["labour", "overview", current?.id ?? "all"], queryFn: () => api.get<Overview>("/labour/overview") });
  const d = q.data;
  return (
    <PageBody>
      <PageHeader
        title="Labour"
        description={current ? `${current.name}: workers, attendance, jobs and wages.` : "All outlets: workers, attendance, jobs and wages."}
        actions={
          canWrite && (
            <>
              <Button size="sm" render={<Link href="/labour/attendance" />}>
                <CalendarCheck /> Today&apos;s attendance
              </Button>
              <Button size="sm" variant="outline" render={<Link href="/labour/jobs" />}>
                <Plus /> Occasional job
              </Button>
            </>
          )
        }
      />
      <LabourTabs />
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : !d ? (
        <div className="mt-4 grid gap-2 sm:grid-cols-4">
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} className="h-20" />
          ))}
        </div>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Stat label="Regular workers" value={d.workers.regular} hint={`${d.workers.occasional} occasional`} />
            <Stat label="Present today" value={d.attendance.present} tone="success" hint={d.attendance.onLeaveOrOff ? `${d.attendance.onLeaveOrOff} on leave / off` : undefined} />
            <Stat label="Absent today" value={d.attendance.absent} tone={d.attendance.absent ? "error" : undefined} />
            <Stat
              label="Attendance pending"
              value={d.attendance.pending}
              tone={d.attendance.pending ? "warning" : "success"}
              hint={d.attendance.pending ? <Link href="/labour/attendance" className="underline">Mark now</Link> : "All marked"}
            />
            <Stat label="Wages this month" value={formatINR(d.month.attendanceWages)} hint="From attendance (incl. OT)" />
            <Stat label="Occasional jobs this month" value={formatINR(d.month.jobWages)} hint="Completed jobs" />
            <Stat label="Wages owed" value={formatINR(d.outstandingWages)} tone={dec(d.outstandingWages).gt(0) ? "warning" : undefined} hint="Approved, not yet paid" />
            <Stat label="Advances to recover" value={formatINR(d.advancesOutstanding)} />
          </div>
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <SectionCard title="Recent payments" action={<Link href="/labour/payments" className="text-xs text-muted-foreground hover:underline">All payments</Link>}>
              {d.recentPayments.length ? (
                <ul className="grid gap-2 text-sm">
                  {d.recentPayments.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate">
                        <Link href={workerHref(p.worker.id)} className="font-medium hover:underline">
                          {p.worker.name}
                        </Link>{" "}
                        <span className="text-muted-foreground">{fmtDate(p.paidAt)}</span> {p.kind === "ADVANCE" && <Badge variant="warning" size="sm">Advance</Badge>}
                      </span>
                      <span className="tabular">{formatINR(p.amount)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">No payments yet.</p>
              )}
            </SectionCard>
            <SectionCard title="Recent occasional jobs" action={<Link href="/labour/jobs" className="text-xs text-muted-foreground hover:underline">All jobs</Link>}>
              {d.recentJobs.length ? (
                <ul className="grid gap-2 text-sm">
                  {d.recentJobs.map((j) => (
                    <li key={j.id} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate">
                        <Link href={jobHref(j.id)} className="font-medium hover:underline">
                          {j.title}
                        </Link>{" "}
                        <span className="text-muted-foreground">{fmtDate(j.date)} · {j.workerCount} worker{j.workerCount === 1 ? "" : "s"}</span>
                      </span>
                      <span className="flex items-center gap-2">
                        <JobStatusBadge status={j.status} />
                        <span className="tabular">{formatINR(j.total)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">No jobs yet.</p>
              )}
            </SectionCard>
          </div>
        </>
      )}
    </PageBody>
  );
}
