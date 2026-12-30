import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { wallets } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";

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

    const walletRows = await db
      .select({
        id: wallets.id,
        currency: wallets.currency,
        balance: wallets.balance,
        createdAt: wallets.createdAt,
        updatedAt: wallets.updatedAt,
      })
      .from(wallets)
      .where(eq(wallets.userId, authPayload.userId));

    const balances = walletRows.reduce<Record<string, number>>(
      (acc, wallet) => {
        acc[wallet.currency] = wallet.balance;
        return acc;
      },
      {},
    );

    return NextResponse.json(
      {
        balances,
        wallets: walletRows,
      },
      { status: 200 },
    );
  } catch (error) {
    console.error("[WALLET_BALANCE_ERROR]", error);
    return createProblemDetails(
      "about:blank",
      "Internal Server Error",
      500,
      "Failed to retrieve wallet balance.",
    );
  }
}
