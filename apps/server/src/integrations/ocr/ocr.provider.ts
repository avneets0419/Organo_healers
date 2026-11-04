import { extractedPageSchema, type ExtractedPage } from "@organo/shared";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";

/**
 * Provider-independent page reader. A provider turns one page (image + the PDF's
 * text layer, when there is one) into the ExtractedPage structure, validated with
 * zod. It only reads: totals are re-checked by our own calculator afterwards, and
 * nothing is posted without a person approving it.
 */
export interface OcrPageInput {
  imageDataUrl: string;
  pdfText?: string | null;
  page: number;
  pageCount: number;
}

export interface OcrPageResult {
  page: ExtractedPage;
  raw: unknown;
  usage?: { inputTokens: number; outputTokens: number };
  model: string;
}

export interface OcrProvider {
  readonly name: string;
  readonly configured: boolean;
  readonly model: string;
  extractPage(input: OcrPageInput): Promise<OcrPageResult>;
}

export class OcrProviderError extends Error {
  constructor(
    message: string,
    public retryable = false,
  ) {
    super(message);
  }
}

export const PROMPT_VERSION = "2026-11-28.1";

const SYSTEM = `You read Indian purchase invoices (GST tax invoices, bills of supply, cash memos, receipts) for a plant nursery's bookkeeping.
Return only what is printed on THIS page, as JSON matching the schema.
Rules:
- Never invent a value. If something is not printed or not readable, use null and confidence 0.
- Copy numbers exactly as printed, without currency symbols or thousands separators (e.g. "12450.00").
- Dates as YYYY-MM-DD when you can read day, month and year; otherwise null.
- GSTIN is 15 characters; copy it character by character.
- One entry in "lines" per item row. Do not add subtotal, tax or total rows as items. Freight, packing or labour charged as rows are items.
- gstRate is the percentage for the row (e.g. "18"); if only CGST and SGST rates are printed, add them.
- confidence is your certainty from 0 to 1 that the value is exactly right.
- documentType: TAX_INVOICE, BILL_OF_SUPPLY, CASH_MEMO, RECEIPT, ESTIMATE, DELIVERY_CHALLAN or OTHER.
- If this page continues a multi-page invoice, return its item rows and any header or totals it shows; leave the rest null.`;

// JSON Schema for strict structured output: every property required, nullable via ["x","null"].
const fieldSchema = { type: "object", additionalProperties: false, required: ["value", "confidence"], properties: { value: { type: ["string", "null"] }, confidence: { type: "number" } } };
const obj = (keys: string[]) => ({ type: "object", additionalProperties: false, required: keys, properties: Object.fromEntries(keys.map((k) => [k, fieldSchema])) });
const nullableString = { type: ["string", "null"] };
const LINE_KEYS = ["name", "description", "hsnSac", "quantity", "unit", "mrp", "rate", "discount", "taxableAmount", "gstRate", "cgst", "sgst", "igst", "total", "confidence"];
export const PAGE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["documentType", "language", "vendor", "invoice", "lines", "totals", "payment", "notes"],
  properties: {
    documentType: { type: "string", enum: ["TAX_INVOICE", "BILL_OF_SUPPLY", "CASH_MEMO", "RECEIPT", "ESTIMATE", "DELIVERY_CHALLAN", "OTHER"] },
    language: { type: "string" },
    vendor: obj(["name", "gstin", "address", "phone", "email"]),
    invoice: obj(["number", "date", "dueDate", "poNumber", "placeOfSupply", "paymentTerms"]),
    lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: LINE_KEYS,
        properties: Object.fromEntries(LINE_KEYS.map((k) => [k, k === "name" ? { type: "string" } : k === "confidence" ? { type: "number" } : nullableString])),
      },
    },
    totals: obj(["subtotal", "discount", "taxable", "cgst", "sgst", "igst", "otherCharges", "roundOff", "grandTotal", "amountPaid", "balanceDue"]),
    payment: obj(["bankName", "accountNumber", "ifsc", "upiId", "reference"]),
    notes: nullableString,
  },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Strips a reasoning preamble and code fences some models add around JSON. */
export function jsonFromContent(content: string): unknown {
  const cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) throw new OcrProviderError("The reader didn't return any data for this page");
  return JSON.parse(cleaned.slice(start, end + 1));
}

