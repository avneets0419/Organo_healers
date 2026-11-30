"use client";

import { useState } from "react";
import type { AttendanceStatus, LabourJobStatus, LabourJobWageType, LabourPayFrequency, LabourType, LabourWageType } from "@organo/shared";
import { useOutlet } from "@/hooks/use-outlet";

export interface WorkerBalance {
  earned: string;
  paidWages: string;
  advancesGiven: string;
  advancesRecovered: string;
  outstandingWages: string;
  advanceOutstanding: string;
  net: string;
}

export interface LabourWorker {
  id: string;
  code: string;
  name: string;
  phone: string | null;
  address: string | null;
  type: LabourType;
  designation: string | null;
  joiningDate: string | null;
  photoUrl: string | null;
  wageType: LabourWageType;
  wageRate: string;
  payFrequency: LabourPayFrequency;
  outletId: string;
  outlet: { id: string; name: string };
  active: boolean;
  notes: string | null;
  balance: WorkerBalance;
}

export interface Due {
  kind: "payroll" | "job";
  id: string;
  number: string;
  label: string;
  date: string;
  outletId: string;
  amount: string;
  paid: string;
  outstanding: string;
}

export interface OpenAdvance {
  id: string;
  number: string;
  date: string;
  amount: string;
  recovered: string;
  outstanding: string;
}

export interface WorkerDetail extends LabourWorker {
  dues: Due[];
  advances: OpenAdvance[];
  notInPayroll: { days: number; amount: string; from: string | null; to: string | null };
}

export interface RegisterRow {
  worker: { id: string; code: string; name: string; designation: string | null; wageType: LabourWageType; wageRate: string; active: boolean };
  dayRate: string;
  attendance: null | {
    id: string;
    status: AttendanceStatus;
    inTime: string | null;
    outTime: string | null;
    overtimeHours: string;
    overtimeAmount: string;
    wageAmount: string;
    dayRate: string;
    remarks: string | null;
    outlet: { id: string; name: string };
    locked: boolean;
    payrollNumber: string | null;
  };
}

export interface LabourRules {
  standardHours: string;
  halfDayMultiplier: string;
  overtimeMultiplier: string;
  weeklyOffPaid: boolean;
  holidayPaid: boolean;
}

export interface Register {
  date: string;
  outletId: string;
  rules: LabourRules;
  counts: Record<AttendanceStatus | "total" | "unmarked", number>;
  rows: RegisterRow[];
}

export interface PaymentRef {
  id: string;
  number: string;
  kind: "WAGE" | "ADVANCE";
  paidAt: string;
  method: string;
}

export interface JobWorker {
  id: string;
  workerId: string;
  worker: { id: string; code: string; name: string; phone: string | null };
  rate: string;
  units: string;
  amount: string;
  remarks: string | null;
  paid: string;
  pending: string;
  paymentStatus: "UNPAID" | "PARTLY_PAID" | "PAID";
  allocations: Array<{ id: string; amount: string; payment: PaymentRef }>;
}

export interface LabourJob {
  id: string;
  number: string;
  date: string;
  title: string;
  description: string | null;
  outlet: { id: string; name: string };
  customer: { id: string; name: string } | null;
  document: { id: string; number: string; type: string } | null;
  location: string | null;
  wageType: LabourJobWageType;
  extraExpenses: string;
  status: LabourJobStatus;
  remarks: string | null;
  workers: JobWorker[];
  workerCount: number;
  total: string;
  paid: string;
  pending: string;
  cost: string;
}

export interface PayrollCalc {
  counts: Record<AttendanceStatus, number>;
  daysMarked: number;
  paidDays: string;
  overtimeHours: string;
  basic: string;
  overtime: string;
  allowances: string;
  deductions: string;
  total: string;
}

export interface PayrollPreviewRow {
  worker: { id: string; code: string; name: string; wageType: LabourWageType; wageRate: string; joiningDate: string | null; active: boolean };
  calc: PayrollCalc;
  alreadyPaidDays: number;
  unmarkedDays: number;
  overlaps: Array<{ number: string; from: string; to: string }>;
}

export interface Payroll {
  id: string;
  number: string;
  worker: { id: string; code: string; name: string };
  outlet: { id: string; name: string };
  periodFrom: string;
  periodTo: string;
  status: "APPROVED" | "CANCELLED";
  basic: string;
  overtime: string;
  allowances: string;
  deductions: string;
  total: string;
  paid: string;
  outstanding: string;
  summary: { counts: Record<AttendanceStatus, number>; paidDays: string; overtimeHours: string; adjustments: Array<{ kind: "ALLOWANCE" | "DEDUCTION"; label: string; amount: string }> };
  cancelReason: string | null;
  approvedAt: string;
}

export interface LabourPayment {
  id: string;
  number: string;
  kind: "WAGE" | "ADVANCE";
  worker: { id: string; code: string; name: string };
  outlet: { id: string; name: string };
  account: { id: string; name: string; kind: string };
  amount: string;
  method: string;
  reference: string | null;
  notes: string | null;
  paidAt: string;
  voidedAt: string | null;
  voidReason: string | null;
  allocations: Array<{ id: string; amount: string; payroll: { id: string; number: string } | null; jobWorker: { id: string; job: { id: string; number: string; title: string } } | null }>;
}

export interface LabourOverview {
  today: string;
  workers: { regular: number; occasional: number };
  attendance: { present: number; absent: number; onLeaveOrOff: number; pending: number };
  month: { from: string; attendanceWages: string; jobWages: string };
  outstandingWages: string;
  advancesOutstanding: string;
  recentPayments: LabourPayment[];
  recentJobs: LabourJob[];
}

/**
 * The outlet a labour screen works at: the one selected in the header, or (for
 * someone viewing all outlets) one picked on the page. Attendance and payroll
 * are always for one outlet.
 */
export function useWorkOutlet() {
  const { current, outlets } = useOutlet();
  const [picked, setPicked] = useState<string | null>(null);
  const id = current?.id ?? picked ?? outlets[0]?.id ?? null;
  return { outletId: id, setOutletId: setPicked, fixed: !!current, outlets };
}

export const workerHref = (id: string) => `/labour/workers/${id}`;
export const jobHref = (id: string) => `/labour/jobs/${id}`;
