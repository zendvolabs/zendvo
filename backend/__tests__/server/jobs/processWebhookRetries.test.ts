import {
  computeWebhookRetryDelayMs,
  mapSep24StatusToTransactionStatus,
  parseSep24WebhookEvent,
  Sep24WebhookPayloadError,
} from "@/server/services/webhookService";
import {
  createWebhookRetryRunner,
  processDueWebhookRetries,
} from "@/server/jobs/processWebhookRetries";

describe("parseSep24WebhookEvent", () => {
  it("parses a standard SEP-24 transaction callback", () => {
    const event = parseSep24WebhookEvent({
      id: "anchor-tx-1",
      kind: "deposit",
      status: "completed",
      amount_in: "100.00",
      amount_out: "99.50",
      asset_code: "USDC",
      stellar_transaction_id: "abc123",
    });

    expect(event).toMatchObject({
      id: "anchor-tx-1",
      kind: "deposit",
      status: "completed",
      amountIn: "100.00",
      amountOut: "99.50",
      assetCode: "USDC",
      stellarTransactionId: "abc123",
    });
  });

  it("unwraps transaction objects and normalizes status aliases", () => {
    const event = parseSep24WebhookEvent({
      transaction: {
        transaction_id: "anchor-tx-2",
        type: "withdrawal",
        status: "Transaction-Completed",
      },
    });

    expect(event.id).toBe("anchor-tx-2");
    expect(event.kind).toBe("withdrawal");
    expect(event.status).toBe("completed");
  });

  it("rejects payloads without an id or status", () => {
    expect(() => parseSep24WebhookEvent({ status: "completed" })).toThrow(
      Sep24WebhookPayloadError,
    );
    expect(() => parseSep24WebhookEvent({ id: "tx" })).toThrow(
      Sep24WebhookPayloadError,
    );
    expect(() => parseSep24WebhookEvent("not json")).toThrow(
      Sep24WebhookPayloadError,
    );
  });
});

describe("SEP-24 status mapping and retry backoff", () => {
  it("maps anchor statuses onto internal transaction statuses", () => {
    expect(mapSep24StatusToTransactionStatus("completed")).toBe("completed");
    expect(mapSep24StatusToTransactionStatus("success")).toBe("completed");
    expect(mapSep24StatusToTransactionStatus("expired")).toBe("failed");
    expect(mapSep24StatusToTransactionStatus("refunded")).toBe("failed");
    expect(mapSep24StatusToTransactionStatus("pending_anchor")).toBe(
      "submitted",
    );
    expect(mapSep24StatusToTransactionStatus("pending")).toBe("submitted");
  });

  it("uses exponential backoff capped at one hour", () => {
    expect(computeWebhookRetryDelayMs(1)).toBe(60_000);
    expect(computeWebhookRetryDelayMs(2)).toBe(120_000);
    expect(computeWebhookRetryDelayMs(3)).toBe(240_000);
    expect(computeWebhookRetryDelayMs(20)).toBe(60 * 60 * 1000);
  });
});

describe("processDueWebhookRetries", () => {
  function makeQueue(rows: Array<{ id: string; eventType: string; payload: unknown }>) {
    return {
      claimDue: jest.fn().mockResolvedValue(rows),
      recordSuccess: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn(),
    };
  }

  it("records success for processed deliveries", async () => {
    const queue = makeQueue([
      { id: "row-1", eventType: "sep24.transaction", payload: {} },
    ]);
    const processor = jest.fn().mockResolvedValue(undefined);

    const summary = await processDueWebhookRetries({
      queue: queue as any,
      processor,
    });

    expect(processor).toHaveBeenCalledWith("sep24.transaction", {});
    expect(queue.recordSuccess).toHaveBeenCalledWith("row-1");
    expect(summary).toEqual({
      claimed: 1,
      processed: 1,
      retried: 0,
      failed: 0,
    });
  });

  it("requeues failed deliveries with backoff", async () => {
    const queue = makeQueue([
      { id: "row-1", eventType: "sep24.transaction", payload: {} },
    ]);
    queue.recordFailure.mockResolvedValue({
      retried: true,
      exhausted: false,
      retryCount: 1,
    });
    const consoleError = jest.spyOn(console, "error").mockImplementation();

    const summary = await processDueWebhookRetries({
      queue: queue as any,
      processor: jest.fn().mockRejectedValue(new Error("db down")),
    });

    expect(queue.recordFailure).toHaveBeenCalledWith(
      "row-1",
      expect.any(Error),
      expect.any(Date),
    );
    expect(summary.retried).toBe(1);
    expect(summary.processed).toBe(0);
    consoleError.mockRestore();
  });

  it("counts exhausted deliveries as failed", async () => {
    const queue = makeQueue([
      { id: "row-1", eventType: "sep24.transaction", payload: {} },
    ]);
    queue.recordFailure.mockResolvedValue({
      retried: false,
      exhausted: true,
    });
    const consoleError = jest.spyOn(console, "error").mockImplementation();

    const summary = await processDueWebhookRetries({
      queue: queue as any,
      processor: jest.fn().mockRejectedValue(new Error("still broken")),
    });

    expect(summary.failed).toBe(1);
    consoleError.mockRestore();
  });

  it("skips overlapping runner executions", async () => {
    let finish: ((value: any) => void) | undefined;
    const processDue = jest.fn(
      () =>
        new Promise<any>((resolve) => {
          finish = resolve;
        }),
    );
    const runner = createWebhookRetryRunner(processDue);
    const consoleWarn = jest.spyOn(console, "warn").mockImplementation();

    const first = runner();
    await runner();

    expect(processDue).toHaveBeenCalledTimes(1);
    expect(consoleWarn).toHaveBeenCalled();

    finish?.({ claimed: 0, processed: 0, retried: 0, failed: 0 });
    await first;
    consoleWarn.mockRestore();
  });
});