/** Groq (OpenAI-compatible chat completions) with a vision model. Free tier: one page per request, paced. */
export class GroqOcrProvider implements OcrProvider {
  readonly name = "groq";
  constructor(
    private apiKey = env.GROQ_API_KEY,
    readonly model = env.GROQ_MODEL,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  get configured() {
    return !!this.apiKey;
  }

  async extractPage(input: OcrPageInput): Promise<OcrPageResult> {
    if (!this.apiKey) throw new OcrProviderError("Invoice scanning isn't set up: add GROQ_API_KEY to the server environment");
    const textLayer = input.pdfText?.trim() ? `\n\nThe PDF's own text for this page (exact, prefer it over the image for characters and numbers):\n"""\n${input.pdfText.trim().slice(0, 12_000)}\n"""` : "";
    const userText = `Page ${input.page} of ${input.pageCount}.${textLayer}`;
    const messages = [
      { role: "system", content: SYSTEM },
      { role: "user", content: [{ type: "text", text: userText }, { type: "image_url", image_url: { url: input.imageDataUrl } }] },
    ];
    let strict = true;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const body = {
        model: this.model,
        temperature: 0,
        max_completion_tokens: 6000,
        messages: strict ? messages : [...messages.slice(0, 1), { role: "system", content: `Reply with one JSON object only, matching this JSON Schema:\n${JSON.stringify(PAGE_JSON_SCHEMA)}` }, ...messages.slice(1)],
        response_format: strict ? { type: "json_schema", json_schema: { name: "invoice_page", strict: true, schema: PAGE_JSON_SCHEMA } } : { type: "json_object" },
      };
      let res: Response;
      try {
        res = await this.fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        if (attempt < 4) {
          await sleep(1500 * attempt);
          continue;
        }
        throw new OcrProviderError(`Couldn't reach the invoice reader: ${(err as Error).message}`, true);
      }
      const json = (await res.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string; code?: string };
      };
      if (res.status === 429) {
        // Free tier: wait for the window the API asks for (capped), then try again.
        const wait = Math.min(25, Number(res.headers.get("retry-after")) || 8 * attempt);
        logger.info({ wait, attempt }, "Groq rate limit; waiting");
        if (attempt < 4) {
          await sleep(wait * 1000);
          continue;
        }
        throw new OcrProviderError("The free scanning limit is used up for now. Try this page again in a minute.", true);
      }
      if (res.status === 400 && strict && /response_format|json_schema|schema/i.test(json.error?.message ?? "")) {
        strict = false; // the model doesn't take strict schemas with images: fall back to JSON mode + our validation
        continue;
      }
      if (res.status === 401) throw new OcrProviderError("The Groq API key was rejected. Check GROQ_API_KEY on the server.");
      if (!res.ok) {
        if (res.status >= 500 && attempt < 4) {
          await sleep(2000 * attempt);
          continue;
        }
        throw new OcrProviderError(`The invoice reader returned an error: ${json.error?.message ?? res.status}`, res.status >= 500);
      }
      const content = json.choices?.[0]?.message?.content ?? "";
      let parsed: unknown;
      try {
        parsed = jsonFromContent(content);
      } catch (err) {
        if (attempt < 4) continue;
        throw err instanceof OcrProviderError ? err : new OcrProviderError("The reader's answer wasn't valid data");
      }
      const result = extractedPageSchema.safeParse(parsed);
      if (!result.success) {
        if (attempt < 4) continue;
        throw new OcrProviderError(`The reader's answer didn't match the expected structure (${result.error.issues[0]?.path.join(".")})`);
      }
      return {
        page: result.data,
        raw: { content, strict },
        usage: { inputTokens: json.usage?.prompt_tokens ?? 0, outputTokens: json.usage?.completion_tokens ?? 0 },
        model: this.model,
      };
    }
    throw new OcrProviderError("The invoice reader didn't answer", true);
  }
}

let provider: OcrProvider = new GroqOcrProvider();
export const ocrProvider = () => provider;
/** Tests swap in a recorded-response provider. */
export function setOcrProvider(p: OcrProvider) {
  provider = p;
}
