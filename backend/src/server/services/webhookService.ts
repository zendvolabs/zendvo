import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/lib/db";
import {
  transactions,
  wallets,
  webhookRetryQueue as webhookRetryQueueTable,
} from "@/lib/db/schema";

export const SEP24_WEBHOOK_EVENT_TYPE = "sep24.transaction";
export const DEFAULT_WEBHOOK_MAX_RETRIES = 5;
export const DEFAULT_RETRY_BASE_DELAY_MS = 60_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60 * 60 * 1000;
export const DEFAULT_RETRY_CLAIM_TTL_MS = 5 * 60 * 1000;

export type Sep24TransactionStatus =
  | "incomplete"
  | "created"
  | "pending_user_transfer_start"
  | "pending_user_transfer_complete"
  | "pending_anchor"
  | "pending_trust"
  | "pending_stellar"
  | "pending_external"
  | "pending_user"
  | "on_hold"
  | "no_market"
  | "too_small"
  | "too_large"
  | "completed"
  | "refunded"
  | "expired"
  | "error";

export interface Sep24WebhookEvent {
  id: string;
  kind?: string;
  status: Sep24TransactionStatus | string;
  amountIn?: string;
  amountOut?: string;
  amountFee?: string;
  assetCode?: string;
  stellarTransactionId?: string;
  from?: string;
  to?: string;
  message?: string;
  raw: Record<string, unknown>;
}

export class Sep24WebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Sep24WebhookPayloadError";
  }
}

const STATUS_ALIASES: Record<string, string> = {
  pending: "pending_anchor",
  in_review: "pending_anchor",
  processing: "pending_anchor",
  ready: "pending_user_transfer_complete",
  ready_to_complete: "pending_user_transfer_complete",
  transaction_completed: "completed",
  complete: "completed",
  success: "completed",
  failed: "error",
  failure: "error",
  error_occured: "error",
  error_occurred: "error",
};

const FAILURE_ANCHOR_STATUSES = new Set([
  "error",
  "expired",
  "no_market",
  "too_small",
  "too_large",
  "refunded",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function firstString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function normalizeSep24Status(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  return STATUS_ALIASES[normalized] ?? normalized;
}

/** Parses and normalizes a SEP-24 callback payload (bare or wrapped). */
export function parseSep24WebhookEvent(input: unknown): Sep24WebhookEvent {
  let value: unknown = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Sep24WebhookPayloadError("Webhook body is not valid JSON");
    }
  }

  let record = asRecord(value);
  if (!record) {
    throw new Sep24WebhookPayloadError("Webhook body must be a JSON object");
  }

  // Some anchors wrap the transaction object in `transaction` or `data`.
  for (const wrapperKey of ["transaction", "data"]) {
    const nested = asRecord(record[wrapperKey]);
    if (nested && (nested.id || nested.transaction_id || nested.txn_id)) {
      record = nested;
      break;
    }
  }

  const id = firstString(record, ["id", "transaction_id", "txn_id"]);
  if (!id) {
    throw new Sep24WebhookPayloadError(
      "Webhook payload is missing the anchor transaction id",
    );
  }

  const rawStatus = firstString(record, [
    "status",
    "transaction_status",
    "event",
    "status_code",
  ]);
  if (!rawStatus) {
    throw new Sep24WebhookPayloadError("Webhook payload is missing status");
  }

  const kind = firstString(record, ["kind"]);
  const typeValue = firstString(record, ["type"]);
  const normalizedKind =
    kind ??
    (typeValue === "deposit" || typeValue === "withdrawal"
      ? typeValue
      : undefined);

  return {
    id,
    kind: normalizedKind,
    status: normalizeSep24Status(rawStatus),
    amountIn: firstString(record, ["amount_in", "amount"]),
    amountOut: firstString(record, ["amount_out"]),
    amountFee: firstString(record, ["amount_fee"]),
    assetCode: firstString(record, ["asset_code", "asset"]),
    stellarTransactionId: firstString(record, [
      "stellar_transaction_id",
      "stellar_tx_id",
      "blockchain_tx_hash",
    ]),
    from: firstString(record, ["from"]),
    to: firstString(record, ["to"]),
    message: firstString(record, ["message", "error", "error_message"]),
    raw: record,
  };
}

export type InternalTransactionStatus =
  | "pending"
  | "submitted"
  | "completed"
  | "failed";

export function mapSep24StatusToTransactionStatus(
  status: string,
): InternalTransactionStatus {
  const normalized = normalizeSep24Status(status);
  if (normalized === "completed") return "completed";
  if (FAILURE_ANCHOR_STATUSES.has(normalized)) return "failed";
  return "submitted";
}

