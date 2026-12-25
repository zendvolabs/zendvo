import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { transactions } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";
import {
  SubmissionError,
  SubmissionService,
  getSubmissionService,
} from "@/lib/stellar/submission_service";
import { TelemetryService } from "@/lib/services/telemetry_service";

const submitSchema = z.object({
  signedXdr: z.string().trim().min(1, "signedXdr is required"),
  amount: z.number().finite().nonnegative().optional(),
  currency: z.string().trim().min(1).max(12).optional(),
  reference: z.string().trim().max(255).optional(),
});

type LoggedStatus = "completed" | "pending" | "failed";

export interface SubmitRouteDependencies {
  service: () => SubmissionService;
  logSubmission: (row: {
    userId: string;
    status: LoggedStatus;
    amount: number;
    currency: string;
    reference?: string;
    provider: string;
    blockchainTxHash: string;
  }) => Promise<void>;
}

/**
 * Records a submission in `transactions`. If a pending prepared transaction
 * with the same hash already belongs to the user, its status is updated in
 * place so its original type, amount, currency, and reference are preserved.
 * Resubmits of an already-recorded hash from another path are ignored.
 */
async function logSubmission(
  row: Parameters<SubmitRouteDependencies["logSubmission"]>[0],
): Promise<void> {
  const updated = await db
    .update(transactions)
    .set({
      status: row.status,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(transactions.blockchainTxHash, row.blockchainTxHash),
        eq(transactions.userId, row.userId),
        eq(transactions.status, "pending"),
      ),
    )
    .returning({ id: transactions.id });

  if (updated.length > 0) {
    return;
  }

  await db
    .insert(transactions)
    .values({
      userId: row.userId,
      type: "blockchain_submission",
      status: row.status,
      amount: row.amount,
      currency: row.currency,
      reference: row.reference ?? null,
      provider: row.provider,
      blockchainTxHash: row.blockchainTxHash,
    })
    .onConflictDoNothing({ target: transactions.blockchainTxHash });
}

/** Logging must never turn a network-accepted submission into an error. */
async function safeLog(
  deps: SubmitRouteDependencies,
  row: Parameters<SubmitRouteDependencies["logSubmission"]>[0],
): Promise<boolean> {
  try {
    await deps.logSubmission(row);
    return true;
  } catch (error) {
    console.error("[TX_SUBMIT_LOG_ERROR]", row.blockchainTxHash, error);
    return false;
  }
}

const defaultDependencies: SubmitRouteDependencies = {
  service: getSubmissionService,
  logSubmission,
};

/** Builds the POST handler; dependencies are injectable for tests. */
export function createSubmitHandler(
  deps: SubmitRouteDependencies = defaultDependencies,
) {
  return async function POST(request: NextRequest) {
    const authPayload = await getAuthPayload(request);
    if (!authPayload) {
      return createProblemDetails(
        "about:blank",
        "Unauthorized",
        401,
        "Authentication is required to access this resource.",
      );
    }
    const { userId } = authPayload;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "Request body must be valid JSON.",
      );
    }

    const parsedBody = submitSchema.safeParse(body);
    if (!parsedBody.success) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        parsedBody.error.issues[0]?.message ?? "Invalid request body.",
      );
    }
    const { signedXdr, amount = 0, currency = "XLM", reference } = parsedBody.data;

    const service = deps.service();
    let parsedTx;
    try {
      parsedTx = service.parse(signedXdr);
    } catch (error) {
      const detail =
        error instanceof SubmissionError ? error.message : "Invalid signedXdr.";
      return createProblemDetails("about:blank", "Bad Request", 400, detail);
    }

    const baseRow = {
      userId,
      amount,
      currency,
      reference,
      provider: parsedTx.network,
      blockchainTxHash: parsedTx.hash,
    };
    const startedAt = Date.now();
    TelemetryService.logSubmissionStart({
      userId,
      metadata: { hash: parsedTx.hash, network: parsedTx.network },
    });

    try {
      const result = await service.submit(signedXdr);
      const logged = await safeLog(deps, { ...baseRow, status: result.status });
      TelemetryService.logSubmissionSuccess({
        userId,
        txHash: result.hash,
        attempts: result.attempts,
        durationMs: Date.now() - startedAt,
        metadata: { network: result.network },
      });

      return NextResponse.json(
        {
          hash: result.hash,
          status: result.status,
          network: result.network,
          attempts: result.attempts,
          logged,
          ...(result.ledger !== undefined ? { ledger: result.ledger } : {}),
        },
        { status: result.status === "completed" ? 200 : 202 },
      );
    } catch (error) {
      if (!(error instanceof SubmissionError)) {
        TelemetryService.logSubmissionFailure({
          userId,
          txHash: parsedTx.hash,
          durationMs: Date.now() - startedAt,
          error,
        });
        return createProblemDetails(
          "about:blank",
          "Internal Server Error",
          500,
          "Failed to submit transaction.",
        );
      }

      TelemetryService.logSubmissionFailure({
        userId,
        txHash: parsedTx.hash,
        attempts: error.details.attempts,
        durationMs: Date.now() - startedAt,
        errorCode: error.code,
        errorMessage: error.message,
      });

      if (error.code === "TRANSACTION_REJECTED") {
        await safeLog(deps, { ...baseRow, status: "failed" });
        return createProblemDetails(
          "about:blank",
          "Transaction Rejected",
          422,
          error.message,
          undefined,
          {
            hash: parsedTx.hash,
            ...(error.details.resultCodes !== undefined
              ? { resultCodes: error.details.resultCodes }
              : {}),
            ...(error.details.errorResultXdr
              ? { errorResultXdr: error.details.errorResultXdr }
              : {}),
          },
        );
      }

      // NETWORK_UNAVAILABLE: the transaction may still land, so record it as
      // pending and let the transaction verifier job reconcile it by hash.
      if (error.details.hash) {
        await safeLog(deps, { ...baseRow, status: "pending" });
      }
      return createProblemDetails(
        "about:blank",
        "Service Unavailable",
        503,
        error.message,
        undefined,
        { hash: parsedTx.hash, retryable: true },
      );
    }
  };
}

export const POST = createSubmitHandler();
