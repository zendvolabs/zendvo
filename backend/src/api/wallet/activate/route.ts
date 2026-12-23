import { NextRequest, NextResponse } from "next/server";
import { Keypair, Networks, TransactionBuilder, Operation, Horizon } from "@stellar/stellar-sdk";
import { and, eq, lte } from "drizzle-orm";
import { db } from "@/lib/db";
import { users, walletActivations } from "@/lib/db/schema";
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
    const leaseExpiresAt = new Date(Date.now() + 120_000);
    let [activation] = await db.insert(walletActivations).values({
      userId: auth.userId,
      stellarAddress: user.stellarAddress,
      status: "pending",
      leaseExpiresAt,
    }).onConflictDoNothing().returning();
    if (!activation) {
      [activation] = await db.select().from(walletActivations).where(eq(walletActivations.userId, auth.userId));
      if (activation?.status === "activated") {
        return NextResponse.json({ success: true, stellarAddress: activation.stellarAddress, activated: true });
      }
      if (activation?.stellarAddress !== user.stellarAddress) {
        return createProblemDetails("about:blank", "Conflict", 409, "This user has already claimed wallet activation for another Stellar address");
      }
      const [reclaimed] = await db.update(walletActivations).set({ leaseExpiresAt })
        .where(and(
          eq(walletActivations.userId, auth.userId),
          eq(walletActivations.status, "pending"),
          lte(walletActivations.leaseExpiresAt, new Date()),
        )).returning();
      if (!reclaimed) return createProblemDetails("about:blank", "Conflict", 409, "Wallet activation is already in progress");
      activation = reclaimed;
    }
    const stellarAddress = activation.stellarAddress;
    const source = Keypair.fromSecret(secret);
    const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.PUBLIC;
    const server = new Horizon.Server(horizonUrl);
    try {
      await server.loadAccount(stellarAddress);
      await db.update(walletActivations).set({ status: "activated", activatedAt: new Date() }).where(eq(walletActivations.userId, auth.userId));
      return NextResponse.json({ success: true, stellarAddress, activated: true });
    } catch (error) {
      if ((error as { response?: { status?: number } })?.response?.status !== 404) throw error;
    }
    const sourceAccount = await server.loadAccount(source.publicKey());
    const transaction = new TransactionBuilder(sourceAccount, { fee: String(await server.fetchBaseFee()), networkPassphrase })
      .addOperation(Operation.createAccount({ destination: stellarAddress, startingBalance: "1" }))
      .setTimeout(30).build();
    transaction.sign(source);
    const submitted = await server.submitTransaction(transaction);
    await db.update(walletActivations).set({ status: "activated", activatedAt: new Date(), transactionHash: submitted.hash })
      .where(eq(walletActivations.userId, auth.userId));
    return NextResponse.json({ success: true, stellarAddress, activated: true });
  } catch (error) {
    console.error("Error activating Stellar wallet:", error);
    return createProblemDetails("about:blank", "Bad Gateway", 502, "Unable to activate the Stellar wallet");
  }
}
