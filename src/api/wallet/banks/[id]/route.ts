import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { bankAccounts } from "@/lib/db/schema";
import { authenticate } from "@/lib/middleware/auth";
import { z } from "zod";

const updateSchema = z
  .object({
    accountName: z.string().trim().min(1).max(100).optional(),
    bankName: z.string().trim().min(1).max(100).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "No fields to update");

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticate(req);
  if (!auth?.userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const [existing] = await db
    .select()
    .from(bankAccounts)
    .where(and(eq(bankAccounts.id, id), eq(bankAccounts.userId, auth.userId)));

  if (!existing) {
    return NextResponse.json({ error: "Bank account not found" }, { status: 404 });
  }

  const updated = await db.transaction(async (tx) => {
    if (parsed.data.isDefault === true) {
      await tx
        .update(bankAccounts)
        .set({ isDefault: false })
        .where(and(eq(bankAccounts.userId, auth.userId), ne(bankAccounts.id, id)));
    }
    const [row] = await tx
      .update(bankAccounts)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(and(eq(bankAccounts.id, id), eq(bankAccounts.userId, auth.userId)))
      .returning();
    return row;
  });

  return NextResponse.json({ success: true, data: updated });
}