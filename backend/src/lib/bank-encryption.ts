import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";

export class BankEncryptionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BankEncryptionConfigError";
  }
}

export class BankEncryptionKeyVersionError extends Error {
  constructor(payloadVersion: number, activeVersion: number) {
    super(`Account number key version ${payloadVersion} is not supported by active key version ${activeVersion}`);
    this.name = "BankEncryptionKeyVersionError";
  }
}

export interface EncryptedAccountNumber {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

export interface AccountRoutingQualifiers {
  swiftBic?: string | null;
  sortCode?: string | null;
  bankCode?: string | null;
}

const IV_BYTES = 12;
const KEY_BYTES = 32;
const MIN_FINGERPRINT_KEY_BYTES = 32;

function decodeKey(raw: string | undefined, name: string, minBytes: number): Buffer {
  if (!raw?.trim()) throw new BankEncryptionConfigError(`${name} is not configured`);
  const value = raw.trim();
  let key: Buffer;

  if (/^(?:[0-9a-fA-F]{2})+$/.test(value)) {
    key = Buffer.from(value, "hex");
  } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const unpadded = value.replace(/=+$/, "");
    if (unpadded.length % 4 === 1) {
      throw new BankEncryptionConfigError(`${name} must be valid hex or base64`);
    }
    key = Buffer.from(unpadded, "base64");
    if (key.toString("base64").replace(/=+$/, "") !== unpadded) {
      throw new BankEncryptionConfigError(`${name} must be valid hex or base64`);
    }
  } else {
    throw new BankEncryptionConfigError(`${name} must be hex or base64`);
  }

  if (key.length < minBytes) {
    throw new BankEncryptionConfigError(`${name} must decode to at least ${minBytes} bytes`);
  }
  return key;
}

function getEncryptionKey(): { key: Buffer; version: number } {
  const key = decodeKey(
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY,
    "BANK_ACCOUNT_ENCRYPTION_KEY",
    KEY_BYTES,
  );
  if (key.length !== KEY_BYTES) {
    throw new BankEncryptionConfigError("BANK_ACCOUNT_ENCRYPTION_KEY must decode to exactly 32 bytes");
  }

  const rawVersion = process.env.BANK_ACCOUNT_ENCRYPTION_KEY_VERSION;
  const version = rawVersion === undefined || rawVersion.trim() === "" ? 1 : Number(rawVersion);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new BankEncryptionConfigError("BANK_ACCOUNT_ENCRYPTION_KEY_VERSION must be a positive integer");
  }
  return { key, version };
}

export function normalizeAccountNumber(value: string): string {
  return value.replace(/[\s-]/g, "").toUpperCase();
}

function canonicalRouting(routing?: AccountRoutingQualifiers): string {
  return [
    routing?.swiftBic?.trim().toUpperCase() ?? "",
    routing?.sortCode?.trim().toUpperCase() ?? "",
    routing?.bankCode?.trim().toUpperCase() ?? "",
  ].join("\u0000");
}

export function fingerprintAccountNumber(
  accountNumber: string,
  routing?: AccountRoutingQualifiers,
): string {
  const key = decodeKey(
    process.env.BANK_ACCOUNT_FINGERPRINT_KEY,
    "BANK_ACCOUNT_FINGERPRINT_KEY",
    MIN_FINGERPRINT_KEY_BYTES,
  );
  const normalized = normalizeAccountNumber(accountNumber);
  return createHmac("sha256", key)
    .update(`${normalized}\u0000${canonicalRouting(routing)}`, "utf8")
    .digest("hex");
}

export function validateEncryptionConfig(): void {
  getEncryptionKey();
  decodeKey(
    process.env.BANK_ACCOUNT_FINGERPRINT_KEY,
    "BANK_ACCOUNT_FINGERPRINT_KEY",
    MIN_FINGERPRINT_KEY_BYTES,
  );
}

export function encryptAccountNumber(accountNumber: string): EncryptedAccountNumber {
  const { key, version } = getEncryptionKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(normalizeAccountNumber(accountNumber), "utf8"),
    cipher.final(),
  ]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    keyVersion: version,
  };
}

export function decryptAccountNumber(
  payload: EncryptedAccountNumber,
): string {
  const { key, version } = getEncryptionKey();
  if (payload.keyVersion !== version) {
    throw new BankEncryptionKeyVersionError(payload.keyVersion, version);
  }
  const iv = Buffer.from(payload.iv, "base64");
  const authTag = Buffer.from(payload.authTag, "base64");
  if (iv.length !== IV_BYTES || authTag.length !== 16) {
    throw new Error("Invalid encrypted account-number payload");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}
