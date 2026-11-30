import { z } from "zod";
import { accountingDate } from "./accounting";
import { D, dec, money, type Dec, type DecimalInput } from "./money";
import { decimalString, moneyInput, optionalText, phoneInput } from "./schemas";

/**
 * Labour: regular workers (daily attendance register, payroll per period) and
 * occasional workers (one-off jobs). Every rupee of wages is computed here, so
 * the attendance screen, payroll, reports and the server never disagree.
 */

export const LABOUR_TYPES = ["REGULAR", "OCCASIONAL"] as const;
export type LabourType = (typeof LABOUR_TYPES)[number];
export const LABOUR_TYPE_LABEL: Record<LabourType, string> = { REGULAR: "Regular", OCCASIONAL: "Occasional" };

export const LABOUR_WAGE_TYPES = ["DAILY", "MONTHLY"] as const;
export type LabourWageType = (typeof LABOUR_WAGE_TYPES)[number];
export const LABOUR_WAGE_TYPE_LABEL: Record<LabourWageType, string> = { DAILY: "Per day", MONTHLY: "Per month" };

export const LABOUR_PAY_FREQUENCIES = ["WEEKLY", "FORTNIGHTLY", "MONTHLY", "PER_JOB"] as const;
export type LabourPayFrequency = (typeof LABOUR_PAY_FREQUENCIES)[number];
export const LABOUR_PAY_FREQUENCY_LABEL: Record<LabourPayFrequency, string> = { WEEKLY: "Weekly", FORTNIGHTLY: "Fortnightly", MONTHLY: "Monthly", PER_JOB: "Per job" };

export const ATTENDANCE_STATUSES = ["PRESENT", "ABSENT", "HALF_DAY", "PAID_LEAVE", "UNPAID_LEAVE", "WEEKLY_OFF", "HOLIDAY"] as const;
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];
export const ATTENDANCE_STATUS_LABEL: Record<AttendanceStatus, string> = {
  PRESENT: "Present",
  ABSENT: "Absent",
  HALF_DAY: "Half-day",
  PAID_LEAVE: "Paid leave",
  UNPAID_LEAVE: "Unpaid leave",
  WEEKLY_OFF: "Weekly off",
  HOLIDAY: "Holiday",
};
export const ATTENDANCE_STATUS_SHORT: Record<AttendanceStatus, string> = { PRESENT: "P", ABSENT: "A", HALF_DAY: "½", PAID_LEAVE: "PL", UNPAID_LEAVE: "UL", WEEKLY_OFF: "WO", HOLIDAY: "H" };

export const LABOUR_JOB_WAGE_TYPES = ["PER_PERSON", "PER_DAY", "PER_JOB", "HOURLY"] as const;
export type LabourJobWageType = (typeof LABOUR_JOB_WAGE_TYPES)[number];
export const LABOUR_JOB_WAGE_TYPE_LABEL: Record<LabourJobWageType, string> = { PER_PERSON: "Per person", PER_DAY: "Per day", PER_JOB: "Per job", HOURLY: "Per hour" };
/** What "units" means for each job wage type. */
export const LABOUR_JOB_UNIT_LABEL: Record<LabourJobWageType, string> = { PER_PERSON: "Persons", PER_DAY: "Days", PER_JOB: "Jobs", HOURLY: "Hours" };

export const LABOUR_JOB_STATUSES = ["DRAFT", "ASSIGNED", "IN_PROGRESS", "COMPLETED", "CANCELLED"] as const;
export type LabourJobStatus = (typeof LABOUR_JOB_STATUSES)[number];
export const LABOUR_JOB_STATUS_LABEL: Record<LabourJobStatus, string> = { DRAFT: "Draft", ASSIGNED: "Assigned", IN_PROGRESS: "In progress", COMPLETED: "Completed", CANCELLED: "Cancelled" };

export const LABOUR_PAYMENT_KINDS = ["WAGE", "ADVANCE"] as const;
export type LabourPaymentKind = (typeof LABOUR_PAYMENT_KINDS)[number];
export const LABOUR_PAYMENT_METHODS = ["CASH", "UPI", "BANK_TRANSFER", "OTHER"] as const;

