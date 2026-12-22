import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,

} from "@stellar/stellar-sdk";
import {
  SubmissionError,
  SubmissionService,
  backoffDelay,
  isTransientError,
} from "../../../src/lib/stellar/submission_service";

const passphrase = Networks.TESTNET;
const source = Keypair.random();

function buildTx(kind: "classic" | "soroban" = "classic", sign = true) {
  const account = new Account(source.publicKey(), "1");
  const builder = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: passphrase,
  }).setTimeout(30);
  if (kind === "classic") {
    builder.addOperation(
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: "1",
      }),
    );
  } else {
    builder.addOperation(Operation.extendFootprintTtl({ extendTo: 1000 }));
  }
  const tx = builder.build();
  if (sign) tx.sign(source);
  return tx;
}

const httpError = (status: number, data?: unknown) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });

function makeService(overrides: Partial<ConstructorParameters<typeof SubmissionService>[0]> = {}) {
  const sleep = jest.fn().mockResolvedValue(undefined);
  const horizon = { submitTransaction: jest.fn() };
  const soroban = { sendTransaction: jest.fn() };
  const service = new SubmissionService({
    networkPassphrase: passphrase,
    horizon,
    soroban,
    maxRetries: 3,
    baseDelayMs: 100,
    sleep,
    ...overrides,
  });
  return { service, horizon, soroban, sleep };
}

describe("SubmissionService.parse", () => {
  const { service } = makeService();

  it.each([
    ["empty", ""],
    ["non-string", 42],
    ["not base64", "not-base64!!"],
    ["bad padding", "abc"],
    ["base64 but not an envelope", Buffer.from("hello world").toString("base64")],
  ])("rejects %s input", (_label, input) => {
    expect(() => service.parse(input)).toThrow(SubmissionError);
    try {
      service.parse(input);
    } catch (error) {
      expect((error as SubmissionError).code).toBe("INVALID_XDR");
    }
  });

  it("rejects oversized payloads", () => {
    expect(() => service.parse("A".repeat(100_004))).toThrow(/too large/);
  });

  it("rejects unsigned transactions", () => {
    const tx = buildTx("classic", false);
    expect(() => service.parse(tx.toXDR())).toThrow(/not signed/);
  });

  it("routes classic transactions to Horizon and Soroban ops to RPC", () => {
    const classic = buildTx("classic");
    const soroban = buildTx("soroban");
    expect(service.parse(classic.toXDR())).toMatchObject({
      network: "horizon",
      hash: classic.hash().toString("hex"),
    });
    expect(service.parse(soroban.toXDR()).network).toBe("soroban");
  });

  it("detects Soroban ops inside a fee-bump envelope", () => {
    const inner = buildTx("soroban");
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      source,
      "200",
      inner,
      passphrase,
    );
    feeBump.sign(source);
    expect(service.parse(feeBump.toXDR()).network).toBe("soroban");
  });
});

