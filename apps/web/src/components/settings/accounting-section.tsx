"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { fyLabel, fyStartYear } from "@organo/shared";
import { Input } from "@/components/ui/input";
import { useCan } from "@/hooks/use-me";
import { useAccountingSettings, type AccountingSettings } from "@/lib/accounting";
import { api } from "@/lib/api";
import { fmtDate, isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { SaveBar, SettingsSection } from "./settings-ui";

export function AccountingSection() {
  const { data, isLoading } = useAccountingSettings();
  return (
    <SettingsSection
      title="Accounting"
      description="Financial year, when the books start, and the lock date that protects closed periods."
      loading={isLoading || !data}
    >
      {data && <AccountingForm key={`${data.lockedThrough}-${data.booksFrom}`} settings={data} />}
    </SettingsSection>
  );
}

function AccountingForm({ settings }: { settings: AccountingSettings }) {
  const qc = useQueryClient();
  const canEdit = useCan("accounting:settings");
  const [lockedThrough, setLockedThrough] = useState(settings.lockedThrough ?? "");
  const [booksFrom, setBooksFrom] = useState(settings.booksFrom ?? "");
  const dirty = lockedThrough !== (settings.lockedThrough ?? "") || booksFrom !== (settings.booksFrom ?? "");
  const m = useMutation({
    mutationFn: () => api.patch<AccountingSettings>("/accounting/settings", { lockedThrough: lockedThrough || null, booksFrom: booksFrom || null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success("Accounting settings saved");
    },
    onError: (e) => toast.error(e),
  });
  const currentFy = fyStartYear(isoDay(), settings.fyStartMonth);

  return (
    <>
      <p className="text-sm">
        Financial year runs <span className="font-medium">April to March</span>. The current year is <span className="font-medium tabular">FY {fyLabel(currentFy)}</span>, and voucher numbers restart each year.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="grid gap-1.5 text-sm font-medium">
          Books start on
          <Input type="date" value={booksFrom} onChange={(e) => setBooksFrom(e.target.value)} disabled={!canEdit} className="tabular" />
          <span className="text-xs font-normal text-muted-foreground">
            Opening balances are dated the day before.{" "}
            <Link href="/accounting/opening-balances" className="text-foreground underline underline-offset-2">
              Enter opening balances
            </Link>
          </span>
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Lock books through
          <Input type="date" value={lockedThrough} onChange={(e) => setLockedThrough(e.target.value)} disabled={!canEdit} className="tabular" />
          <span className="text-xs font-normal text-muted-foreground">
            {lockedThrough ? `Nothing can be posted or reversed on or before ${fmtDate(lockedThrough)}.` : "Not locked. Lock a period once its returns are filed."}
          </span>
        </label>
      </div>
      {canEdit ? (
        <div className="flex items-center justify-end gap-2 border-t pt-4">
          <SaveBar dirty={dirty} saving={m.isPending} onSave={() => m.mutate()} onReset={() => (setLockedThrough(settings.lockedThrough ?? ""), setBooksFrom(settings.booksFrom ?? ""))} />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Only owners can change these.</p>
      )}
    </>
  );
}
