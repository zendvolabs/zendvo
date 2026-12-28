import { Keypair } from "@stellar/stellar-sdk";
import {
  buildWebhookSignaturePayload,
  parseSignatureHeader,
  verifySep24WebhookSignature,
} from "@/lib/stellar/webhook_signature";

const HOST = "api.zendvo.test";
const BODY = JSON.stringify({
  id: "anchor-tx-1",
  kind: "deposit",
  status: "completed",
  amount_out: "99.5",
  asset_code: "USDC",
});

function sign(keypair: Keypair, timestamp: number, host = HOST, body = BODY) {
  const payload = buildWebhookSignaturePayload(timestamp, host, body);
  const signature = keypair
    .sign(Buffer.from(payload, "utf8"))
    .toString("base64");
  return `t=${timestamp}, s=${signature}`;
}

describe("SEP-24 webhook signature verification", () => {
  const anchorKey = Keypair.random();
  const timestamp = 1_800_000_000;
  const now = new Date(timestamp * 1000);

  it("accepts a valid signature over timestamp, host and raw body", () => {
    const result = verifySep24WebhookSignature({
      rawBody: BODY,
      signatureHeader: sign(anchorKey, timestamp),
      host: HOST,
      publicKey: anchorKey.publicKey(),
      now,
    });

    expect(result).toEqual({ valid: true, timestamp });
  });

  it("accepts the configured anchor signing key from env", () => {
    const result = verifySep24WebhookSignature({
      rawBody: BODY,
      signatureHeader: sign(anchorKey, timestamp),
      host: HOST,
      now,
      env: { SEP24_ANCHOR_SIGNING_KEY: anchorKey.publicKey() },
    });

    expect(result.valid).toBe(true);
  });

  it("rejects a tampered body", () => {
    const result = verifySep24WebhookSignature({
      rawBody: BODY.replace("99.5", "9999"),
      signatureHeader: sign(anchorKey, timestamp),
      host: HOST,
      publicKey: anchorKey.publicKey(),
      now,
    });

    expect(result).toMatchObject({
      valid: false,
      reason: "invalid_signature",
    });
  });

  it("rejects a signature for a different host", () => {
    const result = verifySep24WebhookSignature({
      rawBody: BODY,
      signatureHeader: sign(anchorKey, timestamp, "evil.example.com"),
      host: HOST,
      publicKey: anchorKey.publicKey(),
      now,
    });

    expect(result.valid).toBe(false);
  });

  it("rejects stale timestamps", () => {
    const oldTimestamp = timestamp - 121;
    const result = verifySep24WebhookSignature({
      rawBody: BODY,
      signatureHeader: sign(anchorKey, oldTimestamp),
      host: HOST,
      publicKey: anchorKey.publicKey(),
      now,
    });

    expect(result).toMatchObject({
      valid: false,
      reason: "stale_timestamp",
    });
  });

  it("rejects missing and malformed headers", () => {
    expect(
      verifySep24WebhookSignature({
        rawBody: BODY,
        signatureHeader: null,
        host: HOST,
        publicKey: anchorKey.publicKey(),
        now,
      }),
    ).toMatchObject({ valid: false, reason: "missing_header" });

    expect(parseSignatureHeader("not-a-valid-header")).toBeNull();
    expect(parseSignatureHeader(`t=${timestamp}, v1=abc`)).toEqual({
      timestamp,
      signature: "abc",
    });
  });

  it("rejects when no valid signing key is configured", () => {
    const result = verifySep24WebhookSignature({
      rawBody: BODY,
      signatureHeader: sign(anchorKey, timestamp),
      host: HOST,
      now,
      env: {},
    });

    expect(result).toMatchObject({
      valid: false,
      reason: "misconfigured_signing_key",
    });
  });
});
