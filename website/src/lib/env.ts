import "server-only";
import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.string().url().default("http://localhost:3000"),
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  ADMIN_EMAIL: z.string().default(""),
  ADMIN_GOOGLE_SUBJECT: z.string().regex(/^\d{1,64}$/).or(z.literal("")).default(""),
  LICENSE_JWT_SECRET: z.string().min(32),
  LICENSE_KEY_ENCRYPTION_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  REDEEM_CODE_PEPPER: z.string().min(32),
  NOWPAYMENTS_API_KEY: z.string().default(""),
  NOWPAYMENTS_IPN_SECRET: z.string().default(""),
  NOWPAYMENTS_API_URL: z.enum([
    "https://api-sandbox.nowpayments.io/v1",
    "https://api.nowpayments.io/v1",
  ]).default("https://api-sandbox.nowpayments.io/v1"),
  NEXT_PUBLIC_APP_URL: z.string().url().default("http://localhost:3000"),
  NEXT_PUBLIC_GITHUB_REPO: z.string().url().default("https://github.com/0xmdrakib/FlowReplay"),
  NEXT_PUBLIC_DOWNLOAD_URL: z.string().url().or(z.literal("")).default(""),
});

export const env = schema.parse({
  DATABASE_URL: process.env.DATABASE_URL,
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  ADMIN_GOOGLE_SUBJECT: process.env.ADMIN_GOOGLE_SUBJECT,
  LICENSE_JWT_SECRET: process.env.LICENSE_JWT_SECRET,
  LICENSE_KEY_ENCRYPTION_KEY: process.env.LICENSE_KEY_ENCRYPTION_KEY,
  REDEEM_CODE_PEPPER: process.env.REDEEM_CODE_PEPPER,
  NOWPAYMENTS_API_KEY: process.env.NOWPAYMENTS_API_KEY,
  NOWPAYMENTS_IPN_SECRET: process.env.NOWPAYMENTS_IPN_SECRET,
  NOWPAYMENTS_API_URL: process.env.NOWPAYMENTS_API_URL,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  NEXT_PUBLIC_GITHUB_REPO: process.env.NEXT_PUBLIC_GITHUB_REPO,
  NEXT_PUBLIC_DOWNLOAD_URL: process.env.NEXT_PUBLIC_DOWNLOAD_URL,
});

export const checkoutConfigured = Boolean(env.NOWPAYMENTS_API_KEY && env.NOWPAYMENTS_IPN_SECRET);
export const windowsReleaseUrl = `${env.NEXT_PUBLIC_GITHUB_REPO.replace(/\/+$/, "")}/releases/latest`;
