import type { Payment } from "./db.js";

const sandboxOrigin = "https://sandbox.sslcommerz.com";
const checkoutHosts = new Set(["sandbox.sslcommerz.com", "sandbox-gw.sslcommerz.com"]);

export const minSandboxAmount = 10;
export const maxSandboxAmount = 500_000;

export type GatewayDecision =
  | { kind: "waiting" }
  | { kind: "closed"; outcome: "Failed" | "Cancelled" | "Expired" }
  | { kind: "verified"; validationId: string; bankTransactionId?: string; needsReview: boolean };

function asRecord(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("The sandbox gateway returned an unreadable response.");
  }
  return data as Record<string, unknown>;
}

export function readValidationId(value: unknown) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,50}$/.test(value) ? value : undefined;
}

async function fetchGateway(url: URL, options: RequestInit = {}) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("The sandbox gateway request failed.");
  return asRecord(await response.json());
}

export function createSandboxGateway(callbackOrigin: string) {
  const storeId = process.env.SSLCOMMERZ_STORE_ID?.trim() ?? "";
  const storePassword = process.env.SSLCOMMERZ_STORE_PASSWORD?.trim() ?? "";
  const callbackBase = new URL(callbackOrigin);

  function gatewayQuery(path: string, parameters: Record<string, string>) {
    const url = new URL(path, sandboxOrigin);
    url.search = new URLSearchParams({
      ...parameters,
      store_id: storeId,
      store_passwd: storePassword,
      v: "1",
      format: "json",
    }).toString();
    return fetchGateway(url);
  }

  async function start(payment: Payment) {
    const callback = (kind: "success" | "fail" | "cancel") =>
      new URL(`/api/payments/${kind}/${payment._id}`, callbackBase).toString();

    // The sandbox receives test customer details only.
    const form = new URLSearchParams({
      store_id: storeId,
      store_passwd: storePassword,
      total_amount: payment.amount.toFixed(2),
      currency: payment.currency,
      tran_id: payment._id,
      success_url: callback("success"),
      fail_url: callback("fail"),
      cancel_url: callback("cancel"),
      shipping_method: "NO",
      product_name: "MediVance sandbox consultation",
      product_category: "Consultation",
      product_profile: "non-physical-goods",
      cus_name: "MediVance Test Patient",
      cus_email: "sandbox-patient@example.com",
      cus_add1: "Sandbox test address",
      cus_city: "Dhaka",
      cus_state: "Dhaka",
      cus_postcode: "1000",
      cus_country: "Bangladesh",
      cus_phone: "01700000000",
    });

    if (callbackBase.protocol === "https:") {
      form.set("ipn_url", new URL("/api/payments/ipn", callbackBase).toString());
    }

    const response = await fetchGateway(new URL("/gwprocess/v4/api.php", sandboxOrigin), {
      method: "POST",
      body: form,
    });
    const sessionKey = response.sessionkey;
    const url = typeof response.GatewayPageURL === "string" ? URL.parse(response.GatewayPageURL) : null;

    if (
      response.status !== "SUCCESS" ||
      typeof sessionKey !== "string" || !sessionKey.trim() || sessionKey.length > 80 ||
      !url || url.protocol !== "https:" || url.port ||
      url.username || url.password || !checkoutHosts.has(url.hostname)
    ) {
      throw new Error("The sandbox gateway could not start checkout.");
    }

    return { sessionKey, checkoutUrl: url.href };
  }

  async function validate(payment: Payment, validationId: string): Promise<GatewayDecision> {
    const result = await gatewayQuery("/validator/api/validationserverAPI.php", { val_id: validationId });
    const amount = String(result.amount ?? "");
    const sameAmount = /^\d+(?:\.\d{1,2})?$/.test(amount) && Number(amount) === payment.amount;

    if (
      result.APIConnect !== "DONE" ||
      (result.status !== "VALID" && result.status !== "VALIDATED") ||
      result.tran_id !== payment._id ||
      result.currency !== payment.currency ||
      (result.currency_type !== undefined && result.currency_type !== payment.currency) ||
      !sameAmount
    ) return { kind: "waiting" };

    return {
      kind: "verified",
      validationId,
      bankTransactionId: typeof result.bank_tran_id === "string" ? result.bank_tran_id.slice(0, 80) : undefined,
      needsReview: result.risk_level !== 0 && result.risk_level !== "0",
    };
  }

  async function inspect(payment: Payment, validationId?: string): Promise<GatewayDecision> {
    if (validationId) {
      const result = await validate(payment, validationId);
      if (result.kind !== "waiting") return result;
    }

    if (!payment.sessionKey) return { kind: "waiting" };

    const result = await gatewayQuery("/validator/api/merchantTransIDvalidationAPI.php", {
      sessionkey: payment.sessionKey,
    });
    if (result.APIConnect !== "DONE" || result.tran_id !== payment._id) return { kind: "waiting" };

    if (result.status === "VALID" || result.status === "VALIDATED") {
      const gatewayValidationId = readValidationId(result.val_id);
      return gatewayValidationId ? validate(payment, gatewayValidationId) : { kind: "waiting" };
    }
    if (result.status === "FAILED") return { kind: "closed", outcome: "Failed" };
    if (result.status === "CANCELLED") return { kind: "closed", outcome: "Cancelled" };
    if (result.status === "EXPIRED") return { kind: "closed", outcome: "Expired" };

    return { kind: "waiting" };
  }

  return { enabled: Boolean(storeId && storePassword), start, inspect };
}
