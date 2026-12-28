import cron from "node-cron";
import {
  SEP24_WEBHOOK_EVENT_TYPE,
  WebhookRetryQueue,
  parseSep24WebhookEvent,
  processSep24WebhookEvent,
  webhookRetryQueue,
} from "../services/webhookService";

export const DEFAULT_WEBHOOK_RETRY_CRON = "*/1 * * * *";
export const DEFAULT_WEBHOOK_RETRY_BATCH_SIZE = 20;

export interface WebhookRetrySummary {
  claimed: number;
  processed: number;
  retried: number;
  failed: number;
}

export type WebhookEventProcessor = (
  eventType: string,
  payload: unknown,
) => Promise<unknown>;

export interface ProcessWebhookRetriesOptions {
  limit?: number;
  now?: Date;
  queue?: WebhookRetryQueue;
  processor?: WebhookEventProcessor;
}

async function defaultProcessor(
  eventType: string,
  payload: unknown,
): Promise<unknown> {
  const normalized = eventType.trim().toLowerCase();
  if (
    normalized === SEP24_WEBHOOK_EVENT_TYPE ||
    normalized.startsWith("sep24")
  ) {
    const event = parseSep24WebhookEvent(payload);
    return await processSep24WebhookEvent(event);
  }
  throw new Error(`Unsupported webhook event type: ${eventType}`);
}

/** Claims due queue rows, processes them, and schedules retries on failure. */
export async function processDueWebhookRetries(
  options: ProcessWebhookRetriesOptions = {},
): Promise<WebhookRetrySummary> {
  const queue = options.queue ?? webhookRetryQueue;
  const processor = options.processor ?? defaultProcessor;
  const now = options.now ?? new Date();
  const limit = options.limit ?? DEFAULT_WEBHOOK_RETRY_BATCH_SIZE;

  const summary: WebhookRetrySummary = {
    claimed: 0,
    processed: 0,
    retried: 0,
    failed: 0,
  };

  const due = await queue.claimDue(limit, { now });
  summary.claimed = due.length;

  for (const row of due) {
    try {
      await processor(row.eventType, row.payload);
      await queue.recordSuccess(row.id);
      summary.processed += 1;
    } catch (error) {
      console.error(
        `[Webhook Retry] Failed to process webhook ${row.id}:`,
        error,
      );
      try {
        const result = await queue.recordFailure(row.id, error, now);
        if (result.retried) {
          summary.retried += 1;
        } else {
          summary.failed += 1;
        }
      } catch (recordError) {
        summary.failed += 1;
        console.error(
          `[Webhook Retry] Failed to record retry failure for ${row.id}:`,
          recordError,
        );
      }
    }
  }

  return summary;
}

/** Alias matching the job module name. */
export const processWebhookRetries = processDueWebhookRetries;
export const runWebhookRetryJob = processDueWebhookRetries;

/** Creates an overlap-safe runner for scheduled retry sweeps. */
export function createWebhookRetryRunner(
  processDue: () => Promise<WebhookRetrySummary> = processDueWebhookRetries,
) {
  let isProcessing = false;

  return async () => {
    if (isProcessing) {
      console.warn(
        "[Webhook Retry] Previous execution is still active. Skipping tick.",
      );
      return;
    }

    isProcessing = true;
    try {
      const summary = await processDue();
      if (summary.claimed > 0) {
        console.log(
          `[Webhook Retry] Claimed ${summary.claimed}; processed ${summary.processed}; retried ${summary.retried}; failed ${summary.failed}.`,
        );
      }
    } catch (error) {
      console.error("[Webhook Retry] Sweep failed:", error);
    } finally {
      isProcessing = false;
    }
  };
}

/** Registers the webhook retry sweep with the configured cron schedule. */
export function startWebhookRetryJob(
  schedule = process.env.WEBHOOK_RETRY_CRON || DEFAULT_WEBHOOK_RETRY_CRON,
) {
  return cron.schedule(schedule, createWebhookRetryRunner());
}

export const runWebhookRetryCron = startWebhookRetryJob;
