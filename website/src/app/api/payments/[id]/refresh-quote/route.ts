import { z } from "zod";
import { refreshPaymentQuote } from "@/lib/payments";
import { requireApiUser } from "@/lib/session-api";
import { apiError } from "@/lib/utils";

export async function POST(
  request: Request,
  context: RouteContext<"/api/payments/[id]/refresh-quote">,
) {
  try {
    const session = await requireApiUser(request);
    const { id } = await context.params;
    return Response.json({ payment: await refreshPaymentQuote(session.user.id, z.string().uuid().parse(id)) });
  } catch (error) {
    return apiError(error);
  }
}
