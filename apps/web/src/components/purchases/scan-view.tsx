"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, CheckCircle2, CircleAlert, FileUp, Loader2, ScanLine } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { formatINR, OCR_STATUS_LABEL } from "@organo/shared";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { OutletField, useNeedsOutletChoice, writeOutlet } from "@/components/common/outlet-field";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, errorMessage } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { ACCEPTED, keepOriginal, prepareFile, type PreparedFile } from "@/lib/scan";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

interface Job {
  key: string;
  name: string;
  step: "preparing" | "duplicate" | "reading" | "checking" | "done" | "failed";
  pagesDone: number;
  pages: number;
  message?: string;
  billId?: string;
  scanStatus?: string;
  duplicateOf?: { id: string; fileName: string; createdAt: string; bill: { id: string; number: string } | null };
  prepared?: PreparedFile;
}

interface ScanRow {
  id: string;
  fileName: string;
  status: string;
  pageCount: number;
  createdAt: string;
  lastError: string | null;
  uploadedBy: { name: string } | null;
  purchaseBill: { id: string; number: string; status: string; grandTotal: string; vendorInvoiceNumber: string | null; vendor: { name: string } | null } | null;
}

const STATUS_TONE: Record<string, "outline" | "success" | "warning" | "destructive" | "info" | "secondary"> = {
  EXTRACTED: "info",
  NEEDS_REVIEW: "warning",
  DUPLICATE: "warning",
  POSTED: "success",
  APPROVED: "success",
  FAILED: "destructive",
  PROCESSING: "outline",
};

