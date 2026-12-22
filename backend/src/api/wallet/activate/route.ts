import { NextRequest, NextResponse } from "next/server";
import { Keypair, Networks, TransactionBuilder, Operation, Horizon } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";

export async function POST(request: NextRequest) {
  try {
    const auth = await getAuthPayload(request);
    if (!auth) return createProblemDetails("about:blank", "Unauthorized", 401, "Authentication required");
    const [user] = await db.select({ stellarAddress: users.stellarAddress }).from(users).where(eq(users.id, auth.userId));
    if (!user?.stellarAddress) return createProblemDetails("about:blank", "Conflict", 409, "Register a Stellar address before activating the wallet");
    const secret = process.env.STELLAR_FUNDING_SECRET;
    const horizonUrl = process.env.STELLAR_HORIZON_URL;
    if (!secret || !horizonUrl) return createProblemDetails("about:blank", "Service Unavailable", 503, "Stellar wallet activation is not configured");
    const source = Keypair.fromSecret(secret);
    const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.PUBLIC;
    const server = new Horizon.Server(horizonUrl);
    try {
      await server.loadAccount(user.stellarAddress);
      return NextResponse.json({ success: true, stellarAddress: user.stellarAddress, activated: true });
    } catch (error) {
      if ((error as { response?: { status?: number } })?.response?.status !== 404) throw error;
    }
    const sourceAccount = await server.loadAccount(source.publicKey());
    const transaction = new TransactionBuilder(sourceAccount, { fee: await server.fetchBaseFee(), networkPassphrase })
      .addOperation(Operation.createAccount({ destination: user.stellarAddress, startingBalance: "1" }))
      .setTimeout(30).build();
    transaction.sign(source);
    await server.submitTransaction(transaction);
    return NextResponse.json({ success: true, stellarAddress: user.stellarAddress, activated: true });
  } catch (error) {
    console.error("Error activating Stellar wallet:", error);
    return createProblemDetails("about:blank", "Bad Gateway", 502, "Unable to activate the Stellar wallet");
  }
}
