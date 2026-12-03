import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { checkoutConfigured, env } from "@/lib/env";
import { grantPlan, type GrantPlan } from "@/lib/license-service";
import { ApiError } from "@/lib/utils";

const PLAN_PRICE_CENTS: Record<GrantPlan, number> = {
  annual: 2000,
  lifetime: 3000,
};
const TERMINAL_STATUSES = new Set([
  "finished",
  "partially_paid",
  "failed",
  "refunded",
  "expired",
  "cancelled",
  "canceled",
]);
const POLL_INTERVAL_MS = 5_000;
const QUOTE_REFRESH_INTERVAL_MS = 20_000;
const PAYMENT_LIFETIME_MS = 20 * 60 * 1000;
const PAYMENT_STATUSES = new Set([...TERMINAL_STATUSES, "waiting", "confirming", "confirmed", "sending", "spending"]);

type NowPaymentsCurrencyResponse = {
  currencies?: unknown[];
  selectedCurrencies?: unknown[];
};

type NowPaymentsPayment = Record<string, unknown> & {
  payment_id?: string | number;
  payment_status?: string;
  pay_address?: string;
  price_amount?: string | number;
  price_currency?: string;
  pay_amount?: string | number;
  pay_currency?: string;
  order_id?: string;
  network?: string;
  payin_extra_id?: string | null;
  expiration_estimate_date?: string;
  valid_until?: string;
  created_at?: string;
  message?: string;
};

export type StablecoinOption = {
  code: string;
  asset: "USDT" | "USDC";
  network: string;
  label: string;
};

export type EmbeddedPayment = {
  id: string;
  plan: string;
  amountUsdCents: number;
  status: string;
  payCurrency: string | null;
  payAmount: string | null;
  payAddress: string | null;
  payinExtraId: string | null;
  network: string | null;
  expiresAt: string | null;
  createdAt: string;
};

let currencyCache: { value: StablecoinOption[]; expiresAt: number } | null = null;

export function planPriceCents(plan: GrantPlan) {
  return PLAN_PRICE_CENTS[plan];
}

export function shouldApplyPaymentGrant(status: string, grantAppliedAt: Date | null) {
  return status.toLowerCase() === "finished" && !grantAppliedAt;
}

export function canReconcilePayment(status: string, grantAppliedAt: Date | null) {
  const normalized = status.toLowerCase();
  return !TERMINAL_STATUSES.has(normalized) || (normalized === "finished" && !grantAppliedAt);
}

export function paymentAmountMatches(
  payload: Record<string, unknown>,
  expectedUsdCents: number,
) {
  const amount = payload.price_amount;
  const callbackUsd = typeof amount === "number" || typeof amount === "string" ? Number(amount) : NaN;
  return (
    String(payload.price_currency || "").toLowerCase() === "usd" &&
    Number.isFinite(callbackUsd) &&
    callbackUsd === expectedUsdCents / 100
  );
}

export function paymentCurrencyMatches(payload: Record<string, unknown>, expected: string | null) {
  if (!expected) return false;
  return String(payload.pay_currency || "").toLowerCase() === expected.toLowerCase();
}

export function paymentReceivedAmountCovers(
  payload: Record<string, unknown>,
  expectedPayAmount: string | null,
) {
  if (!expectedPayAmount) return false;
  const expected = Number(expectedPayAmount);
  const amount = payload.actually_paid;
  const received = typeof amount === "number" || typeof amount === "string" ? Number(amount) : NaN;
  if (!Number.isFinite(expected) || expected <= 0) return false;
  return Number.isFinite(received) && received >= expected;
}

function nowPaymentsUrl(path: string) {
  return `${env.NOWPAYMENTS_API_URL.replace(/\/$/, "")}${path}`;
}

function nowPaymentsHeaders() {
  if (!checkoutConfigured) {
    throw new ApiError(
      "PAYMENTS_NOT_CONFIGURED",
      "Checkout is not configured yet. Contact the administrator for an access code.",
      503,
    );
  }
  return { "Content-Type": "application/json", "x-api-key": env.NOWPAYMENTS_API_KEY };
}

function currencyCode(value: unknown) {
  if (typeof value === "string") return value.toLowerCase();
  if (!value || typeof value !== "object") return "";
  const item = value as Record<string, unknown>;
  return String(item.code || item.currency || item.ticker || "").toLowerCase();
}

