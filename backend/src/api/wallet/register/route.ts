import { NextRequest, NextResponse } from "next/server";
import { StrKey } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";

export async function POST(request: NextRequest) {
  try {
    const auth = await getAuthPayload(request);
    if (!auth) return createProblemDetails("about:blank", "Unauthorized", 401, "Authentication required");
    let body: unknown;
    try { body = await request.json(); } catch {
      return createProblemDetails("about:blank", "Bad Request", 400, "Request body must be valid JSON");
    }
    const stellarAddress = body && typeof body === "object" ? (body as { stellarAddress?: unknown }).stellarAddress : undefined;
    if (typeof stellarAddress !== "string" || !StrKey.isValidEd25519PublicKey(stellarAddress.trim())) {
      return createProblemDetails("about:blank", "Bad Request", 400, "A valid Stellar public address is required");
    }
    const address = stellarAddress.trim();
    await db.update(users).set({ stellarAddress: address, updatedAt: new Date() }).where(eq(users.id, auth.userId));
    return NextResponse.json({ success: true, stellarAddress: address });
  } catch (error) {
    console.error("Error registering Stellar wallet:", error);
    return createProblemDetails("about:blank", "Conflict", 409, "Unable to register this Stellar address");
  }
}
