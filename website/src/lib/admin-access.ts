import "server-only";

import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { env } from "@/lib/env";

type Identity = { id: string; email: string; emailVerified: boolean };

export async function hasAdminAccess(user: Identity) {
  const email = env.ADMIN_EMAIL.trim().toLowerCase();
  const subject = env.ADMIN_GOOGLE_SUBJECT;
  if (!email || !subject || !user.emailVerified || user.email.toLowerCase() !== email) return false;

  const [account] = await db.select({ id: schema.account.id }).from(schema.account).where(and(
    eq(schema.account.userId, user.id),
    eq(schema.account.providerId, "google"),
    eq(schema.account.accountId, subject),
  )).limit(1);
  return Boolean(account);
}
