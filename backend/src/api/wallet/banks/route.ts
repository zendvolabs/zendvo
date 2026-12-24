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

const MAX_BANK_REQUEST_BYTES = 16 * 1024;
const ISO_3166_ALPHA2 = new Set(
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(" "),
);

async function readBoundedJson(request: NextRequest): Promise<
  { ok: true; body: unknown } | { ok: false; tooLarge: boolean }
> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BANK_REQUEST_BYTES) {
    return { ok: false, tooLarge: true };
  }
  if (!request.body) return { ok: false, tooLarge: false };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BANK_REQUEST_BYTES) {
        await reader.cancel();
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

function isAssignedCurrencyCode(value: string): boolean {
  const intl = Intl as unknown as { supportedValuesOf?: (key: "currency") => string[] };
  return Boolean(intl.supportedValuesOf?.("currency").includes(value));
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
  country: z.string().trim().transform((v) => v.toUpperCase()).refine((v) => ISO_3166_ALPHA2.has(v), "Country must be an assigned ISO 3166-1 alpha-2 code"),
  currency: z.string().trim().transform((v) => v.toUpperCase()).refine(isAssignedCurrencyCode, "Currency must be an assigned ISO 4217 code"),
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

    const boundedBody = await readBoundedJson(request);
    if (!boundedBody.ok) {
      return boundedBody.tooLarge
        ? createProblemDetails("about:blank", "Payload Too Large", 413, "Request body exceeds the 16KB limit")
        : createProblemDetails("about:blank", "Bad Request", 400, "Invalid JSON body");
    }

    const parsed = linkBankAccountSchema.safeParse(boundedBody.body);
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
