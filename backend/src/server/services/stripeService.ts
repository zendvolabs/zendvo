import Stripe from "stripe";

export class StripeConfigurationError extends Error {
  readonly code = "STRIPE_NOT_CONFIGURED";

  constructor(message: string) {
    super(message);
    this.name = "StripeConfigurationError";
  }
}

export class StripeServiceError extends Error {
  readonly code = "STRIPE_REQUEST_FAILED";
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "StripeServiceError";
    this.cause = cause;
  }
}

export type StripeMetadata = Record<
  string,
  string | number | boolean | null | undefined
>;

export interface CreatePaymentIntentInput {
  amountInMinorUnits: number;
  currency: string;
  giftId?: string;
  userId?: string;
  customerEmail?: string;
  description?: string;
  metadata?: StripeMetadata;
  idempotencyKey?: string;
}

export interface CreateCheckoutSessionInput {
  amountInMinorUnits: number;
  currency: string;
  successUrl: string;
  cancelUrl: string;
  productName?: string;
  productDescription?: string;
  giftId?: string;
  userId?: string;
  customerEmail?: string;
  metadata?: StripeMetadata;
  idempotencyKey?: string;
}

export interface PaymentIntentStatus {
  id: string;
  status: Stripe.PaymentIntent.Status;
  amountInMinorUnits: number;
  currency: string;
  paid: boolean;
}

export interface CheckoutSessionStatus {
  id: string;
  status: Stripe.Checkout.Session.Status | null;
  paymentStatus: Stripe.Checkout.Session.PaymentStatus;
  paid: boolean;
  paymentIntentId: string | null;
}

type StripeClient = Pick<Stripe, "paymentIntents" | "checkout" | "webhooks">;

let cachedClient: Stripe | null = null;
let cachedSecretKey: string | null = null;

function readSecretKey(): string {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new StripeConfigurationError(
      "Stripe is not configured. Set STRIPE_SECRET_KEY on the server.",
    );
  }
  if (!/^(sk|rk)_(test|live)_\S+$/.test(secretKey)) {
    throw new StripeConfigurationError(
      "Stripe is not configured correctly. STRIPE_SECRET_KEY must be a Stripe secret or restricted key.",
    );
  }
  return secretKey;
}

export function isStripeConfigured(): boolean {
  try {
    readSecretKey();
    return true;
  } catch {
    return false;
  }
}

export function getStripeClient(): Stripe {
  const secretKey = readSecretKey();
  if (!cachedClient || cachedSecretKey !== secretKey) {
    cachedClient = new Stripe(secretKey);
    cachedSecretKey = secretKey;
  }
  return cachedClient;
}

function cleanMetadata(
  metadata: StripeMetadata | undefined,
  giftId?: string,
  userId?: string,
): Record<string, string> {
  const entries: StripeMetadata = {
    ...metadata,
    giftId: giftId ?? metadata?.giftId,
    userId: userId ?? metadata?.userId,
  };
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === null || value === undefined || value === "") continue;
    cleaned[key] = String(value);
  }
  return cleaned;
}

function validateAmount(amountInMinorUnits: number): void {
  if (!Number.isSafeInteger(amountInMinorUnits) || amountInMinorUnits <= 0) {
    throw new StripeServiceError(
      "amountInMinorUnits must be a positive whole number in the currency's smallest unit.",
    );
  }
}

function normalizeCurrency(currency: string): string {
  const normalized = currency?.trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(normalized)) {
    throw new StripeServiceError(
      "currency must be a three-letter ISO currency code.",
    );
  }
  return normalized;
}

