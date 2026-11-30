# Labour management

There are two kinds of workers:

- **Regular** workers have a daily attendance register and are paid through payroll.
- **Occasional** workers are recorded on jobs: one-off work with one or more workers, each on their own wage.

Both appear in one worker directory (W-0001, W-0002…). A worker can switch from occasional to regular; their history stays.

## Wage rules

All wage maths lives in `packages/shared/src/labour.ts`. The register, payroll, reports and server all call it.

| Status | Pays |
|---|---|
| Present, Paid leave | 1 day |
| Half-day | 0.5 day (configurable) |
| Absent, Unpaid leave | 0 |
| Weekly off, Holiday | 0, unless set as paid |
| Overtime (worked days only) | hours × (day wage ÷ standard hours) × overtime multiplier |

- **Monthly wage:** a day's pay is the monthly wage ÷ the number of days in that month.
- **Changing the rules:** the rules are under Wage register › Wage rules (owner or admin only). A change applies only to days marked afterwards.
- **Saved days keep their pay:** each attendance day stores its own day rate, share of a day, overtime and wage. A later change to the worker's wage or the rules never rewrites a saved day.
- **Unmarked days** stay unmarked and are not paid. They are never treated as absent.

## Attendance

- **One record per worker per day.** It belongs to the outlet it was marked at.
- **Corrections** keep the day's original rate and go into the audit log with a reason. They are shown on the worker's Activity tab.
- **Not allowed:** future dates, days before the joining date, inactive workers on new days, and occasional workers.
- **Days in an approved payroll are locked.** To change one, revise that payroll (if it is unpaid) or add an adjustment to the next payroll.

## Payroll (wage register)

- **One payroll per worker, per outlet, per period.** It is built from that outlet's unlocked days, plus allowances and deductions with reasons.
- **Approval** freezes the amounts and day counts, locks the days, and posts the wages.
- **Overlaps** with another approved payroll for the same worker and outlet are refused, so a day can never be paid twice.
- **Revise** cancels an unpaid payroll with a reason. Its days unlock and the posting is reversed.

## Jobs

- **A job** has its title, date, outlet and wage basis (per person, per day, per job or per hour), with optional customer, invoice, location and other costs.
- **Workers on a job:** each has a rate and units, and their amount is rate × units.
- **Owed only once completed.** The wages are posted as contract labour at that point.
- **Cancel or reopen** is allowed only while nobody has been paid for the job.
- **"Other costs"** count towards job cost in reports but are not posted. Enter the actual bills under Expenses.

## Payments and advances

- **Wages:** a payment must be fully allocated to approved payroll or completed job lines. A line can't be paid beyond what is still owed.
- **Advance:** paid ahead of wages and never counted as earnings. **Recover advance** sets open advances (oldest first) against wages owed; no money moves.
- **Balance:** wages still owed = earned − paid − advances recovered.
- **Double-click protection:** the worker's row is locked while a payment saves, and an Idempotency-Key header is sent. Two simultaneous payments of the same wages: one succeeds.
- **Void, never delete:** a voided payment stays on record, its posting is reversed, and the wages become owed again.

## Books

The postings go through the existing posting service, one entry per source, with the outlet attributed. They only post on or after the books start date (2 Dec 2026). New system accounts are created on start; existing accounts are not touched.

| Event | Entry |
|---|---|
| Payroll approved | Dr 5130 Wages: Regular Labour / Cr 2210 Wages Payable |
| Job completed | Dr 5140 Contract Labour / Cr 2210 Wages Payable |
| Wages paid | Dr 2210 Wages Payable / Cr cash or bank |
| Advance paid | Dr 1160 Advances to Labour / Cr cash or bank |
| Advance recovered | Dr 2210 Wages Payable / Cr 1160 Advances to Labour |

## Permissions

All of these are checked on the server, and every record is checked against the user's outlets.

| Permission | Allows | Default roles |
|---|---|---|
| `labour:read` | View | Manager, Admin, Accountant, Viewer |
| `labour:write` | Workers, attendance, jobs | Manager, Admin |
| `labour:pay` | Approve or revise payroll, pay, advances, void | Admin, Accountant |

The owner has everything.

## Reports

These are on the Labour reports page, with CSV export (opens in Excel) and Print to PDF:

- daily attendance
- attendance summary
- worker-wise attendance
- wage register
- payments
- outstanding wages
- advances
- job expenses
- cost by outlet
- cost by customer