const popularStablecoinNetworks = [
  ["Base", "basechain"],
  ["Ethereum (ERC-20)", "eth", "erc20", "ethereum"],
  ["BNB Smart Chain (BEP-20)", "bsc", "bep20", "bnbsmartchain", "bnbchain"],
  ["Tron (TRC-20)", "trx", "trc20", "tron"],
  ["Solana", "sol"],
  ["Arbitrum", "arb", "arbitrumone"],
  ["Polygon", "matic", "polygonpos"],
  ["Optimism", "op"],
] as const;

const popularNetworkRank = new Map<string, number>(popularStablecoinNetworks.map(([name], rank) => [name, rank]));
const networkNames = new Map<string, string>([
  ...popularStablecoinNetworks,
  ["Avalanche C-Chain", "avaxc"],
  ["Algorand", "algo"],
  ["TON"],
].flatMap(([name, ...aliases]) => [name.toLowerCase().replace(/[^a-z0-9]/g, ""), ...aliases]
  .map((alias) => [alias, name] as const)));

function currencyNetwork(value: unknown, code: string) {
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    const explicit = String(item.network || item.network_name || item.chain || "").trim();
    if (explicit) return networkNames.get(explicit.toLowerCase().replace(/[^a-z0-9]/g, "")) ?? explicit;
  }
  const suffix = code.replace(/^usd[tc]/, "");
  return networkNames.get(suffix) ?? (suffix ? suffix.toUpperCase() : "Native network");
}

export function stablecoinOptions(values: unknown[]) {
  const options = values.flatMap<StablecoinOption>((value) => {
    const code = currencyCode(value);
    const match = code.match(/^(usdt|usdc)[a-z0-9]{0,24}$/);
    if (!match) return [];
    const asset = match[1].toUpperCase() as "USDT" | "USDC";
    const network = currencyNetwork(value, code);
    return [{ code, asset, network, label: `${asset} - ${network}` }];
  });
  return Array.from(new Map(options.map((option) => [option.code, option])).values()).sort(
    (left, right) =>
      (popularNetworkRank.get(left.network) ?? popularNetworkRank.size) -
      (popularNetworkRank.get(right.network) ?? popularNetworkRank.size) ||
      left.asset.localeCompare(right.asset) || left.network.localeCompare(right.network),
  );
}

