import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  transactions,
  transactionStatusEnum,
  transactionTypeEnum,
} from "@/lib/db/schema";
import { getAuthPayload } from "@/lib/auth-session";
import { createProblemDetails } from "@/lib/api-utils";

const VALID_TYPES = new Set<string>(transactionTypeEnum.enumValues);
const VALID_STATUSES = new Set<string>(transactionStatusEnum.enumValues);

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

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

    const { searchParams } = new URL(request.url);

    const typeParam = searchParams.get("type");
    const statusParam = searchParams.get("status");
    const currencyParam = searchParams.get("currency");
    const fromParam = searchParams.get("from") ?? searchParams.get("startDate");
    const toParam = searchParams.get("to") ?? searchParams.get("endDate");
    const rawPage = parseInt(searchParams.get("page") ?? String(DEFAULT_PAGE), 10);
    const rawLimit = parseInt(searchParams.get("limit") ?? String(DEFAULT_LIMIT), 10);

    if (typeParam !== null && !VALID_TYPES.has(typeParam)) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        `Invalid type. Must be one of: ${transactionTypeEnum.enumValues.join(", ")}.`,
      );
    }

    if (statusParam !== null && !VALID_STATUSES.has(statusParam)) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        `Invalid status. Must be one of: ${transactionStatusEnum.enumValues.join(", ")}.`,
      );
    }

    let fromDate: Date | undefined;
    if (fromParam !== null) {
      fromDate = new Date(fromParam);
      if (Number.isNaN(fromDate.getTime())) {
        return createProblemDetails(
          "about:blank",
          "Bad Request",
          400,
          "Invalid from date. Must be a valid ISO date.",
        );
      }
    }

    let toDate: Date | undefined;
    if (toParam !== null) {
      toDate = new Date(toParam);
      if (Number.isNaN(toDate.getTime())) {
        return createProblemDetails(
          "about:blank",
          "Bad Request",
          400,
          "Invalid to date. Must be a valid ISO date.",
        );
      }
    }

    if (fromDate && toDate && fromDate > toDate) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "The from date must be before or equal to the to date.",
      );
    }

    const pageParam = searchParams.get("page");
    if (
      pageParam !== null &&
      (!/^\d+$/.test(pageParam) || Number(pageParam) > Number.MAX_SAFE_INTEGER)
    ) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "Invalid page. Must be a safe positive integer.",
      );
    }

    const page = isNaN(rawPage) || rawPage < 1 ? DEFAULT_PAGE : rawPage;
    const limit =
      isNaN(rawLimit) || rawLimit < 1
        ? DEFAULT_LIMIT
        : Math.min(rawLimit, MAX_LIMIT);
    const offset = (page - 1) * limit;

    if (!Number.isSafeInteger(offset)) {
      return createProblemDetails(
        "about:blank",
        "Bad Request",
        400,
        "Invalid page. The requested offset is too large.",
      );
    }

    const conditions = [eq(transactions.userId, authPayload.userId)];

    if (typeParam !== null) {
      conditions.push(
        eq(transactions.type, typeParam as (typeof transactionTypeEnum.enumValues)[number]),
      );
    }
    if (statusParam !== null) {
      conditions.push(
        eq(
          transactions.status,
          statusParam as (typeof transactionStatusEnum.enumValues)[number],
        ),
      );
    }
    if (currencyParam !== null && currencyParam.trim() !== "") {
      conditions.push(eq(transactions.currency, currencyParam.trim()));
    }
    if (fromDate) {
      conditions.push(gte(transactions.createdAt, fromDate));
    }
    if (toDate) {
      conditions.push(lte(transactions.createdAt, toDate));
    }

    const whereClause = and(...conditions);

    const [countResult, rows] = await Promise.all([
      db
        .select({ count: sql<number>`cast(count(*) as integer)` })
        .from(transactions)
        .where(whereClause),

      db
        .select({
          id: transactions.id,
          walletId: transactions.walletId,
          type: transactions.type,
          status: transactions.status,
          amount: transactions.amount,
          currency: transactions.currency,
          reference: transactions.reference,
          provider: transactions.provider,
          blockchainTxHash: transactions.blockchainTxHash,
          createdAt: transactions.createdAt,
          updatedAt: transactions.updatedAt,
        })
        .from(transactions)
        .where(whereClause)
        .orderBy(desc(transactions.createdAt), desc(transactions.id))
        .limit(limit)
        .offset(offset),
    ]);

    const total = countResult[0]?.count ?? 0;
    const totalPages = Math.ceil(total / limit);

    return NextResponse.json({
      items: rows,
      total,
      page,
      limit,
      totalPages,
    });
  } catch (error) {
    console.error("[WALLET_TRANSACTIONS_ERROR]", error);
    return createProblemDetails(
      "about:blank",
      "Internal Server Error",
      500,
      "Failed to retrieve wallet transactions.",
    );
  }
}
