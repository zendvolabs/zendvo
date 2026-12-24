import { NextRequest } from "next/server";
import { POST } from "../../../src/api/wallet/banks/route";
import { getAuthPayload } from "../../../src/lib/auth-session";
import {
  decryptAccountNumber,
  encryptAccountNumber,
  fingerprintAccountNumber,
} from "../../../src/lib/bank-encryption";

jest.mock("../../../src/lib/auth-session", () => ({ getAuthPayload: jest.fn() }));
jest.mock("../../../src/lib/db", () => {
  const returning = jest.fn();
  const values = jest.fn().mockReturnValue({ returning });
  const insert = jest.fn().mockReturnValue({ values });
  const findFirst = jest.fn();
  return { db: { insert, query: { bankAccounts: { findFirst } } }, __mock: { returning, values, insert, findFirst } };
});
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { __mock } = require("../../../src/lib/db");

const ENC_KEY = "a".repeat(64);
const FP_KEY = "b".repeat(64);
const validBody = {
  bankName: "Access Bank",
  accountName: "Ada Lovelace",
  accountNumber: "0123456789",
  country: "ng",
  currency: "ngn",
  swiftBic: "abngngla",
  bankCode: "044",
};

function request(body: unknown, raw = false) {
  return new NextRequest("http://localhost:3000/api/wallet/banks", {
    method: "POST",
    headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: raw ? body as string : JSON.stringify(body),
  });
}

describe("POST /api/wallet/banks", () => {
  const auth = getAuthPayload as jest.Mock;
  const originalEnv = { ...process.env };
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = "test-only-jwt-secret";
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY = ENC_KEY;
    process.env.BANK_ACCOUNT_FINGERPRINT_KEY = FP_KEY;
    delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY_VERSION;
    auth.mockResolvedValue({ userId: "user-1" });
    __mock.findFirst.mockResolvedValue(undefined);
    __mock.values.mockReturnValue({ returning: __mock.returning });
    __mock.returning.mockImplementation(async () => [{
      id: "acct-1",
      ...__mock.values.mock.calls[0][0],
      isDefault: false,
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
    }]);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.env = { ...originalEnv };
  });

  it("fails closed when the JWT signing secret is not configured", async () => {
    delete process.env.JWT_SECRET;
    const res = await POST(request(validBody));
    expect(res.status).toBe(500);
    expect(auth).not.toHaveBeenCalled();
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated requests", async () => {
    auth.mockResolvedValue(null);
    expect((await POST(request(validBody))).status).toBe(401);
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON", async () => {
    expect((await POST(request("{", true))).status).toBe(400);
  });

  it("validates input without echoing account details", async () => {
    const res = await POST(request({ ...validBody, accountNumber: "123;DROP" }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain("123;DROP");
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("rejects unassigned country and currency codes", async () => {
    expect((await POST(request({ ...validBody, country: "ZZ" }))).status).toBe(400);
    expect((await POST(request({ ...validBody, currency: "ZZZ" }))).status).toBe(400);
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("rejects request bodies larger than 16KB before JSON validation", async () => {
    const oversized = JSON.stringify({ ...validBody, bankName: "x".repeat(17 * 1024) });
    const res = await POST(request(oversized, true));
    expect(res.status).toBe(413);
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("stores encrypted account details and returns only an allow-listed response", async () => {
    const res = await POST(request(validBody));
    expect(res.status).toBe(201);
    const stored = __mock.values.mock.calls[0][0];
    expect(stored.userId).toBe("user-1");
    expect(stored.accountNumberLast4).toBe("6789");
    expect(stored.country).toBe("NG");
    expect(stored.currency).toBe("NGN");
    expect(stored.accountNumberCiphertext).not.toContain("0123456789");
    expect(decryptAccountNumber({
      ciphertext: stored.accountNumberCiphertext,
      iv: stored.accountNumberIv,
      authTag: stored.accountNumberAuthTag,
      keyVersion: stored.accountNumberKeyVersion,
    })).toBe("0123456789");
    const response = await res.json();
    expect(JSON.stringify(response)).not.toContain("0123456789");
    expect(response.data.id).toBe("acct-1");
  });

  it("returns the existing id on duplicate so a retried create can be recovered", async () => {
    __mock.findFirst.mockResolvedValue({ id: "acct-existing" });
    const res = await POST(request(validBody));
    expect(res.status).toBe(409);
    expect((await res.json()).bankAccountId).toBe("acct-existing");
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("fails closed before duplicate lookup if encryption config is missing", async () => {
    delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
    __mock.findFirst.mockResolvedValue({ id: "acct-existing" });
    const res = await POST(request(validBody));
    expect(res.status).toBe(500);
    expect(__mock.findFirst).not.toHaveBeenCalled();
    expect(__mock.insert).not.toHaveBeenCalled();
  });

  it("handles a concurrent duplicate insert", async () => {
    __mock.findFirst.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "acct-race" });
    __mock.returning.mockRejectedValue(Object.assign(new Error("duplicate"), { code: "23505" }));
    const res = await POST(request(validBody));
    expect(res.status).toBe(409);
    expect((await res.json()).bankAccountId).toBe("acct-race");
  });

  it("does not leak database errors", async () => {
    __mock.returning.mockRejectedValue(new Error("database password secret"));
    const res = await POST(request(validBody));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
  });
});

describe("bank-encryption", () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY = ENC_KEY;
    process.env.BANK_ACCOUNT_FINGERPRINT_KEY = FP_KEY;
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY_VERSION = "1";
  });
  afterEach(() => { process.env = { ...originalEnv }; });

  it("normalizes account numbers before encryption and fingerprinting", () => {
    expect(fingerprintAccountNumber("0123 4567-89")).toBe(fingerprintAccountNumber("0123456789"));
    expect(decryptAccountNumber(encryptAccountNumber("0123 4567-89"))).toBe("0123456789");
  });

  it("uses routing qualifiers in the fingerprint", () => {
    const first = fingerprintAccountNumber("0123456789", { swiftBic: "ABNGNGLA", bankCode: "044" });
    expect(fingerprintAccountNumber("0123456789", { swiftBic: "abngngla", bankCode: "044" })).toBe(first);
    expect(fingerprintAccountNumber("0123456789", { swiftBic: "ABNGNGLA", bankCode: "058" })).not.toBe(first);
  });

  it("authenticates ciphertext and rejects tampering", () => {
    const encrypted = encryptAccountNumber("0123456789");
    const bytes = Buffer.from(encrypted.ciphertext, "base64");
    bytes[0] ^= 1;
    expect(() => decryptAccountNumber({ ...encrypted, ciphertext: bytes.toString("base64") })).toThrow();
  });

  it("rejects a different active key version", () => {
    const encrypted = encryptAccountNumber("0123456789");
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY_VERSION = "2";
    expect(() => decryptAccountNumber(encrypted)).toThrow(/key version/);
  });

  it("rejects malformed or undersized keys", () => {
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY = "abc!";
    expect(() => encryptAccountNumber("0123456789")).toThrow();
  });
});
