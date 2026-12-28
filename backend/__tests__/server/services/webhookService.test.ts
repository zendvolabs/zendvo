jest.mock("@/lib/db", () => ({
  db: { transaction: jest.fn() },
}));

import { db } from "@/lib/db";
import { processSep24WebhookEvent } from "@/server/services/webhookService";

function selectChain(row: unknown) {
  const chain: any = {
    from: jest.fn(() => chain),
    where: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    for: jest.fn(() => Promise.resolve(row ? [row] : [])),
  };
  return chain;
}

function updateChain(returning: unknown[] = []) {
  const chain: any = {
    set: jest.fn(() => chain),
    where: jest.fn(() => chain),
    returning: jest.fn(() => Promise.resolve(returning)),
    then: (resolve: any, reject: any) =>
      Promise.resolve(undefined).then(resolve, reject),
  };
  return chain;
}

describe("processSep24WebhookEvent", () => {
  const mockTransaction = db.transaction as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("credits the wallet once when a pending deposit completes", async () => {
    const update = updateChain([{ id: "wallet-1" }]);
    const tx = {
      select: jest.fn(() =>
        selectChain({
          id: "tx-1",
          userId: "user-1",
          walletId: null,
          type: "deposit",
          status: "pending",
          amount: 25,
          currency: "USDC",
          reference: "anchor-tx-1",
          blockchainTxHash: null,
        }),
      ),
      update: jest.fn(() => update),
      query: {
        wallets: { findFirst: jest.fn().mockResolvedValue({ id: "wallet-1" }) },
      },
    };
    mockTransaction.mockImplementation(async (fn: (t: any) => unknown) =>
      fn(tx),
    );

    const result = await processSep24WebhookEvent({
      id: "anchor-tx-1",
      kind: "deposit",
      status: "completed",
      amountOut: "25",
      assetCode: "USDC",
      raw: {},
    });

    expect(result).toMatchObject({
      status: "processed",
      transactionId: "tx-1",
      walletId: "wallet-1",
      credited: true,
      transactionStatus: "completed",
    });
    expect(update.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: "completed", walletId: "wallet-1" }),
    );
  });

  it("does not credit or mutate an already completed transaction", async () => {
    const tx = {
      select: jest.fn(() =>
        selectChain({
          id: "tx-1",
          userId: "user-1",
          walletId: "wallet-1",
          type: "deposit",
          status: "completed",
          amount: 25,
          currency: "USDC",
          reference: "anchor-tx-1",
          blockchainTxHash: "abc",
        }),
      ),
      update: jest.fn(),
      query: { wallets: { findFirst: jest.fn() } },
    };
    mockTransaction.mockImplementation(async (fn: (t: any) => unknown) =>
      fn(tx),
    );

    const result = await processSep24WebhookEvent({
      id: "anchor-tx-1",
      kind: "deposit",
      status: "completed",
      amountOut: "25",
      raw: {},
    });

    expect(result.status).toBe("already_processed");
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("marks failed anchor events as failed without crediting", async () => {
    const update = updateChain();
    const tx = {
      select: jest.fn(() =>
        selectChain({
          id: "tx-1",
          userId: "user-1",
          walletId: null,
          type: "deposit",
          status: "pending",
          amount: 25,
          currency: "USDC",
          reference: "anchor-tx-1",
          blockchainTxHash: null,
        }),
      ),
      update: jest.fn(() => update),
      query: { wallets: { findFirst: jest.fn() } },
    };
    mockTransaction.mockImplementation(async (fn: (t: any) => unknown) =>
      fn(tx),
    );

    const result = await processSep24WebhookEvent({
      id: "anchor-tx-1",
      kind: "deposit",
      status: "expired",
      raw: {},
    });

    expect(result).toMatchObject({
      status: "processed",
      credited: false,
      transactionStatus: "failed",
    });
  });

  it("ignores events for unknown transactions", async () => {
    const tx = {
      select: jest.fn(() => selectChain(null)),
      update: jest.fn(),
      query: { wallets: { findFirst: jest.fn() } },
    };
    mockTransaction.mockImplementation(async (fn: (t: any) => unknown) =>
      fn(tx),
    );

    const result = await processSep24WebhookEvent({
      id: "unknown",
      status: "completed",
      raw: {},
    });

    expect(result.status).toBe("ignored");
    expect(tx.update).not.toHaveBeenCalled();
  });
});
