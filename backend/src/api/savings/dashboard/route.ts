import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { savingsHistory, users } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";
import {
  DefindexServiceError,
  getDefindexVaultMetrics,
} from "@/lib/services/defindex_service";

export async function GET(request: NextRequest) {
  try {
    const authPayload = await getAuthPayload(request);
    if (!authPayload) {
      return createProblemDetails(
        "about:blank",
        "Unauthorized",
        401,
        "Authentication is required to access this resource.",
      );
    }

    const [user] = await db
      .select({
        id: users.id,
        stellarAddress: users.stellarAddress,
        savingsStatus: users.savingsStatus,
        savingsBalance: users.savingsBalance,
        vaultContractId: users.vaultContractId,
      })
      .from(users)
      .where(eq(users.id, authPayload.userId));

    if (!user) {
      return createProblemDetails(
        "about:blank",
        "Not Found",
        404,
        "User not found.",
      );
    }

    const history = await db
      .select({
        id: savingsHistory.id,
        vaultContractId: savingsHistory.vaultContractId,
        type: savingsHistory.type,
        status: savingsHistory.status,
        amount: savingsHistory.amount,
        currency: savingsHistory.currency,
        transactionHash: savingsHistory.transactionHash,
        sharesToBurn: savingsHistory.sharesToBurn,
        sharePrice: savingsHistory.sharePrice,
        sharesBalance: savingsHistory.sharesBalance,
        errorMessage: savingsHistory.errorMessage,
        createdAt: savingsHistory.createdAt,
        updatedAt: savingsHistory.updatedAt,
      })
      .from(savingsHistory)
      .where(eq(savingsHistory.userId, authPayload.userId))
      .orderBy(desc(savingsHistory.createdAt))
      .limit(50);

    let vault: Awaited<ReturnType<typeof getDefindexVaultMetrics>> | null = null;
    let vaultError: { code: string; message: string } | null = null;
    try {
      vault = await getDefindexVaultMetrics({
        vaultContractId: user.vaultContractId,
        userAddress: user.stellarAddress,
      });
    } catch (error) {
      if (error instanceof DefindexServiceError) {
        vaultError = { code: error.code, message: error.message };
      } else {
        console.error("[SAVINGS_DASHBOARD_VAULT_ERROR]", error);
        vaultError = {
          code: "VAULT_METRICS_UNAVAILABLE",
          message: "Unable to fetch DeFindex vault metrics right now.",
        };
      }
    }

    return NextResponse.json(
      {
        savings: {
          status: user.savingsStatus,
          balance: user.savingsBalance ?? 0,
          currency: "USDC",
          vaultContractId: vault?.vaultContractId ?? user.vaultContractId ?? null,
          stellarAddress: user.stellarAddress,
        },
        vault,
        vaultError,
        history,
      },
      { status: 200 },
    );
  } catch (error) {
    console.error("[SAVINGS_DASHBOARD_ERROR]", error);
    return createProblemDetails(
      "about:blank",
      "Internal Server Error",
      500,
      "Failed to retrieve savings dashboard.",
    );
  }
}
