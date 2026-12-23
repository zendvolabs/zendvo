"use server";

import { revalidatePath } from "next/cache";
import { and, eq, sql } from "drizzle-orm";
import { validateGiftPricing } from "@/lib/pricing";
import { db } from "@/lib/db";
import {
  savingsHistory,
  transactions,
  users,
  wallets,
} from "@/lib/db/schema";

/** Validates gift pricing and refreshes the dashboard after creation. */
export async function createGift(formData: FormData) {
  console.log("Creating gift...");

  const amount = Number(formData.get("amount") || 0);
  const processingFee = Number(formData.get("processingFee") || 0);
  const totalAmount = Number(formData.get("totalAmount") || 0);

  const validation = validateGiftPricing(amount, processingFee, totalAmount);
  if (!validation.isValid) {
    console.error("Gift creation failed validation:", validation.error);
    return { success: false, error: validation.error };
  }

  // TODO: write gift records to the database here

  revalidatePath("/dashboard");
  return { success: true };
}

/** Refreshes the dashboard after a gift claim request. */
export async function claimGift(giftId: string) {
  console.log(`Claiming gift: ${giftId}`);

  revalidatePath("/dashboard");
  return { success: true };
}

export type SavingsTransactionType = "deposit" | "withdrawal";

export interface RecordPendingSavingsTransactionInput {
  userId: string;
  type: SavingsTransactionType;
  amount: number;
  transactionHash: string;
  currency?: string;
  vaultContractId?: string;
  walletId?: string;
  reference?: string;
  provider?: string;
}

export interface RecordSuccessfulSavingsTransactionInput
  extends RecordPendingSavingsTransactionInput {
  sharesToBurn?: number | null;
  sharePrice?: number | null;
  sharesBalance?: number | null;
}

export interface RecordFailedSavingsTransactionInput
  extends RecordPendingSavingsTransactionInput {
  errorMessage: string;
}

interface ValidatedSavingsInput {
  userId: string;
  type: SavingsTransactionType;
  amount: number;
  currency: string;
  transactionHash: string;
}

const BLOCKCHAIN_TX_HASH_PATTERN = /^[a-fA-F0-9]{64}$/;

/** Normalizes and validates the fields shared by all savings actions. */
function validateSavingsInput(
  input: RecordPendingSavingsTransactionInput,
): ValidatedSavingsInput | { error: string } {
  const amount = Number(input.amount);
  const currency = input.currency?.trim().toUpperCase() || "USDC";
  const transactionHash = input.transactionHash?.trim().toLowerCase();

  if (!input.userId?.trim()) {
    return { error: "userId is required" };
  }
  if (input.type !== "deposit" && input.type !== "withdrawal") {
    return { error: "Invalid transaction type" };
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: "Amount must be greater than zero" };
  }
  if (currency !== "USDC") {
    return { error: "Savings transactions must be denominated in USDC" };
  }
  if (
    !transactionHash ||
    !BLOCKCHAIN_TX_HASH_PATTERN.test(transactionHash)
  ) {
    return {
      error: "Valid 64-character blockchain transaction hash is required",
    };
  }

  return {
    userId: input.userId.trim(),
    type: input.type,
    amount,
    currency,
    transactionHash,
  };
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Takes a transaction-scoped PostgreSQL advisory lock keyed on the on-chain
 * transaction hash so concurrent claims for the same hash serialize before
 * any row is read or written.
 */
