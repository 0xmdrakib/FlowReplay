"use client";

import { Modal } from "@/components/modal";
import {
  CalendarDays,
  Check,
  Clipboard,
  Clock3,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Laptop,
  LoaderCircle,
  LockKeyhole,
  Network,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Unplug,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { useEffect, useState } from "react";
import QRCode from "qrcode";

type License = {
  id: string;
  plan: string;
  status: string;
  expires_at: string | null;
  maskedKey: string;
  lease: {
    deviceId: string;
    appVersion: string | null;
    machineInfo: unknown;
    lastHeartbeatAt: string;
    leaseExpiresAt: string;
    online: boolean;
  } | null;
} | null;

type Payment = {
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

type CurrencyOption = {
  code: string;
  asset: "USDT" | "USDC";
  network: string;
  label: string;
};

const RETRYABLE_PAYMENT_STATUSES = ["failed", "expired", "cancelled", "canceled"];
const TERMINAL_PAYMENT_STATUSES = [
  "finished",
  "partially_paid",
  "refunded",
  ...RETRYABLE_PAYMENT_STATUSES,
];

export function PortalClient({
  license,
  payments,
  downloadUrl,
  checkoutEnabled,
  sourceUrl,
}: {
  license: License;
  payments: Payment[];
  downloadUrl: string;
  checkoutEnabled: boolean;
  sourceUrl: string;
}) {
  const router = useRouter();
  const [revealedKey, setRevealedKey] = useState("");
  const [keyVisible, setKeyVisible] = useState(false);
  const [redeemValue, setRedeemValue] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ message: string; error?: boolean } | null>(null);
  const [currencies, setCurrencies] = useState<CurrencyOption[]>([]);
  const [checkoutState, setCheckoutState] = useState<{ plan: "annual" | "lifetime"; payment?: Payment } | null>(null);
  const [selectedCurrency, setSelectedCurrency] = useState("");
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState("");
  const paymentId = checkoutState?.payment?.id;
  const paymentStatus = checkoutState?.payment?.status;
  const paymentExpiresAt = checkoutState?.payment?.expiresAt;
  const paymentAddress = checkoutState?.payment?.payAddress;
  const refreshingQuote = busy === "checkout-refresh";
  const checkoutBusy = busy === "checkout-create" || refreshingQuote || busy.startsWith("currencies-");

  function showError(error: unknown) {
    setNotice({ message: error instanceof Error ? error.message : "Something went wrong.", error: true });
  }

  async function request(path: string, init?: RequestInit) {
    const response = await fetch(path, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Request failed.");
    return data;
  }

  async function revealKey() {
    if (keyVisible) {
      setKeyVisible(false);
      return;
    }
    setBusy("key");
    try {
      if (!revealedKey) {
        const data = await request("/api/portal/license-key");
        setRevealedKey(data.key);
      }
      setKeyVisible(true);
    } catch (error) {
      showError(error);
    } finally {
      setBusy("");
    }
  }

  async function copyKey() {
    try {
      let value = revealedKey;
      if (!value) {
        const data = await request("/api/portal/license-key");
        value = data.key;
        setRevealedKey(value);
      }
      await navigator.clipboard.writeText(value);
      setNotice({ message: "License key copied." });
    } catch (error) {
      showError(error);
    }
  }

  async function openCheckout(plan: "annual" | "lifetime") {
    setBusy(`currencies-${plan}`);
    setNotice(null);
    try {
      const data = await request("/api/payments/currencies");
      setCurrencies(data.currencies as CurrencyOption[]);
      setSelectedCurrency("");
      setQr("");
      setCopied("");
      setCheckoutState({ plan });
    } catch (error) {
      showError(error);
    } finally {
      setBusy("");
    }
  }

  function resumeCheckout(payment: Payment) {
    setCheckoutState({ plan: payment.plan === "lifetime" ? "lifetime" : "annual", payment });
    setNotice(null);
  }

  async function createCheckout() {
    if (!checkoutState || !selectedCurrency) return;
    setBusy("checkout-create");
    setNotice(null);
    try {
      const data = await request("/api/payments/checkout", {
        method: "POST",
        body: JSON.stringify({ plan: checkoutState.plan, payCurrency: selectedCurrency }),
      });
      setCheckoutState({ ...checkoutState, payment: data.payment });
      router.refresh();
    } catch (error) {
      showError(error);
    } finally {
      setBusy("");
    }
  }

  async function refreshQuote() {
    if (!paymentId || checkoutBusy) return;
    setBusy("checkout-refresh");
    setNotice(null);
    setCopied("");
    try {
      const { payment } = await request(`/api/payments/${paymentId}/refresh-quote`, { method: "POST" });
      setCheckoutState((current) => current?.payment?.id === paymentId ? { ...current, payment } : current);
      router.refresh();
    } catch (error) {
      showError(error);
    } finally {
      setBusy("");
    }
  }

  function closeCheckout() {
    if (checkoutBusy) return;
    setCheckoutState(null);
    setCurrencies([]);
    setQr("");
    setCopied("");
  }

  async function copyPaymentValue(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied(""), 1800);
    } catch (error) {
      showError(error);
    }
  }

  useEffect(() => {
    if (!paymentAddress) return;
    let cancelled = false;
    QRCode.toDataURL(paymentAddress, { width: 220, margin: 1, color: { dark: "#17202a", light: "#ffffff" } })
      .then((code) => { if (!cancelled) setQr(code); })
      .catch(() => { if (!cancelled) setQr(""); });
    return () => { cancelled = true; };
  }, [paymentAddress]);

  useEffect(() => {
    if (!paymentId || !paymentStatus || TERMINAL_PAYMENT_STATUSES.includes(paymentStatus) || refreshingQuote) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const data = await request(`/api/payments/${paymentId}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (data.payment) {
          setCheckoutState((current) => current?.payment?.id === paymentId ? { ...current, payment: data.payment } : current);
          if (data.payment.status === "finished") {
            setNotice({ message: "Payment confirmed. Your access is now active." });
          }
          if (TERMINAL_PAYMENT_STATUSES.includes(data.payment.status)) {
            router.refresh();
            return;
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof Error && !error.message.includes("too soon")) showError(error);
      }
      timer = window.setTimeout(poll, 6000);
    };
    timer = window.setTimeout(poll, paymentExpiresAt && Date.parse(paymentExpiresAt) <= Date.now() ? 0 : 6000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [paymentId, paymentStatus, paymentExpiresAt, refreshingQuote, router]);

  async function redeem() {
    setBusy("redeem");
    setNotice(null);
    try {
      await request("/api/portal/redeem", {
        method: "POST",
        body: JSON.stringify({ code: redeemValue }),
      });
      setRedeemValue("");
      setNotice({ message: "Access code applied." });
      router.refresh();
    } catch (error) {
      showError(error);
    } finally {
      setBusy("");
    }
  }

  async function releaseDevice() {
    setBusy("release");
    try {
      await request("/api/portal/release-device", { method: "POST", body: "{}" });
      setNotice({ message: "Active computer released." });
      router.refresh();
    } catch (error) {
      showError(error);
    } finally {
      setBusy("");
    }
  }

  const licenseKey = keyVisible ? revealedKey : license?.maskedKey || "No license assigned";
  const active = license?.status === "active";

  return (
    <div className="portal-stack">
      <section className="page-heading">
        <div>
          <span className="eyebrow">Account overview</span>
          <h1>FlowReplay access</h1>
          <p>Your official build, license state, and active computer.</p>
        </div>
        {active && downloadUrl ? <a className="button primary" href={downloadUrl} target="_blank" rel="noreferrer">
          <Download size={16} />
          Download for Windows
        </a> : null}
      </section>

      {notice ? (
        <div className={`notice-bar${notice.error ? " error" : ""}`}>
          {notice.error ? <LockKeyhole size={16} /> : <Check size={16} />}
          {notice.message}
        </div>
      ) : null}

      <section className="metric-strip">
        <div>
          <span className={`metric-icon ${active ? "green" : "amber"}`}>
            <ShieldCheck size={18} />
          </span>
          <span>
            <small>License</small>
            <strong>{license ? capitalize(license.status) : "No license"}</strong>
          </span>
        </div>
        <div>
          <span className="metric-icon blue">
            <CalendarDays size={18} />
          </span>
          <span>
            <small>Plan</small>
            <strong>{license ? (license.plan === "lifetime" ? "Lifetime" : "Annual") : "None"}</strong>
          </span>
        </div>
        <div>
          <span className="metric-icon coral">
            <Clock3 size={18} />
          </span>
          <span>
            <small>Access until</small>
            <strong>
              {license?.plan === "lifetime"
                ? "Never expires"
                : license?.expires_at
                  ? shortDate(license.expires_at)
                  : "No access"}
            </strong>
          </span>
        </div>
        <div>
          <span className="metric-icon violet">
            <Laptop size={18} />
          </span>
          <span>
            <small>Computer</small>
            <strong>{license?.lease?.online ? "Online now" : "Available"}</strong>
          </span>
        </div>
      </section>

      <div className="portal-grid">
        <section className="surface license-surface" id="license">
          <div className="surface-heading">
            <div>
              <span className="eyebrow">Desktop activation</span>
              <h2>License key</h2>
            </div>
            <span className={`status-chip ${active ? "success" : "neutral"}`}>
              {license ? capitalize(license.status) : "No access"}
            </span>
          </div>
          <div className="license-key-field">
            <KeyRound size={18} />
            <code>{licenseKey}</code>
            <button className="icon-button" onClick={revealKey} disabled={!license || busy === "key"} title={keyVisible ? "Hide key" : "Reveal key"}>
              {busy === "key" ? <LoaderCircle className="spin" size={16} /> : keyVisible ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
            <button className="icon-button" onClick={copyKey} disabled={!license} title="Copy key">
              <Copy size={16} />
            </button>
          </div>
          <div className="device-block">
            <div className="device-main">
              <span className={`device-state ${license?.lease?.online ? "online" : ""}`}>
                <Laptop size={20} />
              </span>
              <span>
                <strong>{license?.lease ? deviceName(license.lease.machineInfo) : "No active computer"}</strong>
                <small>
                  {license?.lease
                    ? `${license.lease.appVersion ? `FlowReplay ${license.lease.appVersion}` : "FlowReplay"} · last seen ${relativeTime(license.lease.lastHeartbeatAt)}`
                    : "This key can be activated on a computer."}
                </small>
              </span>
            </div>
            {license?.lease ? (
              <button className="button secondary danger" onClick={releaseDevice} disabled={busy === "release"}>
                {busy === "release" ? <LoaderCircle className="spin" size={15} /> : <Unplug size={15} />}
                Release
              </button>
            ) : null}
          </div>
        </section>

        <section className="surface plans-surface">
          <div className="surface-heading">
            <div>
              <span className="eyebrow">Hosted access</span>
              <h2>{checkoutEnabled ? "Choose a plan" : "Redeem an access code"}</h2>
            </div>
            <Sparkles size={18} />
          </div>
          {checkoutEnabled ? (
            <>
              <button className="plan-row" onClick={() => openCheckout("annual")} disabled={busy.startsWith("checkout") || busy.startsWith("currencies")}>
                <span className="plan-mark annual"><RefreshCw size={18} /></span>
                <span>
                  <strong>Annual</strong>
                  <small>365 days of access</small>
                </span>
                <b>$20</b>
              </button>
              <button className="plan-row featured" onClick={() => openCheckout("lifetime")} disabled={busy.startsWith("checkout") || busy.startsWith("currencies")}>
                <span className="plan-mark lifetime"><Sparkles size={18} /></span>
                <span>
                  <strong>Lifetime</strong>
                  <small>Permanent hosted access for this account</small>
                </span>
                <b>$30</b>
              </button>
            </>
          ) : null}
          <div className="redeem-box">
            <label htmlFor="redeemCode">Access code</label>
            <div>
              <Clipboard size={16} />
              <input
                id="redeemCode"
                value={redeemValue}
                onChange={(event) => setRedeemValue(event.target.value.toUpperCase())}
                placeholder="FRRD-YEAR-XXXX-XXXX-XXXX"
              />
              <button onClick={redeem} disabled={!redeemValue || busy === "redeem"}>
                {busy === "redeem" ? <LoaderCircle className="spin" size={15} /> : "Apply"}
              </button>
            </div>
          </div>
        </section>
      </div>

      <section className="surface payment-surface" id="payments">
        <div className="surface-heading">
          <div>
            <span className="eyebrow">Billing activity</span>
            <h2>Payment history</h2>
          </div>
          <span className="record-count">{payments.length} records</span>
        </div>
        <div className="data-table portal-payments">
          <div className="table-head">
            <span>Date</span><span>Plan</span><span>Amount</span><span>Status</span><span>Action</span>
          </div>
          {payments.length ? payments.map((payment) => (
            <div className="table-row" key={payment.id}>
              <span>{shortDate(payment.createdAt)}</span>
              <span>{payment.plan === "lifetime" ? "Lifetime" : "Annual"}</span>
              <span>${(payment.amountUsdCents / 100).toFixed(2)}</span>
              <span><i className={`status-chip ${payment.status === "finished" ? "success" : RETRYABLE_PAYMENT_STATUSES.includes(payment.status) ? "danger" : "pending"}`}>{payment.status.replaceAll("_", " ")}</i></span>
              <span>{checkoutEnabled && RETRYABLE_PAYMENT_STATUSES.includes(payment.status)
                ? <button className="link-button" onClick={() => resumeCheckout(payment)}>Try again</button>
                : checkoutEnabled && payment.payAddress && !TERMINAL_PAYMENT_STATUSES.includes(payment.status)
                  ? <button className="link-button" onClick={() => resumeCheckout(payment)}>Resume</button>
                  : "-"}</span>
            </div>
          )) : (
            <div className="table-empty">No hosted-service payments yet.</div>
          )}
        </div>
      </section>

      <section className="source-band">
        <span className="source-icon"><Code2 size={20} /></span>
        <span>
          <strong>Public and self-hostable</strong>
          <small>The source remains available under the MIT license.</small>
        </span>
        <a className="button secondary" href={sourceUrl} target="_blank" rel="noreferrer">
          View repository
        </a>
      </section>

      {checkoutState ? (
        <Modal className="checkout-dialog" heading="checkout-title" onDismiss={closeCheckout}>
          <header className="checkout-dialog-header">
            <div>
              <span className="eyebrow">Secure crypto checkout</span>
              <h2 id="checkout-title">{paymentStatus && TERMINAL_PAYMENT_STATUSES.includes(paymentStatus)
                ? "Payment status"
                : checkoutState.payment ? "Send payment" : "Choose a network"}</h2>
            </div>
            <button className="icon-button" onClick={closeCheckout} aria-label="Close checkout" title="Close checkout" autoFocus><X size={18} /></button>
          </header>
          <div className="checkout-scroll" key={checkoutState.payment ? "payment" : "networks"} role="region" aria-label={checkoutState.payment ? "Payment details" : "Payment networks"} tabIndex={0}>
            {notice?.error ? <p className="inline-alert error" role="alert">{notice.message}</p> : null}
            {!checkoutState.payment ? (
              <>
                <p className="checkout-lead">{checkoutState.plan === "lifetime" ? "Lifetime · $30 USD" : "Annual · $20 USD"}. Choose an enabled USDT or USDC network.</p>
                <div className="currency-grid">
                  {currencies.map((currency) => (
                    <button
                      className={`currency-option${selectedCurrency === currency.code ? " selected" : ""}`}
                      key={currency.code}
                      aria-pressed={selectedCurrency === currency.code}
                      onClick={() => setSelectedCurrency(currency.code)}
                    >
                      <span className="currency-icon"><Network size={18} /></span>
                      <span><strong>{currency.asset}</strong><small>{currency.network}</small></span>
                      <i aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <PaymentInstructions
                key={`${checkoutState.payment.id}:${checkoutState.payment.expiresAt ?? ""}`}
                payment={checkoutState.payment}
                qr={qr}
                copied={copied}
                busy={busy}
                onCopy={copyPaymentValue}
                onRefresh={refreshQuote}
                onRetry={() => openCheckout(checkoutState.plan)}
              />
            )}
          </div>
          {!checkoutState.payment ? (
            <div className="checkout-dialog-footer">
              <button className="button primary checkout-submit" onClick={createCheckout} disabled={!selectedCurrency || busy === "checkout-create"}>
                {busy === "checkout-create" ? <LoaderCircle className="spin" size={16} /> : <QrCode size={16} />}
                Show payment details
              </button>
            </div>
          ) : null}
        </Modal>
      ) : null}
    </div>
  );
}

function PaymentInstructions({
  payment,
  qr,
  copied,
  busy,
  onCopy,
  onRefresh,
  onRetry,
}: {
  payment: Payment;
  qr: string;
  copied: string;
  busy: string;
  onCopy: (value: string, label: string) => void;
  onRefresh: () => void;
  onRetry: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  const waiting = payment.status === "waiting";
  const expiresAt = waiting && payment.expiresAt ? Date.parse(payment.expiresAt) : null;
  const secondsLeft = expiresAt === null ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const quoteExpired = secondsLeft === 0;
  useEffect(() => {
    if (expiresAt === null || quoteExpired) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [expiresAt, quoteExpired]);
  const terminal = TERMINAL_PAYMENT_STATUSES.includes(payment.status);
  const retryable = RETRYABLE_PAYMENT_STATUSES.includes(payment.status);
  const statusLabel = payment.status === "finished" ? "Payment confirmed"
    : quoteExpired ? "Quote expired" : payment.status.replaceAll("_", " ");
  const asset = payment.payCurrency?.match(/^usd[tc]/i)?.[0].toUpperCase() || payment.payCurrency || "crypto";
  const amount = payment.payAmount?.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
  return (
    <>
      <div className="checkout-summary">
        <span><small>Plan</small><strong>{payment.plan === "lifetime" ? "Lifetime" : "Annual"}</strong></span>
        <span><small>Network</small><strong>{payment.network || payment.payCurrency}</strong></span>
        <i className={`status-chip ${payment.status === "finished" ? "success" : terminal || quoteExpired ? "danger" : "pending"}`}>{statusLabel}</i>
      </div>
      {waiting && !quoteExpired ? <div className="checkout-payment-grid">
        <div className="qr-panel">
          {qr ? <Image src={qr} alt="Payment QR code" width={188} height={188} unoptimized /> : <LoaderCircle className="spin" size={24} />}
          <small>{payment.payinExtraId ? "Scan the address and copy the memo separately" : "Scan the payment address"}</small>
        </div>
        <div className="payment-fields">
          <PaymentField label={`Send exactly (${asset})`} value={amount || "Unavailable"} copied={copied === "amount"} onCopy={() => amount && onCopy(amount, "amount")} />
          <PaymentField label="Payment address" value={payment.payAddress || "Unavailable"} copied={copied === "address"} onCopy={() => payment.payAddress && onCopy(payment.payAddress, "address")} />
          {payment.payinExtraId ? <PaymentField label="Memo / destination tag" value={payment.payinExtraId} copied={copied === "memo"} onCopy={() => onCopy(payment.payinExtraId!, "memo")} /> : null}
          <p className="checkout-warning">Send only {asset} on the {payment.network} network. Sending another asset or using another network may permanently lose funds.</p>
        </div>
      </div> : null}
      {quoteExpired || retryable ? (
        <div className="checkout-recovery">
          <p>{quoteExpired
            ? "If you haven’t sent funds, refresh the quote to get the current amount for this address. If you already sent funds, keep this payment open to track it."
            : "If you haven’t sent funds, you can start a new payment. If you already sent funds, contact support with the original payment details before paying again."}</p>
          <button className="button primary" onClick={quoteExpired ? onRefresh : onRetry} disabled={!!busy}>
            {busy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
            {quoteExpired ? "Refresh quote" : "Choose a network"}
          </button>
        </div>
      ) : null}
      {!quoteExpired && !retryable ? <div className="checkout-status-line">
        <span className={`status-dot ${payment.status === "finished" ? "done" : terminal ? "bad" : "live"}`} />
        <span>{payment.status === "finished" ? "Your license is being updated."
          : terminal ? `Payment ${statusLabel}.` : "Waiting for blockchain confirmation..."}</span>
        {payment.expiresAt && secondsLeft !== null ? (
          <time dateTime={payment.expiresAt} title={shortDateTime(payment.expiresAt)}>
            Quote expires in {quoteTimeRemaining(secondsLeft)}
          </time>
        ) : null}
      </div> : null}
    </>
  );
}

function quoteTimeRemaining(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function PaymentField({ label, value, copied, onCopy }: { label: string; value: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="payment-field">
      <small>{label}</small>
      <div><code>{value}</code><button className="icon-button" onClick={onCopy} disabled={value === "Unavailable"} aria-label={`Copy ${label.toLowerCase()}`} title={`Copy ${label.toLowerCase()}`}>{copied ? <Check size={15} /> : <Copy size={15} />}</button></div>
    </div>
  );
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function shortDate(value: string) {
  return new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" }).format(new Date(value));
}

function shortDateTime(value: string) {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function relativeTime(value: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function deviceName(machineInfo: unknown) {
  if (!machineInfo || typeof machineInfo !== "object") return "Windows computer";
  const info = machineInfo as Record<string, unknown>;
  return String(info.hostname || info.computerName || info.platform || "Windows computer");
}
