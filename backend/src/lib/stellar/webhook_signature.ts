import { Keypair, StrKey } from "@stellar/stellar-sdk";

/**
 * SEP-24 URL callback signature verification.
 *
 * Anchors sign callbacks with the key advertised as `SIGNING_KEY` in their
 * stellar.toml. The signed payload is `<timestamp>.<host>.<raw body>` and the
 * signature travels in the `Signature` header (or the deprecated
 * `X-Stellar-Signature` header) as `t=<unix seconds>, s=<base64 signature>`.
 */

export const DEFAULT_SIGNATURE_MAX_AGE_SECONDS = 120;

const SIGNING_KEY_ENV_NAMES = [
  "SEP24_ANCHOR_SIGNING_KEY",
  "ANCHOR_SIGNING_KEY",
  "SEP24_SIGNING_KEY",
  "SEP24_WEBHOOK_PUBLIC_KEY",
  "SEP24_ANCHOR_PUBLIC_KEY",
  "STELLAR_ANCHOR_SIGNING_KEY",
] as const;

export interface ParsedWebhookSignature {
  timestamp: number;
  signature: string;
}

export type WebhookSignatureFailureReason =
  | "missing_header"
  | "malformed_header"
  | "stale_timestamp"
  | "misconfigured_signing_key"
  | "invalid_signature";

export type WebhookSignatureResult =
  | { valid: true; timestamp: number }
  | { valid: false; reason: WebhookSignatureFailureReason; detail: string };

export interface VerifyWebhookSignatureOptions {
  rawBody: Buffer | string;
  signatureHeader: string | null | undefined;
  /** Host of the callback URL the anchor signed, e.g. `api.example.com`. */
  host: string;
  /** Anchor signing public key. Defaults to the configured env key(s). */
  publicKey?: string;
  publicKeys?: string[];
  /** Override current time (milliseconds or Date), primarily for tests. */
  now?: Date | number;
  maxAgeSeconds?: number;
  env?: NodeJS.ProcessEnv;
}

/** Parses a `t=..., s=...` (or legacy `v1=...`) signature header. */
export function parseSignatureHeader(
  header: string | null | undefined,
): ParsedWebhookSignature | null {
  if (!header || header.trim().length === 0) return null;

  let timestamp: number | null = null;
  let signature: string | null = null;

  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) return null;

    const key = trimmed.slice(0, separator).trim().toLowerCase();
    const value = trimmed.slice(separator + 1).trim();
    if (!value) return null;

    if (key === "t") {
      if (!/^\d+$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === "s" || key === "v1") {
      signature = value;
    }
  }

  if (
    timestamp === null ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    !signature
  ) {
    return null;
  }

  return { timestamp, signature };
}

/** Returns the payload string the anchor signs for a callback. */
export function buildWebhookSignaturePayload(
  timestamp: number | string,
  host: string,
  rawBody: Buffer | string,
): string {
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  return `${timestamp}.${host}.${body}`;
}

function getMaxAgeSeconds(
  maxAgeSeconds: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (typeof maxAgeSeconds === "number" && maxAgeSeconds > 0) {
    return maxAgeSeconds;
  }
  const configured = Number(env.SEP24_WEBHOOK_MAX_AGE_SECONDS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_SIGNATURE_MAX_AGE_SECONDS;
}

/** Reads the configured anchor signing key(s), accepting rotation via comma. */
export function getAnchorSigningKeys(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  for (const name of SIGNING_KEY_ENV_NAMES) {
    const raw = env[name];
    if (!raw) continue;

    const keys: string[] = [];
    for (const value of raw.split(",")) {
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (StrKey.isValidEd25519SecretSeed(trimmed)) {
        keys.push(Keypair.fromSecret(trimmed).publicKey());
      } else {
        keys.push(trimmed);
      }
    }
    if (keys.length > 0) return keys;
  }
  return [];
}

function toPublicKey(key: string): string | null {
  const trimmed = key.trim();
  if (StrKey.isValidEd25519SecretSeed(trimmed)) {
    return Keypair.fromSecret(trimmed).publicKey();
  }
  return StrKey.isValidEd25519PublicKey(trimmed) ? trimmed : null;
}

/**
 * Verifies a SEP-24 callback signature. Never trusts unverified payloads:
 * every failure mode returns `{ valid: false }` with a reason.
 */
export function verifyWebhookSignature(
  options: VerifyWebhookSignatureOptions,
): WebhookSignatureResult {
  const {
    rawBody,
    signatureHeader,
    host,
    now,
    env = process.env,
  } = options;

  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return {
      valid: false,
      reason: "missing_header",
      detail: "Missing Signature or X-Stellar-Signature header",
    };
  }

  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    return {
      valid: false,
      reason: "malformed_header",
      detail: "Malformed webhook signature header",
    };
  }

  const nowSeconds = Math.floor(
    (now instanceof Date ? now.getTime() : (now ?? Date.now())) / 1000,
  );
  const maxAge = getMaxAgeSeconds(options.maxAgeSeconds, env);
  if (Math.abs(nowSeconds - parsed.timestamp) > maxAge) {
    return {
      valid: false,
      reason: "stale_timestamp",
      detail: "Webhook signature timestamp is outside the allowed window",
    };
  }

  const configuredKeys =
    options.publicKeys && options.publicKeys.length > 0
      ? options.publicKeys
      : options.publicKey
        ? [options.publicKey]
        : getAnchorSigningKeys(env);

  const publicKeys = configuredKeys
    .map(toPublicKey)
    .filter((key): key is string => key !== null);

  if (publicKeys.length === 0) {
    return {
      valid: false,
      reason: "misconfigured_signing_key",
      detail: "No valid SEP-24 anchor signing key is configured",
    };
  }

  const normalizedHost = host.includes("://") ? new URL(host).host : host;
  const payload = Buffer.from(
    buildWebhookSignaturePayload(parsed.timestamp, normalizedHost, rawBody),
    "utf8",
  );
  const signature = Buffer.from(parsed.signature, "base64");

  if (signature.length === 0) {
    return {
      valid: false,
      reason: "malformed_header",
      detail: "Webhook signature is not valid base64",
    };
  }

  for (const publicKey of publicKeys) {
    try {
      if (Keypair.fromPublicKey(publicKey).verify(payload, signature)) {
        return { valid: true, timestamp: parsed.timestamp };
      }
    } catch {
      // Try the next configured key before rejecting.
    }
  }

  return {
    valid: false,
    reason: "invalid_signature",
    detail: "Webhook signature verification failed",
  };
}

/** Convenience alias used by the SEP-24 webhook route. */
export function verifySep24WebhookSignature(
  options: VerifyWebhookSignatureOptions,
): WebhookSignatureResult {
  return verifyWebhookSignature(options);
}
