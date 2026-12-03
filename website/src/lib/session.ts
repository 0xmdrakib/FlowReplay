import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { hasAdminAccess } from "@/lib/admin-access";

export async function getSession() {
  try {
    return await auth.api.getSession({ headers: await headers() });
  } catch {
    throw new Error("Could not verify the FlowReplay session.");
  }
}

export async function requireUser() {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  return session;
}

export async function requireAdmin() {
  const session = await requireUser();
  if (!await hasAdminAccess(session.user)) redirect("/dashboard");
  return session;
}
