import {
  createPaymentIntent,
  createStripeService,
  isStripeConfigured,
  StripeConfigurationError,
  StripeServiceError,
} from "@/server/services/stripeService";

function mockClient() {
  return {
    paymentIntents: {
      create: jest.fn(),
      retrieve: jest.fn(),
    },
    checkout: {
      sessions: {
        create: jest.fn(),
        retrieve: jest.fn(),
      },
    },
    webhooks: {
      constructEvent: jest.fn(),
    },
  };
}

describe("stripeService", () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
    jest.clearAllMocks();
  });

  it("fails clearly when Stripe is not configured", async () => {
    process.env = { ...originalEnv };
    delete process.env.STRIPE_SECRET_KEY;

    expect(isStripeConfigured()).toBe(false);
    await expect(
      createPaymentIntent({ amountInMinorUnits: 2500, currency: "usd" }),
    ).rejects.toBeInstanceOf(StripeConfigurationError);
  });

  it("rejects an invalid secret key shape without calling Stripe", async () => {
    process.env = { ...originalEnv, STRIPE_SECRET_KEY: "sk_test_" };
    expect(isStripeConfigured()).toBe(false);

    process.env = { ...originalEnv, STRIPE_SECRET_KEY: "sk_test_ abc" };
    expect(isStripeConfigured()).toBe(false);

    process.env = { ...originalEnv, STRIPE_SECRET_KEY: "not-a-stripe-key" };

    expect(isStripeConfigured()).toBe(false);
    await expect(
      createPaymentIntent({ amountInMinorUnits: 2500, currency: "usd" }),
    ).rejects.toThrow("must be a Stripe secret or restricted key");
  });

  it("creates a payment intent with gift metadata and idempotency", async () => {
    const client = mockClient();
    client.paymentIntents.create.mockResolvedValue({
      id: "pi_123",
      status: "requires_payment_method",
    });
    const service = createStripeService(client as never);

    await service.createPaymentIntent({
      amountInMinorUnits: 2500,
      currency: "USD",
      giftId: "gift-1",
      userId: "user-1",
      customerEmail: "sender@example.com",
      metadata: { source: "gift-funding", attempt: 2, ignored: undefined },
      idempotencyKey: "gift-1-attempt-2",
    });

    expect(client.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 2500,
        currency: "usd",
        automatic_payment_methods: { enabled: true },
        receipt_email: "sender@example.com",
        metadata: {
          source: "gift-funding",
          attempt: "2",
          giftId: "gift-1",
          userId: "user-1",
        },
      }),
      { idempotencyKey: "gift-1-attempt-2" },
    );
  });

  it("creates a checkout session for gift funding", async () => {
    const client = mockClient();
    client.checkout.sessions.create.mockResolvedValue({
      id: "cs_123",
      url: "https://checkout.stripe.com/example",
    });
    const service = createStripeService(client as never);

    await service.createCheckoutSession({
      amountInMinorUnits: 5000,
      currency: "usd",
      successUrl:
          "https://zendvo.example/gifts/success/{CHECKOUT_SESSION_ID}?state=%7BCHECKOUT_SESSION_ID%7D",
      cancelUrl: "https://zendvo.example/gifts/cancel",
      giftId: "gift-2",
      customerEmail: "sender@example.com",
    });

    expect(client.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "payment",
        customer_email: "sender@example.com",
        line_items: [
          expect.objectContaining({
            quantity: 1,
            price_data: expect.objectContaining({
              currency: "usd",
              unit_amount: 5000,
            }),
          }),
        ],
        success_url:
          "https://zendvo.example/gifts/success/{CHECKOUT_SESSION_ID}?state=%7BCHECKOUT_SESSION_ID%7D",
        metadata: { giftId: "gift-2" },
      }),
      undefined,
    );
  });

  it("keeps the template when the URL already contains long marker-like text", async () => {
    const client = mockClient();
    client.checkout.sessions.create.mockResolvedValue({
      id: "cs_123",
      url: "https://checkout.stripe.com/example",
    });
    const service = createStripeService(client as never);
    const state = `${"_".repeat(64)}CHECKOUT_SESSION_ID_TEMPLATE${"_".repeat(64)}`;

    await service.createCheckoutSession({
      amountInMinorUnits: 100,
      currency: "usd",
      successUrl: `https://zendvo.example/success/{CHECKOUT_SESSION_ID}?state=${state}`,
      cancelUrl: "https://zendvo.example/cancel",
    });

    expect(client.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        success_url: `https://zendvo.example/success/{CHECKOUT_SESSION_ID}?state=${state}`,
      }),
      undefined,
    );
  });

  it("keeps many templates and marker-like data intact", async () => {
    const client = mockClient();
    client.checkout.sessions.create.mockResolvedValue({
      id: "cs_123",
      url: "https://checkout.stripe.com/example",
    });
    const service = createStripeService(client as never);
    const templates = "{CHECKOUT_SESSION_ID}/".repeat(256);
    const successUrl =
      `https://zendvo.example/${templates}` +
      "?state=__checkout_session_id_0__&next=__checkout_session_id_1__";

    await service.createCheckoutSession({
      amountInMinorUnits: 100,
      currency: "usd",
      successUrl,
      cancelUrl: "https://zendvo.example/cancel",
    });

    expect(client.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ success_url: successUrl }),
      undefined,
    );
  });

  it("reports paid payment intent and checkout statuses", async () => {
    const client = mockClient();
    client.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_123",
      status: "succeeded",
      amount: 2500,
      currency: "usd",
    });
    client.checkout.sessions.retrieve.mockResolvedValue({
      id: "cs_123",
      status: "complete",
      payment_status: "paid",
      payment_intent: "pi_123",
    });
    const service = createStripeService(client as never);

    await expect(service.getPaymentIntentStatus("pi_123")).resolves.toEqual({
      id: "pi_123",
      status: "succeeded",
      amountInMinorUnits: 2500,
      currency: "usd",
      paid: true,
    });
    await expect(service.getCheckoutSessionStatus("cs_123")).resolves.toEqual({
      id: "cs_123",
      status: "complete",
      paymentStatus: "paid",
      paid: true,
      paymentIntentId: "pi_123",
    });
  });

  it("verifies webhook events and rejects missing webhook config", () => {
    const client = mockClient();
    client.webhooks.constructEvent.mockReturnValue({ id: "evt_123" });
    const service = createStripeService(client as never);
    const rawBody = Buffer.from("{}");

    expect(service.verifyWebhookEvent(rawBody, "sig", "whsec_test")).toEqual({
      id: "evt_123",
    });
    expect(client.webhooks.constructEvent).toHaveBeenCalledWith(
      rawBody,
      "sig",
      "whsec_test",
    );
    expect(() => service.verifyWebhookEvent(rawBody, "sig", "")).toThrow(
      StripeConfigurationError,
    );
  });

  it("validates amounts, currencies and checkout URLs before Stripe", async () => {
    const client = mockClient();
    const service = createStripeService(client as never);

    await expect(
      service.createPaymentIntent({ amountInMinorUnits: 0, currency: "usd" }),
    ).rejects.toBeInstanceOf(StripeServiceError);
    await expect(
      service.createPaymentIntent({
        amountInMinorUnits: 100,
        currency: "dollars",
      }),
    ).rejects.toThrow("three-letter");
    await expect(
      service.createCheckoutSession({
        amountInMinorUnits: 100,
        currency: "usd",
        successUrl: "javascript:alert(1)",
        cancelUrl: "https://zendvo.example/cancel",
      }),
    ).rejects.toThrow("http or https");
    expect(client.paymentIntents.create).not.toHaveBeenCalled();
    expect(client.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("wraps Stripe API failures in a clear service error", async () => {
    const client = mockClient();
    client.paymentIntents.create.mockRejectedValue(new Error("card declined"));
    const service = createStripeService(client as never);

    await expect(
      service.createPaymentIntent({ amountInMinorUnits: 100, currency: "usd" }),
    ).rejects.toThrow("Stripe payment intent creation failed: card declined");
  });
});
