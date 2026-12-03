import { verifyNowPaymentsSignature } from "@/lib/crypto";
import { processPaymentUpdate, readProviderPayment } from "@/lib/payments";
import { ApiError, apiError, readJson } from "@/lib/utils";

export async function POST(request: Request) {
  try {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError("INVALID_CALLBACK", "Invalid payment notification.", 400);
    }
    const payload = body as Record<string, unknown>;
    if (!verifyNowPaymentsSignature(payload, request.headers.get("x-nowpayments-sig"))) {
      throw new ApiError("INVALID_SIGNATURE", "Payment signature is invalid.", 401);
    }
    const terminal = ["finished", "refunded"].includes(String(payload.payment_status).toLowerCase());
    const verified = terminal ? await readProviderPayment(String(payload.payment_id || "")) : payload;
    if (verified.order_id !== payload.order_id
        || (terminal && verified.payment_status !== payload.payment_status)) {
      throw new ApiError("PAYMENT_UNVERIFIED", "The provider has not confirmed the notification yet.", 409);
    }
    const result = await processPaymentUpdate(verified);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