export function ScanView() {
  const router = useRouter();
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [dragging, setDragging] = useState(false);
  // Which outlet received the goods: the one in view, or picked here.
  const [outletPick, setOutletPick] = useState<string | null>(null);
  const needsOutlet = useNeedsOutletChoice();
  const status = useQuery({ queryKey: ["ocr", "status"], queryFn: () => api.get<{ configured: boolean; model: string }>("/ocr/status") });
  const scans = useQuery({ queryKey: ["ocr", "scans"], queryFn: () => api.get<ScanRow[]>("/ocr/scans") });

  const patch = (key: string, p: Partial<Job>) => setJobs((js) => js.map((j) => (j.key === key ? { ...j, ...p } : j)));

  async function run(job: Job, prepared: PreparedFile, force = false) {
    try {
      patch(job.key, { step: "reading", pages: prepared.pages.length, pagesDone: 0, prepared });
      const start = await api.post<{ duplicateOf: Job["duplicateOf"] | null; scan: { id: string } | null }>("/ocr/scans", {
        fileName: prepared.file.name,
        mimeType: prepared.file.type || "application/octet-stream",
        fileSize: prepared.file.size,
        fileHash: prepared.hash,
        pageCount: prepared.pages.length,
        force,
        ...(writeOutlet(outletPick) ? { outletId: writeOutlet(outletPick) } : {}),
      });
      if (start.duplicateOf) {
        patch(job.key, { step: "duplicate", duplicateOf: start.duplicateOf });
        return;
      }
      const scanId = start.scan!.id;
      const failures: string[] = [];
      for (let i = 0; i < prepared.pages.length; i++) {
        const p = prepared.pages[i]!;
        const r = await api.post<{ ok: boolean; error?: string }>(`/ocr/scans/${scanId}/pages/${i + 1}`, { image: p.image, text: p.text });
        if (!r.ok) failures.push(`Page ${i + 1}: ${r.error}`);
        patch(job.key, { pagesDone: i + 1 });
      }
      patch(job.key, { step: "checking" });
      const fin = await api.post<{ billId: string; scan: { status: string } }>(`/ocr/scans/${scanId}/finish`);
      patch(job.key, { step: "done", billId: fin.billId, scanStatus: fin.scan.status, message: failures.join(" · ") || undefined });
      qc.invalidateQueries({ queryKey: ["ocr"] });
      qc.invalidateQueries({ queryKey: ["purchases"] });
      return fin.billId;
    } catch (e) {
      patch(job.key, { step: "failed", message: errorMessage(e) });
      qc.invalidateQueries({ queryKey: ["ocr", "scans"] });
    }
  }

  async function handleFiles(files: File[]) {
    if (needsOutlet && !writeOutlet(outletPick)) {
      toast.error("Choose the receiving outlet first");
      return;
    }
    const fresh: Job[] = files.map((f, i) => ({ key: `${Date.now()}-${i}`, name: f.name, step: "preparing", pagesDone: 0, pages: 0 }));
    setJobs((js) => [...fresh, ...js]);
    let lastBill: string | undefined;
    for (let i = 0; i < files.length; i++) {
      const job = fresh[i]!;
      try {
        const prepared = await prepareFile(files[i]!, (done, total) => patch(job.key, { pagesDone: done, pages: total }));
        keepOriginal(prepared);
        lastBill = (await run(job, prepared)) ?? lastBill;
      } catch (e) {
        patch(job.key, { step: "failed", message: errorMessage(e) });
      }
    }
    // One file: go straight to its review.
    if (files.length === 1 && lastBill) router.push(`/purchases/${lastBill}`);
  }

  const configured = status.data?.configured;

  return (
    <PageBody className="max-w-[1100px]">
      <PageHeader
        title="Scan purchase invoice"
        description="Photograph or upload a vendor's bill. It's read into a draft for you to check; nothing is posted until you approve it."
        actions={<OutletField value={outletPick} onChange={setOutletPick} label="Receiving outlet" size="default" invalid={needsOutlet && !outletPick} />}
      />
      {needsOutlet && !outletPick && <p className="mt-2 text-sm text-warning-foreground">Choose the outlet that received these goods before scanning.</p>}

      {status.data && !configured && (
        <Alert variant="warning" className="mt-5">
          <CircleAlert />
          <AlertTitle>Scanning isn&apos;t set up yet</AlertTitle>
          <AlertDescription>Add a free Groq API key as GROQ_API_KEY in the server&apos;s environment (Render › Environment), then redeploy. You can still enter bills by hand.</AlertDescription>
        </Alert>
      )}

      <div
        onDragOver={(e) => (e.preventDefault(), setDragging(true))}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (configured) void handleFiles([...e.dataTransfer.files]);
        }}
        className={cn("mt-5 flex flex-col items-center gap-3 rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors", dragging ? "border-primary bg-primary/5" : "bg-muted/30", !configured && "opacity-60")}
      >
        <ScanLine className="size-8 text-muted-foreground" />
        <div className="text-base font-medium">Drop invoices here</div>
        <p className="max-w-md text-sm text-muted-foreground">PDF, JPG or PNG, up to 10 pages and 15 MB each. Several files at once are fine. The file isn&apos;t stored: only what&apos;s read from it, and its fingerprint to catch duplicates.</p>
        <div className="flex flex-wrap justify-center gap-2">
          <input ref={fileInput} type="file" accept={ACCEPTED} multiple className="hidden" onChange={(e) => (e.target.files?.length && void handleFiles([...e.target.files]), (e.target.value = ""))} />
          <input ref={cameraInput} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => (e.target.files?.length && void handleFiles([...e.target.files]), (e.target.value = ""))} />
          <Button disabled={!configured} onClick={() => fileInput.current?.click()}>
            <FileUp /> Choose files
          </Button>
          <Button variant="outline" disabled={!configured} onClick={() => cameraInput.current?.click()}>
            <Camera /> Take a photo
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">Tip: flat, well-lit, the whole page in frame. Digital PDFs read best.</p>
      </div>

      {jobs.length > 0 && (
        <ul className="mt-5 grid gap-2">
          {jobs.map((j) => (
            <li key={j.key} className="rounded-lg border bg-card px-4 py-3">
              <div className="flex flex-wrap items-center gap-3">
                {j.step === "done" ? <CheckCircle2 className="size-4 text-success-foreground" /> : j.step === "failed" || j.step === "duplicate" ? <CircleAlert className="size-4 text-warning-foreground" /> : <Loader2 className="size-4 animate-spin text-muted-foreground" />}
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{j.name}</span>
                <span className="text-sm text-muted-foreground tabular">
                  {j.step === "preparing" && (j.pages ? `Preparing page ${j.pagesDone} of ${j.pages}` : "Preparing")}
                  {j.step === "reading" && `Reading page ${Math.min(j.pagesDone + 1, j.pages)} of ${j.pages}`}
                  {j.step === "checking" && "Checking the arithmetic"}
                  {j.step === "done" && (j.scanStatus === "EXTRACTED" ? "Read: every check passed" : j.scanStatus === "DUPLICATE" ? "Read: looks like a duplicate" : "Read: some things to check")}
                  {j.step === "failed" && "Couldn't read it"}
                  {j.step === "duplicate" && "Scanned before"}
                </span>
                {j.billId && (
                  <Button size="sm" render={<Link href={`/purchases/${j.billId}`} />}>
                    Review
                  </Button>
                )}
              </div>
              {j.message && <p className="mt-1 text-sm text-muted-foreground">{j.message}</p>}
              {j.step === "duplicate" && j.duplicateOf && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                  <span>
                    This exact file was scanned on {fmtDateTime(j.duplicateOf.createdAt)}
                    {j.duplicateOf.bill && (
                      <>
                        {" as "}
                        <Link href={`/purchases/${j.duplicateOf.bill.id}`} className="font-medium underline-offset-2 hover:underline">
                          {j.duplicateOf.bill.number}
                        </Link>
                      </>
                    )}
                    .
                  </span>
                  <Button size="xs" variant="outline" onClick={() => j.prepared && void run(j, j.prepared, true)}>
                    Scan it again anyway
                  </Button>
                </div>
              )}
              {(j.step === "reading" || j.step === "preparing") && j.pages > 0 && (
                <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={j.pagesDone} aria-valuemax={j.pages}>
                  <div className="h-full bg-primary transition-[width]" style={{ width: `${(j.pagesDone / j.pages) * 100}%` }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <section className="mt-8">
        <h3 className="text-sm font-semibold">Recent scans</h3>
        <div className="mt-2 overflow-x-auto rounded-xl border bg-card">
          <Table className="min-w-[700px]">
            <TableHeader>
              <TableRow>
                <TableHead>File</TableHead>
                <TableHead>Bill</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead>When</TableHead>
                <TableHead className="text-right">Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(scans.data ?? []).map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="max-w-0">
                    <div className="truncate font-medium">{s.fileName}</div>
                    {s.lastError && <div className="truncate text-xs text-destructive-foreground">{s.lastError}</div>}
                  </TableCell>
                  <TableCell>
                    {s.purchaseBill ? (
                      <Link href={`/purchases/${s.purchaseBill.id}`} className="hover:underline">
                        {s.purchaseBill.vendor?.name ?? "Vendor not set"} · <span className="tabular">{s.purchaseBill.vendorInvoiceNumber ?? s.purchaseBill.number}</span>
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular">{s.purchaseBill ? formatINR(s.purchaseBill.grandTotal) : "-"}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {fmtDateTime(s.createdAt)}
                    {s.uploadedBy && ` · ${s.uploadedBy.name}`}
                  </TableCell>
                  <TableCell className="text-right">
                    <Badge variant={STATUS_TONE[s.status] ?? "outline"} size="sm">
                      {OCR_STATUS_LABEL[s.status] ?? s.status}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
              {scans.data?.length === 0 && (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                    No scans yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </section>
    </PageBody>
  );
}