async function lockSavingsTransactionHash(
  tx: DbTransaction,
  transactionHash: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('savings_tx'), hashtext(${transactionHash}))`,
  );
}

/** Finds the wallet ledger row for a user, optionally narrowed by id. */
async function findSavingsWallet(
  tx: DbTransaction,
  userId: string,
  currency: string,
  walletId?: string,
) {
  const conditions = [eq(wallets.userId, userId), eq(wallets.currency, currency)];
  if (walletId) {
    conditions.push(eq(wallets.id, walletId));
  }
  const [wallet] = await tx
    .select()
    .from(wallets)
    .where(and(...conditions))
    .for("update");
  return wallet ?? null;
}

/** Finds the wallet ledger row or creates it inside the transaction. */
async function ensureSavingsWallet(
  tx: DbTransaction,
  userId: string,
  currency: string,
) {
  const existing = await findSavingsWallet(tx, userId, currency);
  if (existing) return existing;

  const [created] = await tx
    .insert(wallets)
    .values({ userId, currency, balance: 0 })
    .returning();
  return created;
}

type SavingsHistoryRecord = typeof savingsHistory.$inferSelect;

/**
 * Verifies that an existing `savings_history` row describes the same
 * immutable transaction details before it is replayed or transitioned, so a
 * hash cannot be reused for a different deposit or withdrawal.
 */
function assertMatchingSavingsRecord(
  existing: SavingsHistoryRecord,
  expected: {
    userId: string;
    type: SavingsTransactionType;
    amount: number;
    currency: string;
    vaultContractId?: string;
  },
): void {
  if (existing.userId !== expected.userId) {
    throw new Error("Transaction hash already claimed by another user");
  }
  if (
    existing.type !== expected.type ||
    Number(existing.amount) !== expected.amount ||
    existing.currency !== expected.currency
  ) {
    throw new Error("Transaction hash already recorded with different details");
  }
  if (
    expected.vaultContractId &&
    existing.vaultContractId !== expected.vaultContractId
  ) {
    throw new Error("Transaction hash already recorded for another vault");
  }
}

/**
 * Upserts the wallet ledger (`transactions`) row for a savings hash. Savings
 * entries use the `blockchain_submission` type so the generic transaction
 * verifier never treats them as incoming wallet deposits; terminal outcomes
 * recorded without a prior pending call still get a ledger row.
 */
async function upsertSavingsLedgerEntry(
  tx: DbTransaction,
  entry: {
    userId: string;
    amount: number;
    currency: string;
    transactionHash: string;
    walletId?: string | null;
    reference?: string | null;
    provider?: string | null;
    status: "pending" | "completed" | "failed";
  },
): Promise<void> {
  const [existingLedger] = await tx
    .select()
    .from(transactions)
    .where(eq(transactions.blockchainTxHash, entry.transactionHash))
    .for("update");

  if (existingLedger) {
    if (existingLedger.userId !== entry.userId) {
      throw new Error("Transaction hash already claimed by another user");
    }
    await tx
      .update(transactions)
      .set({
        status:
          entry.status === "pending" && existingLedger.status !== "pending"
            ? existingLedger.status
            : entry.status,
        walletId: existingLedger.walletId ?? entry.walletId ?? null,
        updatedAt: new Date(),
      })
      .where(eq(transactions.id, existingLedger.id));
    return;
  }

  await tx.insert(transactions).values({
    userId: entry.userId,
    walletId: entry.walletId ?? null,
    type: "blockchain_submission",
    status: entry.status,
    amount: entry.amount,
    currency: entry.currency,
    reference: entry.reference ?? null,
    provider: entry.provider ?? "soroban",
    blockchainTxHash: entry.transactionHash,
  });
}

/**
 * Records a pending on-chain savings deposit or withdrawal.
 *
 * Runs inside a single database transaction: an advisory lock on the
 * transaction hash prevents duplicate claims, an existing `savings_history`
 * row for the same hash is returned idempotently, and the `savings_history`
 * entry plus the wallet ledger (`transactions`) row are inserted atomically.
 */
export async function recordPendingSavingsTransaction(
  input: RecordPendingSavingsTransactionInput,
) {
  const validated = validateSavingsInput(input);
  if ("error" in validated) {
    return { success: false as const, error: validated.error };
  }
  const { userId, type, amount, currency, transactionHash } = validated;

  try {
    const result = await db.transaction(async (tx) => {
      await lockSavingsTransactionHash(tx, transactionHash);

      const existing = await tx.query.savingsHistory.findFirst({
        where: eq(savingsHistory.transactionHash, transactionHash),
      });
      if (existing) {
        assertMatchingSavingsRecord(existing, {
          userId,
          type,
          amount,
          currency,
          vaultContractId: input.vaultContractId?.trim() || undefined,
        });
        return { transaction: existing, duplicate: true };
      }

      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!user) {
        throw new Error("User not found");
      }

      const vaultContractId =
        input.vaultContractId?.trim() || user.vaultContractId;
      if (!vaultContractId) {
        throw new Error("Vault contract id is required");
      }

      let walletId = input.walletId ?? null;
      if (walletId) {
        const wallet = await findSavingsWallet(tx, userId, currency, walletId);
        if (!wallet) {
          throw new Error("Wallet not found for savings transaction");
        }
        walletId = wallet.id;
      }

      await upsertSavingsLedgerEntry(tx, {
        userId,
        amount,
        currency,
        transactionHash,
        walletId,
        reference: input.reference?.trim() || null,
        provider: input.provider?.trim() || null,
        status: "pending",
      });

      const [inserted] = await tx
        .insert(savingsHistory)
        .values({
          userId,
          vaultContractId,
          type,
          status: "pending",
          amount,
          currency,
          transactionHash,
        })
        .returning();
      if (!inserted) {
        throw new Error("Failed to insert savings history entry");
      }

      return { transaction: inserted, duplicate: false };
    });

    revalidatePath("/dashboard");
    return { success: true as const, ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return { success: false as const, error: message };
  }
}

/**
 * Records a confirmed (completed) on-chain savings deposit or withdrawal.
 *
 * Inside one database transaction the function takes an advisory lock on the
 * transaction hash, row-locks the `savings_history` and `users` records, then
 * updates `savings_history`, the cached `users.savings_balance`, and the
 * wallet ledger balance atomically. Replays of the same hash return the
 * existing record without double-applying the balance.
 */
export async function recordSuccessfulSavingsTransaction(
  input: RecordSuccessfulSavingsTransactionInput,
) {
  const validated = validateSavingsInput(input);
  if ("error" in validated) {
    return { success: false as const, error: validated.error };
  }
  const { userId, type, amount, currency, transactionHash } = validated;

  try {
    const result = await db.transaction(async (tx) => {
      await lockSavingsTransactionHash(tx, transactionHash);

      const [existing] = await tx
        .select()
        .from(savingsHistory)
        .where(eq(savingsHistory.transactionHash, transactionHash))
        .for("update");

      if (existing) {
        assertMatchingSavingsRecord(existing, {
          userId,
          type,
          amount,
          currency,
          vaultContractId: input.vaultContractId?.trim() || undefined,
        });
        if (existing.status === "completed") {
          return { transaction: existing, balance: null, duplicate: true };
        }
        if (existing.status === "failed") {
          throw new Error("Cannot complete a failed savings transaction");
        }
      }

      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!user) {
        throw new Error("User not found");
      }

      const vaultContractId =
        input.vaultContractId?.trim() ||
        existing?.vaultContractId ||
        user.vaultContractId;
      if (!vaultContractId) {
        throw new Error("Vault contract id is required");
      }

      // Move value between the wallet ledger and the savings balance.
      let ledgerWalletId: string | null = input.walletId ?? null;
      if (type === "deposit") {
        const wallet = await findSavingsWallet(
          tx,
          userId,
          currency,
          input.walletId,
        );
        if (!wallet) {
          throw new Error("Wallet not found for savings deposit");
        }
        if (Number(wallet.balance) < amount) {
          throw new Error("Insufficient wallet balance for savings deposit");
        }
        ledgerWalletId = wallet.id;
        await tx
          .update(wallets)
          .set({
            balance: sql`${wallets.balance} - ${amount}`,
            updatedAt: new Date(),
          })
          .where(eq(wallets.id, wallet.id));
      } else {
        if (Number(user.savingsBalance || 0) < amount) {
          throw new Error("Insufficient savings balance for withdrawal");
        }
        const wallet = await ensureSavingsWallet(tx, userId, currency);
        ledgerWalletId = wallet.id;
        await tx
          .update(wallets)
          .set({
            balance: sql`${wallets.balance} + ${amount}`,
            updatedAt: new Date(),
          })
          .where(eq(wallets.id, wallet.id));
      }

      const [updatedUser] = await tx
        .update(users)
        .set({
          savingsBalance:
            type === "deposit"
              ? sql`${users.savingsBalance} + ${amount}`
              : sql`${users.savingsBalance} - ${amount}`,
          savingsStatus: "active",
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning({ savingsBalance: users.savingsBalance });
      if (!updatedUser) {
        throw new Error("Failed to update savings balance");
      }

      const historyValues = {
        vaultContractId,
        type,
        status: "completed" as const,
        amount,
        currency,
        transactionHash,
        sharesToBurn: input.sharesToBurn ?? null,
        sharePrice: input.sharePrice ?? null,
        sharesBalance: input.sharesBalance ?? null,
        errorMessage: null,
        updatedAt: new Date(),
      };

      const transaction = existing
        ? (
            await tx
              .update(savingsHistory)
              .set(historyValues)
              .where(eq(savingsHistory.id, existing.id))
              .returning()
          )[0]
        : (
            await tx
              .insert(savingsHistory)
              .values({ userId, ...historyValues })
              .returning()
          )[0];
      if (!transaction) {
        throw new Error("Failed to record savings history entry");
      }

      await upsertSavingsLedgerEntry(tx, {
        userId,
        amount,
        currency,
        transactionHash,
        walletId: ledgerWalletId,
        reference: input.reference?.trim() || null,
        provider: input.provider?.trim() || null,
        status: "completed",
      });

      return {
        transaction,
        balance: updatedUser.savingsBalance,
        duplicate: false,
      };
    });

    revalidatePath("/dashboard");
    return { success: true as const, ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return { success: false as const, error: message };
  }
}

/**
 * Records a failed on-chain savings deposit or withdrawal.
 *
 * Runs inside a database transaction with an advisory lock on the
 * transaction hash and a row lock on any existing `savings_history` entry.
 * Balances are left untouched; an already-completed hash cannot be marked
 * failed, and replaying a failed hash is idempotent.
 */
export async function recordFailedSavingsTransaction(
  input: RecordFailedSavingsTransactionInput,
) {
  const validated = validateSavingsInput(input);
  if ("error" in validated) {
    return { success: false as const, error: validated.error };
  }
  if (!input.errorMessage?.trim()) {
    return { success: false as const, error: "Error message is required" };
  }
  const { userId, type, amount, currency, transactionHash } = validated;
  const errorMessage = input.errorMessage.trim();

  try {
    const result = await db.transaction(async (tx) => {
      await lockSavingsTransactionHash(tx, transactionHash);

      const [existing] = await tx
        .select()
        .from(savingsHistory)
        .where(eq(savingsHistory.transactionHash, transactionHash))
        .for("update");

      if (existing) {
        assertMatchingSavingsRecord(existing, {
          userId,
          type,
          amount,
          currency,
          vaultContractId: input.vaultContractId?.trim() || undefined,
        });
        if (existing.status === "completed") {
          throw new Error("Cannot mark a completed savings transaction as failed");
        }
        if (existing.status === "failed") {
          return { transaction: existing, duplicate: true };
        }
      }

      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!user) {
        throw new Error("User not found");
      }

      const vaultContractId =
        input.vaultContractId?.trim() ||
        existing?.vaultContractId ||
        user.vaultContractId;
      if (!vaultContractId) {
        throw new Error("Vault contract id is required");
      }

      let walletId = input.walletId ?? null;
      if (walletId) {
        const wallet = await findSavingsWallet(tx, userId, currency, walletId);
        if (!wallet) {
          throw new Error("Wallet not found for savings transaction");
        }
        walletId = wallet.id;
      }

      const transaction = existing
        ? (
            await tx
              .update(savingsHistory)
              .set({
                status: "failed",
                errorMessage,
                updatedAt: new Date(),
              })
              .where(eq(savingsHistory.id, existing.id))
              .returning()
          )[0]
        : (
            await tx
              .insert(savingsHistory)
              .values({
                userId,
                vaultContractId,
                type,
                status: "failed",
                amount,
                currency,
                transactionHash,
                errorMessage,
              })
              .returning()
          )[0];
      if (!transaction) {
        throw new Error("Failed to record savings history entry");
      }

      await upsertSavingsLedgerEntry(tx, {
        userId,
        amount,
        currency,
        transactionHash,
        walletId,
        reference: input.reference?.trim() || null,
        provider: input.provider?.trim() || null,
        status: "failed",
      });

      return { transaction, duplicate: false };
    });

    revalidatePath("/dashboard");
    return { success: true as const, ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return { success: false as const, error: message };
  }
}
