import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getAuthPayload } from "@/lib/auth-session";

jest.mock("@/lib/db", () => ({
  db: {
    select: jest.fn(),
  },
}));

jest.mock("@/lib/auth-session", () => ({
  getAuthPayload: jest.fn(),
}));

const selectMock = db.select as unknown as jest.Mock;

const makeRequest = (query = "") =>
  new NextRequest(`http://localhost/api/wallet/transactions${query}`, {
    method: "GET",
  });

function mockQueries(total: number, rows: unknown[]) {
  const offsetMock = jest.fn().mockResolvedValue(rows);
  const limitMock = jest.fn().mockReturnValue({ offset: offsetMock });
  const orderByMock = jest.fn().mockReturnValue({ limit: limitMock });
  const whereMock = jest.fn().mockReturnValue({ orderBy: orderByMock });
  const countWhereMock = jest.fn().mockResolvedValue([{ count: total }]);

  selectMock
    .mockReturnValueOnce({
      from: jest.fn().mockReturnValue({ where: countWhereMock }),
    })
    .mockReturnValueOnce({
      from: jest.fn().mockReturnValue({ where: whereMock }),
    });

  return { whereMock, countWhereMock, orderByMock, limitMock, offsetMock };
}

describe("GET /api/wallet/transactions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns unauthorized when no auth payload is present", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue(null);
    const { GET } = await import("@/app/api/wallet/transactions/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(401);
    expect(json.detail).toBeDefined();
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("returns paginated transactions with defaults", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    const rows = [
      {
        id: "tx-1",
        walletId: "wallet-1",
        type: "deposit",
        status: "completed",
        amount: 50,
        currency: "USD",
        reference: "ref-1",
        provider: "stripe",
        blockchainTxHash: null,
        createdAt: new Date("2026-01-03T00:00:00.000Z"),
        updatedAt: new Date("2026-01-03T00:00:00.000Z"),
      },
    ];
    const { offsetMock, limitMock } = mockQueries(1, rows);
    const { GET } = await import("@/app/api/wallet/transactions/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({
      items: rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    });
    expect(limitMock).toHaveBeenCalledWith(20);
    expect(offsetMock).toHaveBeenCalledWith(0);
  });

  it("applies page, limit and filters and computes totalPages", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    const { offsetMock, limitMock, whereMock, countWhereMock } = mockQueries(25, []);
    const { GET } = await import("@/app/api/wallet/transactions/route");

    const response = await GET(
      makeRequest(
        "?type=withdrawal&status=pending&currency=USD&from=2026-01-01T00:00:00.000Z&to=2026-01-31T23:59:59.000Z&page=2&limit=10",
      ),
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.items).toEqual([]);
    expect(json.total).toBe(25);
    expect(json.page).toBe(2);
    expect(json.limit).toBe(10);
    expect(json.totalPages).toBe(3);
    expect(limitMock).toHaveBeenCalledWith(10);
    expect(offsetMock).toHaveBeenCalledWith(10);
    expect(whereMock).toHaveBeenCalledTimes(1);
    expect(countWhereMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaults for invalid page and limit and caps limit at 100", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });

    let mocks = mockQueries(0, []);
    const { GET } = await import("@/app/api/wallet/transactions/route");

    let response = await GET(makeRequest("?page=abc&limit=0"));
    let json = await response.json();
    expect(response.status).toBe(200);
    expect(json.page).toBe(1);
    expect(json.limit).toBe(20);
    expect(mocks.offsetMock).toHaveBeenCalledWith(0);

    jest.clearAllMocks();
    mocks = mockQueries(0, []);
    response = await GET(makeRequest("?limit=500"));
    json = await response.json();
    expect(json.limit).toBe(100);
    expect(mocks.limitMock).toHaveBeenCalledWith(100);
  });

  it("returns 400 for an invalid type", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    const { GET } = await import("@/app/api/wallet/transactions/route");

    const response = await GET(makeRequest("?type=bogus"));
    const json = await response.json();

    expect(response.status).toBe(400);
    expect(json.detail).toContain("Invalid type");
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid status", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    const { GET } = await import("@/app/api/wallet/transactions/route");

    const response = await GET(makeRequest("?status=bogus"));
    const json = await response.json();

    expect(response.status).toBe(400);
    expect(json.detail).toContain("Invalid status");
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid or reversed dates", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    const { GET } = await import("@/app/api/wallet/transactions/route");

    let response = await GET(makeRequest("?from=not-a-date"));
    expect(response.status).toBe(400);

    response = await GET(makeRequest("?to=not-a-date"));
    expect(response.status).toBe(400);

    response = await GET(
      makeRequest("?from=2026-02-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z"),
    );
    expect(response.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("returns 500 when the transactions query fails", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    selectMock.mockImplementation(() => {
      throw new Error("db down");
    });
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { GET } = await import("@/app/api/wallet/transactions/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(500);
    expect(json.title).toBe("Internal Server Error");
    consoleSpy.mockRestore();
  });
});
