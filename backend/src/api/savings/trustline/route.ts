import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";
import {
  TrustlineServiceError,
  buildUsdcTrustlineXdr,
  submitUsdcTrustlineTransaction,
} from "@/lib/stellar/trustline_service";

type TrustlineRequestBody = {
  signedXdr?: unknown;
};

export async function POST(request: NextRequest) {
  try {
    const authPayload = await getAuthPayload(request);
    if (!authPayload) {
      return createProblemDetails(
        "about:blank",
        "Unauthorized",
        401,
        "Authentication is required to manage a savings trustline.",
      );
    }

    let body: TrustlineRequestBody = {};
    try {
      const parsed: unknown = await request.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as TrustlineRequestBody;
      }
    } catch {
      body = {};
    }

    const [user] = await db
      .select({
        stellarAddress: users.stellarAddress,
        savingsStatus: users.savingsStatus,
      })
      .from(users)
      .where(eq(users.id, authPayload.userId));

    if (!user?.stellarAddress) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "No Stellar address is registered for this account.",
      );
    }

    if (body.signedXdr !== undefined) {
      if (typeof body.signedXdr !== "string" || !body.signedXdr.trim()) {
        return createProblemDetails(
          "about:blank",
          "Bad Request",
          400,
          "signedXdr must be a non-empty base64 transaction envelope.",
        );
      }

      const submission = await submitUsdcTrustlineTransaction(
        body.signedXdr.trim(),
        user.stellarAddress,
      );

      if (user.savingsStatus !== "active") {
        await db
          .update(users)
          .set({ savingsStatus: "active", updatedAt: new Date() })
          .where(eq(users.id, authPayload.userId));
      }

      return NextResponse.json(
        {
          success: true,
          status: submission.status,
          hash: submission.hash,
          ...(submission.ledger !== undefined ? { ledger: submission.ledger } : {}),
          asset: submission.asset,
          savingsStatus: "active",
        },
        { status: 200 },
      );
    }

    const result = await buildUsdcTrustlineXdr(user.stellarAddress);

    if (result.alreadyHasTrustline) {
      if (user.savingsStatus !== "active") {
        await db
          .update(users)
          .set({ savingsStatus: "active", updatedAt: new Date() })
          .where(eq(users.id, authPayload.userId));
      }
      return NextResponse.json(
        {
          success: true,
          alreadyHasTrustline: true,
          xdr: null,
          asset: result.asset,
          networkPassphrase: result.networkPassphrase,
          savingsStatus: "active",
          message: "Account already has a USDC trustline.",
        },
        { status: 200 },
      );
    }

    return NextResponse.json(
      {
        success: true,
        alreadyHasTrustline: false,
        xdr: result.xdr,
        asset: result.asset,
        networkPassphrase: result.networkPassphrase,
        savingsStatus: user.savingsStatus,
      },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof TrustlineServiceError) {
      return createProblemDetails(
        "about:blank",
        error.status === 400
          ? "Bad Request"
          : error.status === 401
            ? "Unauthorized"
            : error.status === 403
              ? "Forbidden"
              : error.status === 404
                ? "Not Found"
                : error.status === 409
                  ? "Conflict"
                  : "Bad Gateway",
        error.status,
        error.message,
        undefined,
        { code: error.code },
      );
    }

    console.error("[SAVINGS_TRUSTLINE_ERROR]", error);
    return createProblemDetails(
      "about:blank",
      "Internal Server Error",
      500,
      "Failed to prepare or submit the savings trustline transaction.",
    );
  }
}