describe("SubmissionService.submit via Horizon", () => {
  it("returns completed on success", async () => {
    const { service, horizon } = makeService();
    const tx = buildTx();
    horizon.submitTransaction.mockResolvedValue({ hash: "abc", ledger: 7 });

    await expect(service.submit(tx.toXDR())).resolves.toEqual({
      hash: "abc",
      status: "completed",
      network: "horizon",
      attempts: 1,
      ledger: 7,
    });
  });

  it("retries 502/503/504 with exponential backoff, then succeeds", async () => {
    const { service, horizon, sleep } = makeService();
    horizon.submitTransaction
      .mockRejectedValueOnce(httpError(502))
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(httpError(504))
      .mockResolvedValue({ hash: "abc" });

    const result = await service.submit(buildTx().toXDR());
    expect(result.attempts).toBe(4);
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it("gives up with NETWORK_UNAVAILABLE after maxRetries", async () => {
    const { service, horizon, sleep } = makeService({ maxRetries: 2 });
    horizon.submitTransaction.mockRejectedValue(httpError(503));
    const tx = buildTx();

    await expect(service.submit(tx.toXDR())).rejects.toMatchObject({
      code: "NETWORK_UNAVAILABLE",
      details: { attempts: 3, httpStatus: 503, hash: tx.hash().toString("hex") },
    });
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("retries connection errors", async () => {
    const { service, horizon } = makeService();
    horizon.submitTransaction
      .mockRejectedValueOnce(Object.assign(new Error("reset"), { code: "ECONNRESET" }))
      .mockResolvedValue({ hash: "abc" });
    await expect(service.submit(buildTx().toXDR())).resolves.toMatchObject({ attempts: 2 });
  });

  it("does not retry a 400 and surfaces result codes", async () => {
    const { service, horizon, sleep } = makeService();
    horizon.submitTransaction.mockRejectedValue(
      httpError(400, {
        extras: {
          result_codes: { transaction: "tx_bad_seq" },
          result_xdr: "AAAA",
        },
      }),
    );

    await expect(service.submit(buildTx().toXDR())).rejects.toMatchObject({
      code: "TRANSACTION_REJECTED",
      details: {
        httpStatus: 400,
        resultCodes: { transaction: "tx_bad_seq" },
        errorResultXdr: "AAAA",
      },
    });
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rethrows unexpected non-HTTP errors untouched", async () => {
    const { service, horizon } = makeService();
    const boom = new TypeError("boom");
    horizon.submitTransaction.mockRejectedValue(boom);
    await expect(service.submit(buildTx().toXDR())).rejects.toBe(boom);
  });

  it("rethrows unexpected 500 errors without retrying", async () => {
    const { service, horizon } = makeService();
    horizon.submitTransaction.mockRejectedValue(httpError(500));
    await expect(service.submit(buildTx().toXDR())).rejects.toMatchObject({
      response: { status: 500 },
    });
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("SubmissionService.submit via Soroban RPC", () => {
  it("returns pending for PENDING and DUPLICATE", async () => {
    const { service, soroban } = makeService();
    soroban.sendTransaction.mockResolvedValueOnce({ status: "PENDING", hash: "h1" });
    await expect(service.submit(buildTx("soroban").toXDR())).resolves.toEqual({
      hash: "h1",
      status: "pending",
      network: "soroban",
      attempts: 1,
    });

    soroban.sendTransaction.mockResolvedValueOnce({ status: "DUPLICATE", hash: "h1" });
    await expect(service.submit(buildTx("soroban").toXDR())).resolves.toMatchObject({
      status: "pending",
    });
  });

  it("retries TRY_AGAIN_LATER", async () => {
    const { service, soroban, sleep } = makeService();
    soroban.sendTransaction
      .mockResolvedValueOnce({ status: "TRY_AGAIN_LATER", hash: "h" })
      .mockResolvedValue({ status: "PENDING", hash: "h" });
    await expect(service.submit(buildTx("soroban").toXDR())).resolves.toMatchObject({
      attempts: 2,
    });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("maps ERROR to TRANSACTION_REJECTED with the error result XDR", async () => {
    const { service, soroban } = makeService();
    const errorResult = { toXDR: jest.fn().mockReturnValue("RESULT") };
    soroban.sendTransaction.mockResolvedValue({ status: "ERROR", hash: "h", errorResult });
    await expect(service.submit(buildTx("soroban").toXDR())).rejects.toMatchObject({
      code: "TRANSACTION_REJECTED",
      details: { hash: "h", errorResultXdr: "RESULT", attempts: 1 },
    });
  });
});

describe("SubmissionService configuration", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it("fails clearly when no Horizon URL is configured", async () => {
    delete process.env.STELLAR_HORIZON_URL;
    delete process.env.HORIZON_URL;
    const service = new SubmissionService({ networkPassphrase: passphrase });
    await expect(service.submit(buildTx().toXDR())).rejects.toMatchObject({
      code: "NETWORK_UNAVAILABLE",
      message: expect.stringMatching(/STELLAR_HORIZON_URL/),
    });
  });

  it("fails clearly when no Soroban RPC URL is configured", async () => {
    delete process.env.SOROBAN_RPC_URL;
    delete process.env.STELLAR_RPC_URL;
    const service = new SubmissionService({ networkPassphrase: passphrase });
    await expect(service.submit(buildTx("soroban").toXDR())).rejects.toMatchObject({
      code: "NETWORK_UNAVAILABLE",
      message: expect.stringMatching(/SOROBAN_RPC_URL/),
    });
  });

  it("defaults the passphrase from STELLAR_NETWORK_PASSPHRASE", () => {
    process.env.STELLAR_NETWORK_PASSPHRASE = Networks.PUBLIC;
    expect(new SubmissionService().networkPassphrase).toBe(Networks.PUBLIC);
  });
});

describe("helpers", () => {
  it("classifies transient errors", () => {
    expect(isTransientError(httpError(502))).toBe(true);
    expect(isTransientError({ status: 504 })).toBe(true);
    expect(isTransientError(httpError(400))).toBe(false);
    expect(isTransientError(httpError(500))).toBe(false);
    expect(isTransientError({ code: "ETIMEDOUT" })).toBe(true);
    expect(isTransientError(new Error("x"))).toBe(false);
    expect(isTransientError(null)).toBe(false);
  });

  it("caps exponential backoff", () => {
    const max = () => 0.999999;
    expect(backoffDelay(0, 100, 1000, max)).toBe(99);
    expect(backoffDelay(2, 100, 1000, max)).toBe(399);
    expect(backoffDelay(10, 100, 1000, max)).toBe(999);
    expect(backoffDelay(3, 100, 1000, () => 0)).toBe(0);
  });
});

