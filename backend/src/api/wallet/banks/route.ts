import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { bankAccounts } from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";
import {
  BankEncryptionConfigError,
  encryptAccountNumber,
  fingerprintAccountNumber,
  normalizeAccountNumber,
  validateEncryptionConfig,
} from "@/lib/bank-encryption";

function hasSecureJwtSecret(): boolean {
  return Boolean(process.env.JWT_SECRET?.trim());
}

const optionalCode = (schema: z.ZodString) =>
  z.union([schema, z.literal("")]).optional().transform((value) => value || undefined);

const linkBankAccountSchema = z.object({
  bankName: z.string().trim().min(1).max(100),
  accountName: z.string().trim().min(1).max(100),
  accountNumber: z.string().trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 -]*$/, "Invalid account number")
    .refine((value) => {
      const length = normalizeAccountNumber(value).length;
      return length >= 4 && length <= 34;
    }, { message: "Account number must be between 4 and 34 characters" }),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/, "Country must be an ISO 3166-1 alpha-2 code").transform((v) => v.toUpperCase()),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, "Currency must be an ISO 4217 code").transform((v) => v.toUpperCase()),
  swiftBic: optionalCode(z.string().trim().regex(/^[A-Za-z]{4}[A-Za-z]{2}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$/, "Invalid SWIFT/BIC code")).transform((v) => v?.toUpperCase()),
  sortCode: optionalCode(z.string().trim().regex(/^\d{2}-?\d{2}-?\d{2}$/, "Sort code must be 6 digits")).transform((v) => v?.replace(/-/g, "")),
  bankCode: optionalCode(z.string().trim().regex(/^[A-Za-z0-9]{2,20}$/, "Invalid bank code")),
});

function isUniqueViolation(error: unknown): boolean {
  const value = error as { code?: string; cause?: { code?: string } } | null;
  return value?.code === "23505" || value?.cause?.code === "23505";
}

export async function POST(request: NextRequest) {
  try {
    if (!hasSecureJwtSecret()) {
      return createProblemDetails("about:blank", "Internal Server Error", 500, "Authentication is not configured");
    }
    const payload = await getAuthPayload(request);
    if (!payload?.userId) {
      return createProblemDetails("about:blank", "Unauthorized", 401, "Unauthorized");
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return createProblemDetails("about:blank", "Bad Request", 400, "Invalid JSON body");
    }

    const parsed = linkBankAccountSchema.safeParse(body);
    if (!parsed.success) {
      return createProblemDetails(
        "about:blank", "Bad Request", 400, "Invalid input data", undefined,
        { errors: parsed.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message })) },
      );
    }

    // Validate both keys before any lookup so every request fails closed consistently.
    validateEncryptionConfig();

    const { bankName, accountName, accountNumber, country, currency, swiftBic, sortCode, bankCode } = parsed.data;
    const normalized = normalizeAccountNumber(accountNumber);
    const fingerprint = fingerprintAccountNumber(normalized, { swiftBic, sortCode, bankCode });

    const duplicateResponse = (id?: string) => createProblemDetails(
      "about:blank",
      "Conflict",
      409,
      "This bank account is already linked to your account",
      undefined,
      id ? { bankAccountId: id } : undefined,
    );

    const existing = await db.query.bankAccounts.findFirst({
      where: and(
        eq(bankAccounts.userId, payload.userId),
        eq(bankAccounts.accountNumberFingerprint, fingerprint),
      ),
      columns: { id: true },
    });
    if (existing) return duplicateResponse(existing.id);

    const encrypted = encryptAccountNumber(normalized);
    let created;
    try {
      [created] = await db.insert(bankAccounts).values({
        userId: payload.userId,
        bankName,
        accountName,
        accountNumberCiphertext: encrypted.ciphertext,
        accountNumberIv: encrypted.iv,
        accountNumberAuthTag: encrypted.authTag,
        accountNumberKeyVersion: encrypted.keyVersion,
        accountNumberLast4: normalized.slice(-4),
        accountNumberFingerprint: fingerprint,
        country,
        currency,
        swiftBic: swiftBic ?? null,
        sortCode: sortCode ?? null,
        bankCode: bankCode ?? null,
      }).returning();
    } catch (error) {
      if (isUniqueViolation(error)) {
        const concurrent = await db.query.bankAccounts.findFirst({
          where: and(
            eq(bankAccounts.userId, payload.userId),
            eq(bankAccounts.accountNumberFingerprint, fingerprint),
          ),
          columns: { id: true },
        });
        return duplicateResponse(concurrent?.id);
      }
      throw error;
    }

    if (!created) throw new Error("Bank account insert returned no row");
    return NextResponse.json({
      success: true,
      message: "Bank account linked successfully",
      data: {
        id: created.id,
        bankName: created.bankName,
        accountName: created.accountName,
        accountNumberLast4: created.accountNumberLast4,
        country: created.country,
        currency: created.currency,
        swiftBic: created.swiftBic,
        sortCode: created.sortCode,
        bankCode: created.bankCode,
        isDefault: created.isDefault,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      },
    }, { status: 201 });
  } catch (error) {
    if (error instanceof BankEncryptionConfigError) {
      console.error("[LINK_BANK_ACCOUNT_CONFIG_ERROR]", error.message);
    } else {
      console.error("[LINK_BANK_ACCOUNT_ERROR]", (error as Error)?.name);
    }
    return createProblemDetails("about:blank", "Internal Server Error", 500, "Failed to link bank account");
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(
  request: NextRequest,
  context?: { params?: Promise<{ id?: string }> },
) {
  try {
    if (!hasSecureJwtSecret()) {
      return createProblemDetails("about:blank", "Internal Server Error", 500, "Authentication is not configured");
    }
    const payload = await getAuthPayload(request);
    if (!payload?.userId) {
      return createProblemDetails("about:blank", "Unauthorized", 401, "Unauthorized");
    }
    const params = context?.params ? await context.params : undefined;
    const id = params?.id;
    if (!id || !UUID_REGEX.test(id)) {
      return createProblemDetails("about:blank", "Bad Request", 400, "Invalid bank account id");
    }

    const deleted = await db.delete(bankAccounts)
      .where(and(eq(bankAccounts.id, id), eq(bankAccounts.userId, payload.userId)))
      .returning({ id: bankAccounts.id });
    if (deleted.length === 0) {
      return createProblemDetails("about:blank", "Not Found", 404, "Bank account not found");
    }
    return NextResponse.json({ success: true, message: "Bank account unlinked successfully" });
  } catch (error) {
    console.error("[UNLINK_BANK_ACCOUNT_ERROR]", (error as Error)?.name);
    return createProblemDetails("about:blank", "Internal Server Error", 500, "Failed to unlink bank account");
  }
}