function parsePositiveAmount(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export interface Sep24ProcessingResult {
  status: "processed" | "already_processed" | "ignored";
  transactionId?: string;
  walletId?: string | null;
  credited?: boolean;
  transactionStatus?: InternalTransactionStatus;
}

/**
 * Applies a verified SEP-24 event to a matching transaction. Idempotent:
 * the transaction row is locked and terminal rows are never mutated or
 * credited twice, so duplicate anchor deliveries are safe.
 */
export async function processSep24WebhookEvent(
  event: Sep24WebhookEvent,
): Promise<Sep24ProcessingResult> {
  const targetStatus = mapSep24StatusToTransactionStatus(event.status);

  return await db.transaction(async (tx) => {
    const [byReference] = await tx
      .select()
      .from(transactions)
      .where(eq(transactions.reference, event.id))
      .limit(1)
      .for("update");

    let lockedTransaction = byReference;
    if (!lockedTransaction && event.stellarTransactionId) {
      const [byHash] = await tx
        .select()
        .from(transactions)
        .where(eq(transactions.blockchainTxHash, event.stellarTransactionId))
        .limit(1)
        .for("update");
      lockedTransaction = byHash;
    }

    if (!lockedTransaction) {
      return { status: "ignored" as const };
    }

    if (
      lockedTransaction.status === "completed" ||
      lockedTransaction.status === "failed"
    ) {
      return {
        status: "already_processed" as const,
        transactionId: lockedTransaction.id,
        walletId: lockedTransaction.walletId,
        transactionStatus: lockedTransaction.status,
      };
    }

    const now = new Date();
    const blockchainTxHash =
      event.stellarTransactionId ?? lockedTransaction.blockchainTxHash;

    if (targetStatus === "failed") {
      await tx
        .update(transactions)
        .set({
          status: "failed",
          blockchainTxHash,
          updatedAt: now,
        })
        .where(eq(transactions.id, lockedTransaction.id));

      return {
        status: "processed" as const,
        transactionId: lockedTransaction.id,
        walletId: lockedTransaction.walletId,
        credited: false,
        transactionStatus: "failed" as const,
      };
    }

    if (targetStatus !== "completed") {
      await tx
        .update(transactions)
        .set({
          status: "submitted",
          blockchainTxHash,
          updatedAt: now,
        })
        .where(eq(transactions.id, lockedTransaction.id));

      return {
        status: "processed" as const,
        transactionId: lockedTransaction.id,
        walletId: lockedTransaction.walletId,
        credited: false,
        transactionStatus: "submitted" as const,
      };
    }

    const creditedAmount =
      parsePositiveAmount(event.amountOut) ??
      parsePositiveAmount(event.amountIn) ??
      lockedTransaction.amount;

    if (!Number.isFinite(creditedAmount) || creditedAmount <= 0) {
      throw new Error(
        `Cannot complete transaction ${lockedTransaction.id}: invalid amount`,
      );
    }

    let walletId = lockedTransaction.walletId;
    let credited = false;

    if (lockedTransaction.type === "deposit") {
      if (walletId) {
        const updatedWallets = await tx
          .update(wallets)
          .set({
            balance: sql`${wallets.balance} + ${creditedAmount}`,
            updatedAt: now,
          })
          .where(
            and(
              eq(wallets.id, walletId),
              eq(wallets.userId, lockedTransaction.userId),
            ),
          )
          .returning({ id: wallets.id });

        if (updatedWallets.length === 0) {
          throw new Error(
            `Wallet ${walletId} was not found for pending deposit`,
          );
        }
        credited = true;
      } else {
        const existingWallet = await tx.query.wallets.findFirst({
          where: (table, { and, eq }) =>
            and(
              eq(table.userId, lockedTransaction.userId),
              eq(table.currency, lockedTransaction.currency),
            ),
        });

        if (existingWallet) {
          walletId = existingWallet.id;
          await tx
            .update(wallets)
            .set({
              balance: sql`${wallets.balance} + ${creditedAmount}`,
              updatedAt: now,
            })
            .where(eq(wallets.id, existingWallet.id));
          credited = true;
        } else {
          const [createdWallet] = await tx
            .insert(wallets)
            .values({
              userId: lockedTransaction.userId,
              currency: lockedTransaction.currency,
              balance: creditedAmount,
            })
            .returning({ id: wallets.id });
          walletId = createdWallet.id;
          credited = true;
        }
      }
    }

    await tx
      .update(transactions)
      .set({
        status: "completed",
        walletId,
        blockchainTxHash,
        updatedAt: now,
      })
      .where(eq(transactions.id, lockedTransaction.id));

    return {
      status: "processed" as const,
      transactionId: lockedTransaction.id,
      walletId,
      credited,
      transactionStatus: "completed" as const,
    };
  });
}

/** Exponential backoff for failed deliveries: 1m, 2m, 4m ... capped at 1h. */
export function computeWebhookRetryDelayMs(
  retryCount: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
): number {
  const exponent = Math.max(0, retryCount - 1);
  return Math.min(baseDelayMs * 2 ** exponent, maxDelayMs);
}

export interface WebhookRetryQueueRow {
  id: string;
  eventType: string;
  payload: unknown;
  retryCount: number;
  maxRetries: number;
  nextAttemptAt: Date;
  lastError: string | null;
  claimedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnqueueWebhookOptions {
  maxRetries?: number;
  nextAttemptAt?: Date;
}

export interface RecordFailureResult {
  retried: boolean;
  exhausted: boolean;
  nextAttemptAt?: Date;
  retryCount?: number;
  missing?: boolean;
}

export interface ClaimDueOptions {
  now?: Date;
  claimTtlMs?: number;
}

/**
 * Durable queue backed by the existing `WebhookRetryQueue` table. Rows are
 * claimed with a lease (`claimed_at`) inside a `FOR UPDATE SKIP LOCKED`
 * transaction so multiple backend processes cannot double-process an event.
 */
export class WebhookRetryQueue {
  constructor(private readonly database: typeof db = db) {}

  async enqueue(
    eventType: string,
    payload: unknown,
    options: EnqueueWebhookOptions = {},
  ): Promise<WebhookRetryQueueRow> {
    const now = new Date();
    const [created] = await this.database
      .insert(webhookRetryQueueTable)
      .values({
        eventType,
        payload,
        retryCount: 0,
        maxRetries: options.maxRetries ?? DEFAULT_WEBHOOK_MAX_RETRIES,
        nextAttemptAt: options.nextAttemptAt ?? now,
      })
      .returning();

    return created as unknown as WebhookRetryQueueRow;
  }

  async claimDue(
    limit = 20,
    options: ClaimDueOptions = {},
  ): Promise<WebhookRetryQueueRow[]> {
    const now = options.now ?? new Date();
    const claimTtlMs =
      options.claimTtlMs ??
      (Number(process.env.WEBHOOK_RETRY_CLAIM_TTL_MS) ||
        DEFAULT_RETRY_CLAIM_TTL_MS);
    const staleBefore = new Date(now.getTime() - claimTtlMs);

    return await this.database.transaction(async (tx) => {
      const due = await tx
        .select()
        .from(webhookRetryQueueTable)
        .where(
          and(
            lte(webhookRetryQueueTable.nextAttemptAt, now),
            or(
              isNull(webhookRetryQueueTable.claimedAt),
              lt(webhookRetryQueueTable.claimedAt, staleBefore),
            ),
          ),
        )
        .orderBy(asc(webhookRetryQueueTable.nextAttemptAt))
        .limit(limit)
        .for("update", { skipLocked: true });

      if (due.length === 0) return [];

      const claimed = await tx
        .update(webhookRetryQueueTable)
        .set({ claimedAt: now, updatedAt: now })
        .where(
          and(
            inArray(
              webhookRetryQueueTable.id,
              due.map((row) => row.id),
            ),
            or(
              isNull(webhookRetryQueueTable.claimedAt),
              lt(webhookRetryQueueTable.claimedAt, staleBefore),
            ),
          ),
        )
        .returning();

      return claimed as unknown as WebhookRetryQueueRow[];
    });
  }

  async recordSuccess(id: string): Promise<void> {
    await this.database
      .delete(webhookRetryQueueTable)
      .where(eq(webhookRetryQueueTable.id, id));
  }

  async recordFailure(
    id: string,
    error: unknown,
    now: Date = new Date(),
  ): Promise<RecordFailureResult> {
    const message =
      error instanceof Error ? error.message : String(error ?? "Unknown error");
    const truncated = message.slice(0, 2000);

    return await this.database.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(webhookRetryQueueTable)
        .where(eq(webhookRetryQueueTable.id, id))
        .limit(1)
        .for("update");

      if (!row) {
        return { retried: false, exhausted: false, missing: true };
      }

      const nextRetryCount = row.retryCount + 1;
      if (nextRetryCount > row.maxRetries) {
        await tx
          .delete(webhookRetryQueueTable)
          .where(eq(webhookRetryQueueTable.id, id));
        return {
          retried: false,
          exhausted: true,
          retryCount: nextRetryCount,
        };
      }

      const nextAttemptAt = new Date(
        now.getTime() + computeWebhookRetryDelayMs(nextRetryCount),
      );

      await tx
        .update(webhookRetryQueueTable)
        .set({
          retryCount: nextRetryCount,
          nextAttemptAt,
          lastError: truncated,
          claimedAt: null,
          updatedAt: now,
        })
        .where(eq(webhookRetryQueueTable.id, id));

      return {
        retried: true,
        exhausted: false,
        nextAttemptAt,
        retryCount: nextRetryCount,
      };
    });
  }
}

export const webhookRetryQueue = new WebhookRetryQueue();

/** Queues a verified but unprocessable SEP-24 event for background retry. */
export async function enqueueSep24WebhookRetry(
  payload: unknown,
  options: EnqueueWebhookOptions = {},
): Promise<WebhookRetryQueueRow> {
  return await webhookRetryQueue.enqueue(
    SEP24_WEBHOOK_EVENT_TYPE,
    payload,
    options,
  );
}
