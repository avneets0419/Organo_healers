# Invoice PDF performance

All measurements below were taken in the production Docker image (Chromium 156, Noto fonts), limited to **0.1 CPU and 512 MB** to match Render's free plan. Docker ran on an arm64 Mac (Render is x86-64), so treat the figures as relative, not exact.

Reproduce:

```
docker run --rm --cpus=0.1 --memory=512m … npx tsx scripts/pdf-bench.ts             # current service
docker run --rm --cpus=0.1 --memory=512m … npx tsx scripts/pdf-bench.ts --baseline  # old pipeline, stage by stage
```

## Why a PDF took 20–60 seconds

Chromium was starved for CPU, and it was being started much more often than needed:

| Stage (old pipeline, 0.1 CPU) | Time |
|---|---:|
| Start Chromium (multi-process) | 23–27 s |
| Open a new tab, for every PDF | 3.5–15.6 s |
| Load HTML (inline font + logo) | 2.3–13 s |
| `page.pdf()` | 4.4–21.5 s, growing with page count |
| Database, React render, QR code | under 1 s in total |

The browser also closed after 60 s idle, so almost every click paid the start-up cost. Total time was 59 s cold, and 11–32 s with the browser already open.

## What changed

- **Single-process Chromium:** starts in about 8–10 s instead of about 25 s.
- **One page, reused:** no new tab per PDF; on this Mac a reused page is ready in about 1 ms, against about 550 ms for a new tab.
- **Pre-warmed:** Chromium starts 15 s after the server boots (production only) and stays running.
  - Peak memory, Node and Chromium together, was 346 MB of 512 MB while printing a 9-page invoice.
  - It is restarted every 250 PDFs. `PDF_IDLE_CLOSE_MS` closes it when idle instead, and `PDF_PREWARM=false` turns pre-warming off.
- **Prefetch:**
  - Opening a document's actions menu calls `POST /api/documents/:id/pdf/prepare`, so Download or Print joins a render that is already running.
  - The send dialog already did this for email.
- **Cache keyed by content:** the key is a SHA-256 of the exact renderable document plus a template version.
  - An edit, a payment, a previous invoice on the bill being paid, or a new logo changes the key. The old key was the invoice's last-edit time only, which missed balances changing on other invoices.
  - Limits: 12 PDFs, 24 MB, 30 minutes. Failed renders are never cached.
- **Single-flight:** concurrent requests for the same content share one render. Download, Print, the public page and email all go through `documentPdf`.
- **No network in Chromium:** request interception blocks everything except `data:` URLs.
  - Logos are inlined server-side. Uploaded assets are cached in memory; external or relative logos are fetched once with a 4 s timeout, and remembered when unreachable.
- **Queue kept at one:** two PDFs in parallel took 8.0 s against 7.9 s in a row, and the first one finished later (6.2 s instead of 3.9 s). One at a time is faster for the person waiting.
- **Logging:** every request logs one `PDF_PERFORMANCE` line with these fields, and no customer data:
  - request ID and source
  - database time, asset/QR/React time
  - queue wait, browser launch and reuse, page setup
  - content and font readiness
  - `page.pdf()` time, size, page count
  - cache hit or shared render, blocked requests

The output is unchanged: same renderer, CSS, Geist font, A4 margins, repeating table headers, footer and page numbers. Dropping the embedded Geist font would save another 1–4 s per PDF, but it changes how invoices look, so it was left in.

## Before and after (0.1 CPU, 512 MB)

| Scenario | Before | After |
|---|---:|---:|
| First PDF, browser not running | 59 s | 31 s |
| First PDF after the server pre-warmed Chromium | 59 s | **6.2 s** |
| Small (3 items), warm | 11–31 s | 3.4 s |
| Medium (20 items), warm | 11 s | 5.4 s |
| Large (80 items, 4 pages), warm | 21 s | 10.6 s |
| Multi-page (200 items, 9 pages), warm | 32 s | 17.7 s |
| Same invoice again (cache) | 11+ s | 1 ms |
| 5 simultaneous requests, same invoice | 5 renders | 1 render, 7.7 s for all |
| 4 simultaneous, different invoices | about 4 × 11 s | 24 s for all, first done in about 6 s |
| Email attachment after a download | full render | 4 ms (cache) |
| Download 1.5 s after the menu opened | full render | 5.0 s (joined the prefetch) |

## Limits

- The 0.1 CPU is the ceiling. Large invoices still take about 10–18 s, because `page.pdf()` itself is CPU-bound.
- A cold start (after a crash, or the first minute after a free-plan wake-up) is still about 30 s.
- Render's Starter plan (0.5 CPU) would cut every figure here roughly fivefold. It is the only remaining large lever without changing the PDF engine.
