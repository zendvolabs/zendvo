import { NextRequest } from "next/server";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { getAuthPayload } from "../../../src/lib/auth-session";
import {
  SubmissionError,
  SubmissionService,
} from "../../../src/lib/stellar/submission_service";

jest.mock("../../../src/lib/auth-session", () => ({
  getAuthPayload: jest.fn(),
}));

jest.mock("../../../src/lib/db", () => {
  const onConflictDoNothing = jest.fn().mockResolvedValue(undefined);
  const values = jest.fn().mockReturnValue({ onConflictDoNothing });
  return {
    db: { insert: jest.fn().mockReturnValue({ values }) },
    __values: values,
    __onConflictDoNothing: onConflictDoNothing,
  };
});

jest.mock("../../../src/lib/services/telemetry_service", () => ({
  TelemetryService: {
    logSubmissionStart: jest.fn(),
    logSubmissionSuccess: jest.fn(),
    logSubmissionFailure: jest.fn(),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createSubmitHandler, POST } = require("../../../src/api/transactions/submit");

const source = Keypair.random();
function signedXdr() {
  const tx = new TransactionBuilder(new Account(source.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: "1",
      }),
    )
    .setTimeout(30)
    .build();
  tx.sign(source);
  return { xdr: tx.toXDR(), hash: tx.hash().toString("hex") };
}

function request(body: unknown, raw = false) {
  return new NextRequest("http://localhost/api/transactions/submit", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer t" },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

function setup() {
  const horizon = { submitTransaction: jest.fn() };
  const service = new SubmissionService({
    networkPassphrase: Networks.TESTNET,
    horizon,
    soroban: { sendTransaction: jest.fn() },
    maxRetries: 1,
    sleep: jest.fn().mockResolvedValue(undefined),
  });
  const logSubmission = jest.fn().mockResolvedValue(undefined);
  const handler = createSubmitHandler({ service: () => service, logSubmission });
  return { handler, horizon, logSubmission };
}

describe("POST /api/transactions/submit", () => {
  const mockAuth = getAuthPayload as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "user-1" });
  });

  it("returns 401 without a valid session", async () => {
    mockAuth.mockResolvedValue(null);
    const { handler, logSubmission } = setup();
    const res = await handler(request({ signedXdr: signedXdr().xdr }));
    expect(res.status).toBe(401);
    expect(logSubmission).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-JSON body", async () => {
    const { handler } = setup();
    const res = await handler(request("{nope", true));
    expect(res.status).toBe(400);
  });

  it("returns 400 when signedXdr is missing", async () => {
    const { handler } = setup();
    const res = await handler(request({}));
    expect(res.status).toBe(400);
  });

  it("returns 400 for invalid XDR without touching the network", async () => {
    const { handler, horizon, logSubmission } = setup();
    const res = await handler(request({ signedXdr: "not-xdr!!" }));
    expect(res.status).toBe(400);
    expect((await res.json()).detail).toMatch(/base64/);
    expect(horizon.submitTransaction).not.toHaveBeenCalled();
    expect(logSubmission).not.toHaveBeenCalled();
  });

  it("submits, logs a completed row and returns 200", async () => {
    const { handler, horizon, logSubmission } = setup();
    const { xdr, hash } = signedXdr();
    horizon.submitTransaction.mockResolvedValue({ hash, ledger: 12 });

    const res = await handler(
      request({ signedXdr: xdr, amount: 5, currency: "USDC", reference: "gift-1" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      hash,
      status: "completed",
      network: "horizon",
      attempts: 1,
      logged: true,
      ledger: 12,
    });
    expect(logSubmission).toHaveBeenCalledWith({
      userId: "user-1",
      status: "completed",
      amount: 5,
      currency: "USDC",
      reference: "gift-1",
      provider: "horizon",
      blockchainTxHash: hash,
    });
  });

  it("still returns 200 when the DB log fails after a successful submit", async () => {
    const { handler, horizon, logSubmission } = setup();
    const { xdr, hash } = signedXdr();
    horizon.submitTransaction.mockResolvedValue({ hash });
    logSubmission.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await handler(request({ signedXdr: xdr }));
    expect(res.status).toBe(200);
    expect((await res.json()).logged).toBe(false);
  });

  it("returns 422 and logs a failed row when the network rejects the tx", async () => {
    const { handler, horizon, logSubmission } = setup();
    const { xdr, hash } = signedXdr();
    horizon.submitTransaction.mockRejectedValue(
      Object.assign(new Error("bad"), {
        response: { status: 400, data: { extras: { result_codes: { transaction: "tx_failed" } } } },
      }),
    );

    const res = await handler(request({ signedXdr: xdr }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      hash,
      resultCodes: { transaction: "tx_failed" },
    });
    expect(logSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", amount: 0, currency: "XLM" }),
    );
  });

  it("returns 503 and logs a pending row when retries are exhausted", async () => {
    const { handler, horizon, logSubmission } = setup();
    const { xdr, hash } = signedXdr();
    horizon.submitTransaction.mockRejectedValue(
      Object.assign(new Error("gw"), { response: { status: 504 } }),
    );

    const res = await handler(request({ signedXdr: xdr }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ hash, retryable: true });
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(2);
    expect(logSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending", blockchainTxHash: hash }),
    );
  });

  it("returns 503 without logging when the network is not configured", async () => {
    const service = new SubmissionService({ networkPassphrase: Networks.TESTNET });
    jest
      .spyOn(service, "submit")
      .mockRejectedValue(new SubmissionError("NETWORK_UNAVAILABLE", "not configured"));
    const logSubmission = jest.fn();
    const handler = createSubmitHandler({ service: () => service, logSubmission });

    const res = await handler(request({ signedXdr: signedXdr().xdr }));
    expect(res.status).toBe(503);
    expect(logSubmission).not.toHaveBeenCalled();
  });

  it("returns 500 for unexpected errors", async () => {
    const { handler, horizon } = setup();
    horizon.submitTransaction.mockRejectedValue(new TypeError("boom"));
    const res = await handler(request({ signedXdr: signedXdr().xdr }));
    expect(res.status).toBe(500);
  });

  it("default handler writes to transactions with onConflictDoNothing", async () => {
    process.env.STELLAR_NETWORK_PASSPHRASE = Networks.TESTNET;
    const dbMod = jest.requireMock("../../../src/lib/db");
    const { xdr } = signedXdr();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getSubmissionService } = require("../../../src/lib/stellar/submission_service");
    const svc: SubmissionService = getSubmissionService();
    jest.spyOn(svc, "submit").mockResolvedValue({
      hash: "h",
      status: "completed",
      network: "horizon",
      attempts: 1,
    });

    const res = await POST(request({ signedXdr: xdr }));
    expect(res.status).toBe(200);
    expect(dbMod.__values).toHaveBeenCalledWith(
      expect.objectContaining({ type: "blockchain_submission", status: "completed", userId: "user-1" }),
    );
    expect(dbMod.__onConflictDoNothing).toHaveBeenCalled();
  });
});
