import "server-only";

import { auth } from "@/lib/auth";
import { hasAdminAccess } from "@/lib/admin-access";
import { env } from "@/lib/env";
import { ApiError } from "@/lib/utils";

export async function requireApiUser(request: Request) {
  if (!["GET", "HEAD"].includes(request.method)
      && request.headers.get("origin") !== new URL(env.BETTER_AUTH_URL).origin) {
    throw new ApiError("INVALID_ORIGIN", "This request must come from the FlowReplay portal.", 403);
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) throw new ApiError("UNAUTHORIZED", "Sign in is required.", 401);
  return session;
}

export async function requireApiAdmin(request: Request) {
  const session = await requireApiUser(request);
  if (!await hasAdminAccess(session.user)) {
    throw new ApiError("FORBIDDEN", "Administrator access is required.", 403);
  }
  return session;
}
