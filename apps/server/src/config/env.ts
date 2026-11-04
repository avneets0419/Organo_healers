import { z } from "zod";

// Dashboard-pasted values often carry stray spaces or quotes; strip them.
const optionalText = z
  .string()
  .optional()
  .transform((v) => v?.trim().replace(/^(["'])(.*)\1$/, "$2").trim() || undefined);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  APP_URL: z.url().default("http://localhost:3000"),
  API_URL: z.url().default("http://localhost:4000"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRES_IN: z.string().default("7d"),
  BREVO_API_KEY: optionalText,
  BREVO_SENDER_EMAIL: optionalText,
  BREVO_SENDER_NAME: optionalText,
  PUPPETEER_EXECUTABLE_PATH: z.string().optional(),
  GROQ_API_KEY: optionalText,
  GROQ_MODEL: z.string().default("qwen/qwen3.8-27b"),
  /** Number of proxies in front of the API. Vercel (rewrite) + Render = 2, so req.ip is the visitor. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(1),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast with a readable message; never print secret values.
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";
export const corsOrigins = env.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
export const emailConfigured = Boolean(env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL);

// Brevo has two kinds of key; only the API key (xkeysib-) works with its REST API.
if (env.BREVO_API_KEY && !env.BREVO_API_KEY.startsWith("xkeysib-")) {
  console.warn(
    env.BREVO_API_KEY.startsWith("xsmtpsib-")
      ? "BREVO_API_KEY is an SMTP key (xsmtpsib-). Create an API key (xkeysib-) in Brevo > SMTP & API > API Keys."
      : "BREVO_API_KEY doesn't look like a Brevo API key (expected it to start with xkeysib-).",
  );
}