function validateUrl(value: string, field: string): string {
  // Swap the literal Stripe template for a plain marker before parsing, so
  // URL encoding cannot touch it. An already-encoded occurrence in the
  // input is data, not the template, and stays encoded.
  const template = "{CHECKOUT_SESSION_ID}";
  // Pick a short marker that is not already in the value, in one scan.
  // The marker stays short however long the URL is and however many
  // templates it contains, so swapping it in never expands the input.
  const usedSuffixes = new Set<number>();
  for (const match of value.matchAll(/__checkout_session_id_(\d{1,9})__/g)) {
    usedSuffixes.add(Number(match[1]));
  }
  let suffix = 0;
  while (usedSuffixes.has(suffix)) suffix += 1;
  const marker = `__checkout_session_id_${suffix}__`;
  let url: URL;
  try {
    url = new URL(value.replaceAll(template, marker));
  } catch {
    throw new StripeServiceError(`${field} must be a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new StripeServiceError(`${field} must use http or https.`);
  }
  return url.toString().replaceAll(marker, template);
}

function requestOptions(idempotencyKey?: string): Stripe.RequestOptions | undefined {
  const key = idempotencyKey?.trim();
  return key ? { idempotencyKey: key } : undefined;
}

async function runStripeRequest<T>(action: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof StripeConfigurationError || error instanceof StripeServiceError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : "Unknown Stripe error";
    throw new StripeServiceError(`Stripe ${action} failed: ${detail}`, error);
  }
}

export function createStripeService(client: StripeClient) {
  return {
    async createPaymentIntent(
      input: CreatePaymentIntentInput,
    ): Promise<Stripe.PaymentIntent> {
      validateAmount(input.amountInMinorUnits);
      const params: Stripe.PaymentIntentCreateParams = {
        amount: input.amountInMinorUnits,
        currency: normalizeCurrency(input.currency),
        automatic_payment_methods: { enabled: true },
        metadata: cleanMetadata(input.metadata, input.giftId, input.userId),
      };
      if (input.customerEmail) params.receipt_email = input.customerEmail;
      if (input.description) params.description = input.description;
      return runStripeRequest("payment intent creation", () =>
        client.paymentIntents.create(params, requestOptions(input.idempotencyKey)),
      );
    },

    async createCheckoutSession(
      input: CreateCheckoutSessionInput,
    ): Promise<Stripe.Checkout.Session> {
      validateAmount(input.amountInMinorUnits);
      const metadata = cleanMetadata(input.metadata, input.giftId, input.userId);
      const params: Stripe.Checkout.SessionCreateParams = {
        mode: "payment",
        success_url: validateUrl(input.successUrl, "successUrl"),
        cancel_url: validateUrl(input.cancelUrl, "cancelUrl"),
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: normalizeCurrency(input.currency),
              unit_amount: input.amountInMinorUnits,
              product_data: {
                name: input.productName?.trim() || "Zendvo gift funding",
                ...(input.productDescription
                  ? { description: input.productDescription }
                  : {}),
              },
            },
          },
        ],
        metadata,
        payment_intent_data: { metadata },
      };
      if (input.customerEmail) params.customer_email = input.customerEmail;
      return runStripeRequest("checkout session creation", () =>
        client.checkout.sessions.create(params, requestOptions(input.idempotencyKey)),
      );
    },

    async retrievePaymentIntent(id: string): Promise<Stripe.PaymentIntent> {
      if (!id?.trim()) throw new StripeServiceError("payment intent id is required.");
      return runStripeRequest("payment intent lookup", () =>
        client.paymentIntents.retrieve(id.trim()),
      );
    },

    async getPaymentIntentStatus(id: string): Promise<PaymentIntentStatus> {
      const intent = await this.retrievePaymentIntent(id);
      return {
        id: intent.id,
        status: intent.status,
        amountInMinorUnits: intent.amount,
        currency: intent.currency,
        paid: intent.status === "succeeded",
      };
    },

    async retrieveCheckoutSession(id: string): Promise<Stripe.Checkout.Session> {
      if (!id?.trim()) throw new StripeServiceError("checkout session id is required.");
      return runStripeRequest("checkout session lookup", () =>
        client.checkout.sessions.retrieve(id.trim()),
      );
    },

    async getCheckoutSessionStatus(id: string): Promise<CheckoutSessionStatus> {
      const session = await this.retrieveCheckoutSession(id);
      return {
        id: session.id,
        status: session.status,
        paymentStatus: session.payment_status,
        paid: session.payment_status === "paid",
        paymentIntentId:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : (session.payment_intent?.id ?? null),
      };
    },

    verifyWebhookEvent(
      rawBody: string | Buffer,
      signature: string,
      webhookSecret = process.env.STRIPE_WEBHOOK_SECRET,
    ): Stripe.Event {
      const secret = webhookSecret?.trim();
      if (!secret) {
        throw new StripeConfigurationError(
          "Stripe webhooks are not configured. Set STRIPE_WEBHOOK_SECRET on the server.",
        );
      }
      if (!signature?.trim()) {
        throw new StripeServiceError("Stripe webhook signature is required.");
      }
      try {
        return client.webhooks.constructEvent(rawBody, signature, secret);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Unknown error";
        throw new StripeServiceError(
          `Stripe webhook verification failed: ${detail}`,
          error,
        );
      }
    },
  };
}

export type StripeService = ReturnType<typeof createStripeService>;

function defaultService(): StripeService {
  return createStripeService(getStripeClient());
}

export async function createPaymentIntent(
  input: CreatePaymentIntentInput,
): Promise<Stripe.PaymentIntent> {
  return defaultService().createPaymentIntent(input);
}

export async function createCheckoutSession(
  input: CreateCheckoutSessionInput,
): Promise<Stripe.Checkout.Session> {
  return defaultService().createCheckoutSession(input);
}

export async function retrievePaymentIntent(id: string): Promise<Stripe.PaymentIntent> {
  return defaultService().retrievePaymentIntent(id);
}

export async function getPaymentIntentStatus(id: string): Promise<PaymentIntentStatus> {
  return defaultService().getPaymentIntentStatus(id);
}

export async function retrieveCheckoutSession(
  id: string,
): Promise<Stripe.Checkout.Session> {
  return defaultService().retrieveCheckoutSession(id);
}

export async function getCheckoutSessionStatus(
  id: string,
): Promise<CheckoutSessionStatus> {
  return defaultService().getCheckoutSessionStatus(id);
}

export function verifyWebhookEvent(
  rawBody: string | Buffer,
  signature: string,
  webhookSecret?: string,
): Stripe.Event {
  // Webhook verification does not need the secret API key. Passing an empty
  // placeholder keeps this usable when only the webhook secret is configured,
  // and constructEvent checks the signature against that webhook secret.
  const client = isStripeConfigured()
    ? getStripeClient()
    : new Stripe("webhook-verification-only");
  return createStripeService(client).verifyWebhookEvent(
    rawBody,
    signature,
    webhookSecret,
  );
}
