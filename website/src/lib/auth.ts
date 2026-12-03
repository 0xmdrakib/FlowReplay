import "server-only";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { db, schema } from "@/db";
import { env } from "@/lib/env";

const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

export const auth = betterAuth({
  appName: "FlowReplay",
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  logger: { disabled: true },
  database: drizzleAdapter(db, {
    provider: "pg",
    schema,
  }),
  socialProviders: googleConfigured
    ? {
        google: {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
        },
      }
    : {},
  trustedOrigins: [new URL(env.BETTER_AUTH_URL).origin],
  advanced: { cookiePrefix: "flowreplay", useSecureCookies: env.BETTER_AUTH_URL.startsWith("https://") },
  account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
  session: { cookieCache: { enabled: false } },
  plugins: [nextCookies()],
});

export const isGoogleConfigured = googleConfigured;
