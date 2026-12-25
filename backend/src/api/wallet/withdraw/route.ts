import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { transactions, users } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";
import {
  SorobanError,
  prepareSavingsWithdrawalTransaction,
} from "@/lib/soroban";
import {
  getStellarConfig,
  normalizeStellarAmount,
  toStroops,
} from "@/lib/stellar/transaction_builder";

const amountSchema = z
  .union([
    z.string().trim().min(1, "amount is required"),
    z.number().finite().positive("amount must be positive"),
  ])
  .transform((val, ctx) => {
    let canonical: string;
    try {
      canonical = normalizeStellarAmount(val);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          err instanceof Error
            ? err.message
            : "amount must be a positive decimal with at most 7 decimal places",
      });
      return z.NEVER;
    }

    const numeric = Number(canonical);
    if (
      !Number.isFinite(numeric) ||
      toStroops(numeric) !== toStroops(canonical)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "amount cannot be represented with exact 7-decimal precision",
      });
      return z.NEVER;
    }

    return { canonical, numeric };
  });

const withdrawSchema = z.object({
  /**
   * Amount to withdraw, e.g. "5" or 5.5.
   * Must be a positive number with at most 7 decimal places.
   */
  amount: amountSchema,
  /**
   * Asset code being withdrawn. Defaults to the configured USDC asset code.
   * Must be 1–12 characters.
   */
  asset: z.string().trim().min(1).max(12).optional(),
  /**
   * Destination Stellar public key to receive the withdrawal.
   * The savings contract only withdraws back to the caller's registered
   * stellar_address; supplying a different destination is rejected.
   */
  destination: z.string().trim().min(1).optional(),
  /**
   * Optional vault / savings contract override. Must match the user's bound
   * vault contract or the env-configured STELLAR_SAVINGS_CONTRACT_ID.
   */
  vaultContractId: z.string().trim().min(1).optional(),
  /** Optional free-text memo / reference stored with the pending transaction. */
  reference: z.string().trim().max(255).optional(),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const auth = await getAuthPayload(request);
  if (!auth) {
    return createProblemDetails(
      "about:blank",
      "Unauthorized",
      401,
      "Authentication is required to initiate a withdrawal.",
    );
  }
  const { userId } = auth;

  // ── 2. Parse body ──────────────────────────────────────────────────────────
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return createProblemDetails(
      "about:blank",
      "Bad Request",
      400,
      "Request body must be valid JSON.",
    );
  }

  const parsed = withdrawSchema.safeParse(rawBody);
  if (!parsed.success) {
    return createProblemDetails(
      "about:blank",
      "Bad Request",
      400,
      parsed.error.issues[0]?.message ?? "Invalid request body.",
    );
  }

  const { amount, asset, destination, vaultContractId, reference } =
    parsed.data;
  const stellarConfig = getStellarConfig();
  const configuredAsset = stellarConfig.usdcAssetCode;
  if (asset !== undefined && asset.toUpperCase() !== configuredAsset.toUpperCase()) {
    return createProblemDetails(
      "about:blank",
      "Bad Request",
      400,
      `Unsupported asset "${asset}". This savings vault only supports ${configuredAsset}.`,
    );
  }
  const currency = configuredAsset;

  // ── 3. Resolve user's Stellar address & authorized vault ──────────────────
  const [userRow] = await db
    .select({
      stellarAddress: users.stellarAddress,
      vaultContractId: users.vaultContractId,
    })
    .from(users)
    .where(eq(users.id, userId));

  if (!userRow?.stellarAddress) {
    return createProblemDetails(
      "about:blank",
      "Bad Request",
      400,
      "No Stellar address is registered for this account. Register one first.",
    );
  }

  // Validate destination if provided — the savings contract only transfers
  // withdrawn funds back to the caller's registered stellar_address.
  if (destination !== undefined) {
    const { StrKey } = await import("@stellar/stellar-sdk");
    if (!StrKey.isValidEd25519PublicKey(destination)) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "destination must be a valid Stellar public key.",
      );
    }
    if (destination !== userRow.stellarAddress) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "Withdrawals can only be sent to your registered Stellar address.",
      );
    }
  }

  const authorizedContractId =
    userRow.vaultContractId ?? stellarConfig.savingsContractId;
  if (
    vaultContractId !== undefined &&
    authorizedContractId !== null &&
    vaultContractId !== authorizedContractId
  ) {
    return createProblemDetails(
      "about:blank",
      "Bad Request",
      400,
      "vaultContractId does not match the authorized savings vault.",
    );
  }

  // ── 4. Build unsigned Soroban transaction ─────────────────────────────────
  let xdr: string;
  let txHash: string;
  let networkPassphrase: string;
  try {
    const tx = await prepareSavingsWithdrawalTransaction({
      userPublicKey: userRow.stellarAddress,
      amount: amount.canonical,
      contractId: authorizedContractId ?? undefined,
    });
    xdr = tx.toXDR();
    txHash = tx.hash().toString("hex");
    networkPassphrase = stellarConfig.networkPassphrase;
  } catch (error) {
    if (error instanceof SorobanError) {
      return createProblemDetails(
        "about:blank",
        error.status >= 500 ? "Service Unavailable" : "Bad Request",
        error.status,
        error.message,
        undefined,
        { code: error.code },
      );
    }
    console.error("[WALLET_WITHDRAW_BUILD_ERROR]", error);
    return createProblemDetails(
      "about:blank",
      "Bad Gateway",
      502,
      "Failed to build the withdrawal transaction. Please try again.",
    );
  }

  // ── 5. Record pending transaction ─────────────────────────────────────────
  const [pending] = await db
    .insert(transactions)
    .values({
      userId,
      type: "withdrawal",
      status: "pending",
      amount: amount.numeric,
      currency,
      reference: reference ?? null,
      provider: "soroban",
      blockchainTxHash: txHash,
    })
    .returning({ id: transactions.id });

  // ── 6. Return unsigned XDR for client-side signing ─────────────────────────
  return NextResponse.json(
    {
      success: true,
      xdr,
      networkPassphrase,
      currency,
      amount: amount.numeric,
      destination: userRow.stellarAddress,
      pendingTransactionId: pending?.id ?? null,
    },
    { status: 200 },
  );
}
