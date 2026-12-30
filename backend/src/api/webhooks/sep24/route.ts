import { NextRequest, NextResponse } from "next/server";
import { verifySep24WebhookSignature } from "@/lib/stellar/webhook_signature";
import {
  Sep24WebhookPayloadError,
  enqueueSep24WebhookRetry,
  parseSep24WebhookEvent,
  processSep24WebhookEvent,
} from "@/server/services/webhookService";

export const dynamic = "force-dynamic";

/**
 * POST /api/webhooks/sep24
 *
 * Authenticated by the anchor's SEP-24 signature, not by a user session.
 * The raw body is verified before parsing. Processing failures are queued in
 * `WebhookRetryQueue` and acknowledged with 202 so the anchor does not have to
 * redeliver while the background job retries.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const rawBody = Buffer.from(await request.arrayBuffer());
    const signatureHeader =
      request.headers.get("signature") ??
      request.headers.get("x-stellar-signature");

    let host: string;
    try {
      host = new URL(request.url).host;
    } catch {
      return NextResponse.json(
        { error: "Invalid request URL" },
        { status: 400 },
      );
    }

    const verification = verifySep24WebhookSignature({
      rawBody,
      signatureHeader,
      host,
    });

    if (!verification.valid) {
      if (verification.reason === "misconfigured_signing_key") {
        console.error(
          "[SEP24_WEBHOOK_CONFIG_ERROR]",
          verification.detail,
        );
        return NextResponse.json(
          { error: "Webhook verification is not configured" },
          { status: 500 },
        );
      }

      const status =
        verification.reason === "malformed_header" ? 400 : 401;
      return NextResponse.json(
        { error: verification.detail },
        { status },
      );
    }

    let event;
    try {
      event = parseSep24WebhookEvent(rawBody.toString("utf8"));
    } catch (error) {
      if (error instanceof Sep24WebhookPayloadError) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      throw error;
    }

    try {
      const result = await processSep24WebhookEvent(event);
      return NextResponse.json({
        received: true,
        queued: false,
        status: result.status,
        transactionId: result.transactionId ?? null,
      });
    } catch (processingError) {
      console.error(
        "[SEP24_WEBHOOK_PROCESSING_ERROR]",
        processingError,
      );

      try {
        // Queue the original payload so the retry parser can recover every
        // field (snake_case/camelCase) without losing data on normalisation.
        await enqueueSep24WebhookRetry(event.raw);
      } catch (queueError) {
        console.error(
          "[SEP24_WEBHOOK_QUEUE_ERROR]",
          queueError,
        );
        return NextResponse.json(
          { error: "Failed to process or queue webhook" },
          { status: 500 },
        );
      }

      return NextResponse.json(
        { received: true, queued: true },
        { status: 202 },
      );
    }
  } catch (error) {
    console.error("[SEP24_WEBHOOK_ERROR]", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}
