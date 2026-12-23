import { Keypair } from "@stellar/stellar-sdk";
import { NextRequest } from "next/server";
import { buildWebhookSignaturePayload } from "@/lib/stellar/webhook_signature";
import {
  enqueueSep24WebhookRetry,
  processSep24WebhookEvent,
} from "@/server/services/webhookService";
import { POST } from "@/api/webhooks/sep24/route";

jest.mock("@/server/services/webhookService", () => {
  const actual = jest.requireActual("@/server/services/webhookService");
  return {
    ...actual,
    processSep24WebhookEvent: jest.fn(),
    enqueueSep24WebhookRetry: jest.fn(),
  };
});

const HOST = "api.zendvo.test";
const URL = `https://${HOST}/api/webhooks/sep24`;
const anchorKey = Keypair.random();
const BODY = JSON.stringify({
  id: "anchor-tx-1",
  kind: "deposit",
  status: "completed",
  amount_out: "25",
  asset_code: "USDC",
});

function makeRequest(
  body = BODY,
  signature?: string | null,
): NextRequest {
  const timestamp = Math.floor(Date.now() / 1000);
  const signed =
    signature === undefined
      ? `t=${timestamp}, s=${anchorKey
          .sign(
            Buffer.from(
              buildWebhookSignaturePayload(timestamp, HOST, body),
              "utf8",
            ),
          )
          .toString("base64")}`
      : signature;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (signed) headers.signature = signed;
  return new NextRequest(URL, { method: "POST", headers, body });
}

describe("POST /api/webhooks/sep24", () => {
  const originalKey = process.env.SEP24_ANCHOR_SIGNING_KEY;

  beforeAll(() => {
    process.env.SEP24_ANCHOR_SIGNING_KEY = anchorKey.publicKey();
  });

  afterAll(() => {
    if (originalKey === undefined) {
      delete process.env.SEP24_ANCHOR_SIGNING_KEY;
    } else {
      process.env.SEP24_ANCHOR_SIGNING_KEY = originalKey;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("verifies and processes a valid signed callback", async () => {
    (processSep24WebhookEvent as jest.Mock).mockResolvedValue({
      status: "processed",
      transactionId: "tx-1",
      transactionStatus: "completed",
    });

    const response = await POST(makeRequest());

    expect(response.status).toBe(200);
    expect(processSep24WebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: "anchor-tx-1", status: "completed" }),
    );
    expect(enqueueSep24WebhookRetry).not.toHaveBeenCalled();
  });

  it("rejects a missing or invalid signature before parsing", async () => {
    const missing = await POST(makeRequest(BODY, null));
    expect(missing.status).toBe(401);

    const tampered = await POST(makeRequest(BODY, "t=1, s=abc"));
    expect(tampered.status).toBe(401);
    expect(processSep24WebhookEvent).not.toHaveBeenCalled();
  });

  it("queues processing failures for background retry", async () => {
    (processSep24WebhookEvent as jest.Mock).mockRejectedValue(
      new Error("db unavailable"),
    );
    (enqueueSep24WebhookRetry as jest.Mock).mockResolvedValue({ id: "row-1" });
    const consoleError = jest.spyOn(console, "error").mockImplementation();

    const response = await POST(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(202);
    expect(json).toEqual({ received: true, queued: true });
    expect(enqueueSep24WebhookRetry).toHaveBeenCalledWith(
      expect.objectContaining({ id: "anchor-tx-1" }),
    );
    consoleError.mockRestore();
  });

  it("returns 400 for an invalid payload after signature verification", async () => {
    const body = JSON.stringify({ status: "completed" });
    const response = await POST(makeRequest(body));

    expect(response.status).toBe(400);
    expect(processSep24WebhookEvent).not.toHaveBeenCalled();
  });
});