async function fetchCurrencyList(path: string) {
  try {
    const response = await fetch(nowPaymentsUrl(path), {
      headers: nowPaymentsHeaders(),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const payload = (await response.json().catch(() => ({}))) as NowPaymentsCurrencyResponse | unknown[];
    if (Array.isArray(payload)) return payload;
    return payload.selectedCurrencies || payload.currencies || [];
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return null;
  }
}

export async function getStablecoinOptions() {
  if (currencyCache && currencyCache.expiresAt > Date.now()) return currencyCache.value;

  const [merchant, detailed] = await Promise.all([
    fetchCurrencyList("/merchant/coins"),
    fetchCurrencyList("/full-currencies"),
  ]);
  if (!merchant) {
    throw new ApiError(
      "PAYMENT_CURRENCIES_UNAVAILABLE",
      "Unable to load the merchant's enabled payment networks.",
      503,
    );
  }
  const detailByCode = new Map((detailed || []).map((item) => [currencyCode(item), item]));
  const source = merchant.map((item) => detailByCode.get(currencyCode(item)) || item);
  const options = stablecoinOptions(source);
  if (!options.length) {
    throw new ApiError(
      "PAYMENT_CURRENCIES_UNAVAILABLE",
      "No USDT or USDC networks are enabled for this merchant account.",
      503,
    );
  }
  currencyCache = { value: options, expiresAt: Date.now() + 5 * 60 * 1000 };
  return options;
}

function quoteExpiry(payload: NowPaymentsPayment) {
  const deadlines = [payload.expiration_estimate_date, payload.valid_until]
    .map((value) => Date.parse(value || ""))
    .filter(Number.isFinite);
  return deadlines.length ? new Date(Math.min(...deadlines)) : null;
}

function paymentExpiry(payload: NowPaymentsPayment) {
  const created = Date.parse(payload.created_at || "");
  return quoteExpiry(payload) ?? new Date((Number.isFinite(created) ? created : Date.now()) + PAYMENT_LIFETIME_MS);
}

function paymentIpnUrl() {
  return `${env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "")}/api/payments/nowpayments/ipn`;
}

export async function createEmbeddedPayment(
  userId: string,
  plan: GrantPlan,
  payCurrency: string,
) {
  const options = await getStablecoinOptions();
  const selected = options.find((option) => option.code === payCurrency.toLowerCase());
  if (!selected) {
    throw new ApiError("UNSUPPORTED_PAYMENT_CURRENCY", "Choose an available USDT or USDC network.", 400);
  }

  const id = randomUUID();
  const orderId = `fr_${id}`;
  const amountUsdCents = planPriceCents(plan);
  const existing = await db.transaction(async (tx) => {
    await tx.execute(sql`select id from "user" where id = ${userId} for update`);
    const [pending] = await tx.select().from(schema.payments).where(and(
      eq(schema.payments.userId, userId),
      eq(schema.payments.plan, plan),
      eq(schema.payments.payCurrency, selected.code),
      sql`(${schema.payments.status} in ('waiting', 'confirming', 'confirmed', 'sending', 'spending') or
        ${schema.payments.status} = 'creating' and ${schema.payments.createdAt} > now() - interval '30 seconds')`,
    )).orderBy(desc(schema.payments.createdAt)).limit(1);
    if (pending?.payAddress) return paymentDto(pending);
    if (pending) throw new ApiError("PAYMENT_PENDING", "Checkout is being created. Try again shortly.", 409);
    const attempts = await tx.select({ id: schema.payments.id }).from(schema.payments).where(and(
      eq(schema.payments.userId, userId),
      gt(schema.payments.createdAt, new Date(Date.now() - 60_000)),
    )).limit(4);
    if (attempts.length >= 4) throw new ApiError("CHECKOUT_RATE_LIMIT", "Wait a minute before creating another checkout.", 429);
    await tx.insert(schema.payments).values({
      id, orderId, userId, plan, amountUsdCents,
      payCurrency: selected.code,
      network: selected.network,
      status: "creating",
    });
    return null;
  });
  if (existing) return existing;

  try {
    const response = await fetch(nowPaymentsUrl("/payment"), {
      method: "POST",
      headers: nowPaymentsHeaders(),
      body: JSON.stringify({
        price_amount: amountUsdCents / 100,
        price_currency: "usd",
        pay_currency: selected.code,
        order_id: orderId,
        order_description:
          plan === "lifetime"
            ? "FlowReplay lifetime hosted access"
            : "FlowReplay annual hosted access",
        ipn_callback_url: paymentIpnUrl(),
        is_fixed_rate: false,
        is_fee_paid_by_user: false,
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const payload = (await response.json().catch(() => ({}))) as NowPaymentsPayment;
    const providerId = String(payload.payment_id || "");
    if (!response.ok || !/^\d{1,30}$/.test(providerId) || typeof payload.pay_address !== "string"
        || !payload.pay_address || !Number.isFinite(Number(payload.pay_amount)) || Number(payload.pay_amount) <= 0) {
      throw new Error(payload.message || `NOWPayments returned ${response.status}.`);
    }
    if (payload.order_id !== orderId) {
      throw new Error("NOWPayments returned a mismatched order ID.");
    }
    if (!paymentAmountMatches(payload, amountUsdCents) || !paymentCurrencyMatches(payload, selected.code)) {
      throw new Error("NOWPayments returned mismatched payment details.");
    }

    const expiresAt = paymentExpiry(payload);
    await db
      .update(schema.payments)
      .set({
        providerPaymentId: providerId,
        status: "waiting",
        payCurrency: String(payload.pay_currency).toLowerCase(),
        payAmount: String(payload.pay_amount),
        payAddress: String(payload.pay_address),
        payinExtraId: payload.payin_extra_id ? String(payload.payin_extra_id) : null,
        network: payload.network ? String(payload.network) : selected.network,
        paymentExpiresAt: expiresAt,
        raw: payload,
        updatedAt: new Date(),
      })
      .where(eq(schema.payments.id, id));
    return paymentDto({
      id,
      plan,
      amountUsdCents,
      status: "waiting",
      payCurrency: String(payload.pay_currency).toLowerCase(),
      payAmount: String(payload.pay_amount),
      payAddress: String(payload.pay_address),
      payinExtraId: payload.payin_extra_id ? String(payload.payin_extra_id) : null,
      network: payload.network ? String(payload.network) : selected.network,
      paymentExpiresAt: expiresAt,
      createdAt: new Date(),
    });
  } catch {
    await db
      .update(schema.payments)
      .set({
        status: "failed",
        raw: { error: "Payment creation failed" },
        updatedAt: new Date(),
      })
      .where(eq(schema.payments.id, id));
    throw new ApiError("PAYMENT_PROVIDER_ERROR", "Unable to create checkout right now.", 502);
  }
}

function quoteMetadata(value: unknown) {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const previousAmounts = Array.isArray(raw.flowReplayPreviousQuoteAmounts)
    ? raw.flowReplayPreviousQuoteAmounts.filter((amount): amount is string => typeof amount === "string")
    : [];
  return {
    flowReplayPreviousQuoteAmounts: previousAmounts,
    flowReplayQuoteRefreshAt: typeof raw.flowReplayQuoteRefreshAt === "number" ? raw.flowReplayQuoteRefreshAt : 0,
  };
}

function unfunded(payload: NowPaymentsPayment) {
  const amount = payload.actually_paid;
  return amount === 0 || (typeof amount === "string" && /^0+(?:\.0+)?$/.test(amount));
}

function refreshedQuote(payload: NowPaymentsPayment, payment: PaymentRow) {
  const expiry = quoteExpiry(payload);
  const amount = Number(payload.pay_amount);
  if (payload.pay_address !== payment.payAddress || !payment.payAddress || !payment.paymentExpiresAt
    || !expiry || expiry <= payment.paymentExpiresAt || !Number.isFinite(amount) || amount <= 0
    || (typeof payload.pay_amount !== "number" && typeof payload.pay_amount !== "string")) return null;
  return { payAmount: String(payload.pay_amount), paymentExpiresAt: expiry };
}

export async function processPaymentUpdate(payload: NowPaymentsPayment, fromProviderStatus = false) {
  const orderId = String(payload.order_id || "");
  const providerStatus = String(payload.payment_status || "").toLowerCase();
  if (!/^fr_[0-9a-f-]{36}$/.test(orderId) || !PAYMENT_STATUSES.has(providerStatus)) {
    throw new ApiError("INVALID_CALLBACK", "Payment callback is missing required fields.", 400);
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`select id from payments where order_id = ${orderId} for update`);
    const [payment] = await tx
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.orderId, orderId))
      .limit(1);
    if (!payment) throw new ApiError("PAYMENT_NOT_FOUND", "Payment order was not found.", 404);

    const providerPaymentId = payload.payment_id ? String(payload.payment_id) : null;
    if (!payment.providerPaymentId) {
      throw new ApiError("PAYMENT_PENDING", "The payment order is not ready. Retry the notification.", 409);
    }
    if (providerPaymentId !== payment.providerPaymentId) {
      throw new ApiError("PAYMENT_ID_MISMATCH", "Payment ID does not match the order.", 400);
    }
    if (!paymentAmountMatches(payload, payment.amountUsdCents) || !paymentCurrencyMatches(payload, payment.payCurrency)) {
      throw new ApiError("PAYMENT_DETAILS_MISMATCH", "Payment amount or currency does not match the order.", 400);
    }
    if (payment.status === "refunded" || (payment.grantAppliedAt && providerStatus !== "refunded")) {
      return { granted: false, duplicate: Boolean(payment.grantAppliedAt) };
    }
    if (TERMINAL_STATUSES.has(payment.status) && !TERMINAL_STATUSES.has(providerStatus)) {
      return { granted: false, duplicate: false };
    }
    if (providerStatus === "waiting" && ["confirming", "confirmed", "sending", "spending"].includes(payment.status)) {
      return { granted: false, duplicate: false };
    }
    const now = new Date();
    const metadata = quoteMetadata(payment.raw);
    const revised = metadata.flowReplayQuoteRefreshAt ? refreshedQuote(payload, payment) : null;
    const recoverQuote = fromProviderStatus && payment.status === "waiting" && providerStatus === "waiting"
      && payment.paymentExpiresAt && payment.paymentExpiresAt <= now && unfunded(payload)
      && revised && revised.paymentExpiresAt > now ? revised : null;
    if (recoverQuote && payment.payAmount) {
      metadata.flowReplayPreviousQuoteAmounts.push(payment.payAmount);
    }

    await tx
      .update(schema.payments)
      .set({
        status: providerStatus,
        raw: { ...payload, ...metadata },
        ...recoverQuote,
        updatedAt: now,
        finishedAt: providerStatus === "finished" ? payment.finishedAt ?? now : payment.finishedAt,
      })
      .where(eq(schema.payments.id, payment.id));

    if (!shouldApplyPaymentGrant(providerStatus, payment.grantAppliedAt)) {
      return { granted: false, duplicate: Boolean(payment.grantAppliedAt) };
    }
    const priorQuoteAmount = metadata.flowReplayPreviousQuoteAmounts
      .find((amount) => Number(amount) === Number(payload.pay_amount));
    // A transfer sent during a refresh can settle against the earlier provider quote.
    const expectedAmount = revised?.payAmount ?? priorQuoteAmount ?? payment.payAmount;
    if (!paymentReceivedAmountCovers(payload, expectedAmount)) {
      throw new ApiError("PAYMENT_UNDERPAID", "The received crypto amount is below the order amount.", 400);
    }

    await grantPlan(tx, {
      userId: payment.userId,
      plan: payment.plan as GrantPlan,
      actor: "nowpayments",
      source: "payment",
      detail: { paymentId: payment.id, providerPaymentId, orderId },
    });
    await tx
      .update(schema.payments)
      .set({ grantAppliedAt: now, finishedAt: payment.finishedAt ?? now, updatedAt: now })
      .where(eq(schema.payments.id, payment.id));
    return { granted: true, duplicate: false };
  });
}

export async function readProviderPayment(providerPaymentId: string) {
  if (!/^\d{1,30}$/.test(providerPaymentId)) {
    throw new ApiError("INVALID_PAYMENT_ID", "The payment ID is invalid.", 400);
  }
  const response = await fetch(nowPaymentsUrl(`/payment/${providerPaymentId}`), {
    headers: nowPaymentsHeaders(),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  const payload = (await response.json().catch(() => ({}))) as NowPaymentsPayment;
  if (!response.ok || String(payload.payment_id) !== providerPaymentId) {
    throw new ApiError("PAYMENT_PROVIDER_ERROR", "Unable to verify this payment with NOWPayments.", 502);
  }
  return payload;
}

type PaymentRow = typeof schema.payments.$inferSelect;

function paymentDto(payment: Pick<PaymentRow,
  "id" | "plan" | "amountUsdCents" | "status" | "payCurrency" | "payAmount" |
  "payAddress" | "payinExtraId" | "network" | "paymentExpiresAt" | "createdAt"
>): EmbeddedPayment {
  return {
    id: payment.id,
    plan: payment.plan,
    amountUsdCents: payment.amountUsdCents,
    status: payment.status,
    payCurrency: payment.payCurrency,
    payAmount: payment.payAmount,
    payAddress: payment.payAddress,
    payinExtraId: payment.payinExtraId,
    network: payment.network,
    expiresAt: payment.paymentExpiresAt?.toISOString() || null,
    createdAt: payment.createdAt.toISOString(),
  };
}

async function findPayment(paymentId: string, userId?: string) {
  const where = userId
    ? and(eq(schema.payments.id, paymentId), eq(schema.payments.userId, userId))
    : eq(schema.payments.id, paymentId);
  const [payment] = await db.select().from(schema.payments).where(where).limit(1);
  if (!payment) throw new ApiError("PAYMENT_NOT_FOUND", "Payment was not found.", 404);
  return payment;
}

export async function reconcilePayment(
  paymentId: string,
  options: { userId?: string; force?: boolean } = {},
) {
  let payment = await findPayment(paymentId, options.userId);
  const recentlyPolled = payment.lastPolledAt && Date.now() - payment.lastPolledAt.getTime() < POLL_INTERVAL_MS;
  if (!options.force && (!canReconcilePayment(payment.status, payment.grantAppliedAt) || recentlyPolled)) {
    return { payment: paymentDto(payment), granted: false, duplicate: Boolean(payment.grantAppliedAt) };
  }
  if (!payment.providerPaymentId) {
    throw new ApiError("PAYMENT_PENDING", "The provider has not assigned a payment ID yet.", 409);
  }

  const payload = await readProviderPayment(payment.providerPaymentId);
  if (payload.order_id !== payment.orderId) {
    throw new ApiError("PAYMENT_ORDER_MISMATCH", "The provider returned a different order.", 502);
  }
  await db
    .update(schema.payments)
    .set({ lastPolledAt: new Date() })
    .where(eq(schema.payments.id, payment.id));
  const result = await processPaymentUpdate(payload, true);
  payment = await findPayment(paymentId, options.userId);
  return { payment: paymentDto(payment), ...result };
}

export async function refreshPaymentQuote(userId: string, paymentId: string) {
  let payment = await findPayment(paymentId, userId);
  const now = new Date();
  if (payment.status !== "waiting" || !payment.providerPaymentId) return paymentDto(payment);
  if (!payment.paymentExpiresAt || payment.paymentExpiresAt > now) return paymentDto(payment);

  const claimed = await db.update(schema.payments).set({
    raw: sql`coalesce(${schema.payments.raw}, '{}'::jsonb) || ${JSON.stringify({ flowReplayQuoteRefreshAt: now.getTime() })}::jsonb`,
  }).where(and(
    eq(schema.payments.id, payment.id),
    eq(schema.payments.status, "waiting"),
    eq(schema.payments.paymentExpiresAt, payment.paymentExpiresAt),
    sql`coalesce((${schema.payments.raw}->>'flowReplayQuoteRefreshAt')::bigint, 0) <= ${now.getTime() - QUOTE_REFRESH_INTERVAL_MS}`,
  )).returning({ id: schema.payments.id });
  if (!claimed.length) {
    const current = await findPayment(paymentId, userId);
    if (current.status !== "waiting" || (current.paymentExpiresAt && current.paymentExpiresAt > now)) return paymentDto(current);
    throw new ApiError("QUOTE_REFRESH_COOLDOWN", "Wait a moment before refreshing the payment quote again.", 429);
  }

  const providerId = payment.providerPaymentId;
  const latest = await readProviderPayment(providerId);
  if (latest.order_id !== payment.orderId) {
    throw new ApiError("PAYMENT_ORDER_MISMATCH", "The provider returned a different order.", 502);
  }
  await processPaymentUpdate(latest, true);
  payment = await findPayment(paymentId, userId);
  if (payment.status !== "waiting" || !payment.paymentExpiresAt || payment.paymentExpiresAt > new Date()) {
    return paymentDto(payment);
  }
  if (!unfunded(latest) || !payment.payAddress || latest.pay_address !== payment.payAddress) {
    throw new ApiError("PAYMENT_TRANSFER_PENDING", "A new quote is unavailable while the provider checks for a transfer.", 409);
  }

  const response = await fetch(nowPaymentsUrl(`/payment/${providerId}/update-merchant-estimate`), {
    method: "POST",
    headers: nowPaymentsHeaders(),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  const estimate = (await response.json().catch(() => ({}))) as NowPaymentsPayment & { id?: string | number };
  const updatedQuote = refreshedQuote({ ...estimate, pay_address: latest.pay_address }, payment);
  if (!response.ok || String(estimate.id) !== providerId || !updatedQuote || updatedQuote.paymentExpiresAt <= new Date()) {
    throw new ApiError("QUOTE_UNAVAILABLE", "The provider could not refresh this quote. Check the payment status and try again.", 502);
  }

  const metadata = quoteMetadata(payment.raw);
  if (payment.payAmount) metadata.flowReplayPreviousQuoteAmounts.push(payment.payAmount);
  await db.update(schema.payments).set({
    ...updatedQuote,
    raw: sql`coalesce(${schema.payments.raw}, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb`,
    updatedAt: new Date(),
  }).where(and(
    eq(schema.payments.id, payment.id),
    eq(schema.payments.status, "waiting"),
    eq(schema.payments.paymentExpiresAt, payment.paymentExpiresAt),
    sql`(${schema.payments.raw}->>'flowReplayQuoteRefreshAt')::bigint = ${now.getTime()}`,
  ));
  return paymentDto(await findPayment(paymentId, userId));
}