// ─── Rules and the one wage calculation ──────────────────────────────────────

export interface LabourRules {
  /** Hours in a normal working day; overtime pay per hour = day rate ÷ this × multiplier. */
  standardHours: DecimalInput;
  halfDayMultiplier: DecimalInput;
  overtimeMultiplier: DecimalInput;
  weeklyOffPaid: boolean;
  holidayPaid: boolean;
}

export const DEFAULT_LABOUR_RULES: LabourRules = { standardHours: "8", halfDayMultiplier: "0.5", overtimeMultiplier: "1", weeklyOffPaid: false, holidayPaid: false };

/** Share of a day's wage a status earns: present 1, half-day 0.5 (configurable), absent 0... */
export function dayFactor(status: AttendanceStatus, rules: LabourRules): Dec {
  switch (status) {
    case "PRESENT":
    case "PAID_LEAVE":
      return new D(1);
    case "HALF_DAY":
      return dec(rules.halfDayMultiplier);
    case "WEEKLY_OFF":
      return new D(rules.weeklyOffPaid ? 1 : 0);
    case "HOLIDAY":
      return new D(rules.holidayPaid ? 1 : 0);
    default:
      return new D(0);
  }
}

function daysInMonth(date: string): number {
  const [y, m] = date.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** A day's wage: the daily rate, or the monthly wage ÷ the days in that month. */
export function dayRate(wageType: LabourWageType, wageRate: DecimalInput, date: string): Dec {
  return wageType === "MONTHLY" ? money(dec(wageRate).div(daysInMonth(date))) : money(dec(wageRate));
}

export interface DayWage {
  dayRate: string;
  dayFactor: string;
  overtimeAmount: string;
  wageAmount: string;
}

/**
 * The wage for one attendance day. Overtime is only paid on a worked day
 * (present or half-day) and is hours × (day rate ÷ standard hours) × multiplier.
 */
export function attendanceWage(input: { status: AttendanceStatus; date: string; wageType: LabourWageType; wageRate: DecimalInput; overtimeHours?: DecimalInput | null }, rules: LabourRules): DayWage {
  const rate = dayRate(input.wageType, input.wageRate, input.date);
  const factor = dayFactor(input.status, rules);
  const worked = input.status === "PRESENT" || input.status === "HALF_DAY";
  const hours = worked ? dec(input.overtimeHours ?? 0) : new D(0);
  const std = dec(rules.standardHours);
  const overtime = hours.gt(0) && std.gt(0) ? money(rate.div(std).mul(hours).mul(dec(rules.overtimeMultiplier))) : new D(0);
  const basic = money(rate.mul(factor));
  return { dayRate: rate.toFixed(2), dayFactor: factor.toFixed(4), overtimeAmount: overtime.toFixed(2), wageAmount: basic.plus(overtime).toFixed(2) };
}

export interface PayrollAdjustment {
  kind: "ALLOWANCE" | "DEDUCTION";
  label: string;
  amount: string;
}

export interface PayrollDay {
  date: string;
  status: AttendanceStatus;
  dayRate: DecimalInput;
  dayFactor: DecimalInput;
  overtimeAmount: DecimalInput;
  overtimeHours?: DecimalInput | null;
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

/**
 * A period's wages from the stored attendance days (their own snapshots, never
 * today's wage), plus approved adjustments. Deductions can't make it negative.
 */
export function computePayroll(days: PayrollDay[], adjustments: PayrollAdjustment[] = []): PayrollCalc {
  const counts = Object.fromEntries(ATTENDANCE_STATUSES.map((s) => [s, 0])) as Record<AttendanceStatus, number>;
  let basic = new D(0);
  let overtime = new D(0);
  let paidDays = new D(0);
  let hours = new D(0);
  for (const d of days) {
    counts[d.status]++;
    basic = basic.plus(money(dec(d.dayRate).mul(dec(d.dayFactor))));
    overtime = overtime.plus(dec(d.overtimeAmount));
    paidDays = paidDays.plus(dec(d.dayFactor));
    hours = hours.plus(dec(d.overtimeHours ?? 0));
  }
  const allowances = adjustments.filter((a) => a.kind === "ALLOWANCE").reduce((s, a) => s.plus(dec(a.amount)), new D(0));
  const deductions = adjustments.filter((a) => a.kind === "DEDUCTION").reduce((s, a) => s.plus(dec(a.amount)), new D(0));
  const total = D.max(basic.plus(overtime).plus(allowances).minus(deductions), 0);
  return {
    counts,
    daysMarked: days.length,
    paidDays: paidDays.toFixed(2),
    overtimeHours: hours.toFixed(2),
    basic: money(basic).toFixed(2),
    overtime: money(overtime).toFixed(2),
    allowances: money(allowances).toFixed(2),
    deductions: money(deductions).toFixed(2),
    total: money(total).toFixed(2),
  };
}

/** A job worker's amount: rate × units (persons, days or hours; 1 for a per-job rate). */
export function jobWorkerAmount(rate: DecimalInput, units: DecimalInput): string {
  return money(dec(rate).mul(dec(units))).toFixed(2);
}

/**
 * What a worker is owed, from the four totals. Advances are money given ahead
 * of wages: they are never earnings, and only reduce what is owed once
 * recovered against wages.
 */
export function workerBalance(t: { earned: DecimalInput; paidWages: DecimalInput; advancesGiven: DecimalInput; advancesRecovered: DecimalInput }) {
  const outstandingWages = dec(t.earned).minus(dec(t.paidWages)).minus(dec(t.advancesRecovered));
  const advanceOutstanding = dec(t.advancesGiven).minus(dec(t.advancesRecovered));
  return {
    outstandingWages: money(outstandingWages).toFixed(2),
    advanceOutstanding: money(advanceOutstanding).toFixed(2),
    /** Positive: we owe the worker. Negative: the worker owes us (unrecovered advance). */
    net: money(outstandingWages.minus(advanceOutstanding)).toFixed(2),
  };
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

const timeInput = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30")
  .nullish()
  .transform((v) => v || null);
const positiveMoney = moneyInput.refine((v) => dec(v).gt(0), "Must be more than zero");

export const labourWorkerInput = z.object({
  name: z.string().trim().min(1, "Enter the worker's name").max(120),
  phone: phoneInput,
  address: optionalText(500),
  type: z.enum(LABOUR_TYPES),
  designation: optionalText(80),
  joiningDate: accountingDate.nullish(),
  photoUrl: optionalText(500),
  wageType: z.enum(LABOUR_WAGE_TYPES).default("DAILY"),
  wageRate: moneyInput.default("0"),
  payFrequency: z.enum(LABOUR_PAY_FREQUENCIES).default("MONTHLY"),
  outletId: z.string().min(1).nullish(),
  notes: optionalText(2000),
});
export type LabourWorkerInput = z.input<typeof labourWorkerInput>;

export const labourRulesInput = z.object({
  standardHours: decimalString({ min: 1, max: 24 }),
  halfDayMultiplier: decimalString({ min: 0, max: 1 }),
  overtimeMultiplier: decimalString({ min: 0, max: 5 }),
  weeklyOffPaid: z.boolean(),
  holidayPaid: z.boolean(),
});

export const attendanceEntryInput = z.object({
  workerId: z.string().min(1),
  status: z.enum(ATTENDANCE_STATUSES),
  inTime: timeInput,
  outTime: timeInput,
  overtimeHours: decimalString({ min: 0, max: 24 }).nullish(),
  remarks: optionalText(300),
});

export const attendanceSaveInput = z.object({
  date: accountingDate,
  outletId: z.string().min(1),
  entries: z.array(attendanceEntryInput).min(1).max(300),
  /** Why an already saved day is being changed (kept in the audit history). */
  reason: optionalText(300),
});

export const labourJobWorkerInput = z.object({
  workerId: z.string().min(1),
  rate: moneyInput,
  units: decimalString({ min: 0, max: 10_000 }).default("1"),
  remarks: optionalText(300),
});

export const labourJobInput = z
  .object({
    date: accountingDate,
    title: z.string().trim().min(1, "Give the job a title").max(160),
    description: optionalText(2000),
    outletId: z.string().min(1).nullish(),
    customerId: z.string().min(1).nullish(),
    documentId: z.string().min(1).nullish(),
    location: optionalText(500),
    wageType: z.enum(LABOUR_JOB_WAGE_TYPES).default("PER_PERSON"),
    extraExpenses: moneyInput.default("0"),
    status: z.enum(["DRAFT", "ASSIGNED", "IN_PROGRESS"]).default("ASSIGNED"),
    remarks: optionalText(2000),
    workers: z.array(labourJobWorkerInput).max(100).default([]),
  })
  .refine((j) => new Set(j.workers.map((w) => w.workerId)).size === j.workers.length, "A worker is listed twice on this job");
export type LabourJobInput = z.input<typeof labourJobInput>;

export const payrollAdjustmentInput = z.object({
  kind: z.enum(["ALLOWANCE", "DEDUCTION"]),
  label: z.string().trim().min(1, "Say what the adjustment is for").max(120),
  amount: positiveMoney,
});

export const payrollPreviewInput = z
  .object({
    outletId: z.string().min(1),
    workerIds: z.array(z.string().min(1)).max(300).optional(),
    from: accountingDate,
    to: accountingDate,
  })
  .refine((p) => p.from <= p.to, "The period ends before it starts");

export const payrollApproveInput = z
  .object({
    outletId: z.string().min(1),
    from: accountingDate,
    to: accountingDate,
    workers: z
      .array(z.object({ workerId: z.string().min(1), adjustments: z.array(payrollAdjustmentInput).max(20).default([]) }))
      .min(1)
      .max(300),
  })
  .refine((p) => p.from <= p.to, "The period ends before it starts");

export const labourPaymentInput = z
  .object({
    kind: z.enum(LABOUR_PAYMENT_KINDS),
    workerId: z.string().min(1),
    outletId: z.string().min(1).nullish(),
    accountId: z.string().min(1, "Choose the cash or bank account"),
    amount: positiveMoney,
    method: z.enum(LABOUR_PAYMENT_METHODS),
    reference: optionalText(120),
    notes: optionalText(1000),
    paidAt: accountingDate,
    /** Wages: what this payment settles. Must add up to the amount. Advances: none. */
    allocations: z
      .array(z.object({ payrollId: z.string().min(1).nullish(), jobWorkerId: z.string().min(1).nullish(), amount: positiveMoney }))
      .max(100)
      .default([]),
  })
  .refine((p) => p.allocations.every((a) => !!a.payrollId !== !!a.jobWorkerId), "Each line settles one payroll or one job")
  .refine((p) => (p.kind === "ADVANCE" ? p.allocations.length === 0 : p.allocations.length > 0), "Wages are paid against payrolls or jobs; an advance against nothing")
  .refine((p) => p.kind === "ADVANCE" || p.allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0)).eq(dec(p.amount)), "The lines must add up to the amount paid")
  .refine((p) => {
    const keys = p.allocations.map((a) => a.payrollId ?? `job:${a.jobWorkerId}`);
    return new Set(keys).size === keys.length;
  }, "The same wages appear twice in this payment");

export const advanceRecoveryInput = z.object({
  /** Recover from this worker's open advances (oldest first) against these dues. */
  allocations: z
    .array(z.object({ payrollId: z.string().min(1).nullish(), jobWorkerId: z.string().min(1).nullish(), amount: positiveMoney }))
    .min(1)
    .max(100)
    .refine((a) => a.every((x) => !!x.payrollId !== !!x.jobWorkerId), "Each line settles one payroll or one job"),
});

export const labourListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().trim().max(100).optional(),
  type: z.enum(LABOUR_TYPES).optional(),
  active: z.enum(["true", "false", "all"]).default("true"),
  outletId: z.string().optional(),
});

export const labourReportQuery = z.object({
  from: accountingDate,
  to: accountingDate,
  workerId: z.string().optional(),
  type: z.enum(LABOUR_TYPES).optional(),
  jobStatus: z.enum(LABOUR_JOB_STATUSES).optional(),
});
