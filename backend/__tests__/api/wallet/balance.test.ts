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

const makeRequest = () =>
  new NextRequest("http://localhost/api/wallet/balance", { method: "GET" });

describe("GET /api/wallet/balance", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns unauthorized when no auth payload is present", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue(null);
    const { GET } = await import("@/app/api/wallet/balance/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(401);
    expect(json.detail).toBeDefined();
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("returns balances keyed by currency and the wallet rows", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const updatedAt = new Date("2026-01-02T00:00:00.000Z");
    const walletRows = [
      {
        id: "wallet-1",
        currency: "USD",
        balance: 125.5,
        createdAt,
        updatedAt,
      },
      {
        id: "wallet-2",
        currency: "NGN",
        balance: 5000,
        createdAt,
        updatedAt,
      },
    ];
    const whereMock = jest.fn().mockResolvedValue(walletRows);
    selectMock.mockReturnValue({
      from: jest.fn().mockReturnValue({ where: whereMock }),
    });
    const { GET } = await import("@/app/api/wallet/balance/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({
      balances: { USD: 125.5, NGN: 5000 },
      wallets: walletRows.map((wallet) => ({
        ...wallet,
        createdAt: wallet.createdAt.toISOString(),
        updatedAt: wallet.updatedAt.toISOString(),
      })),
    });
    expect(whereMock).toHaveBeenCalledTimes(1);
  });

  it("returns empty balances when the user has no wallets", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-2" });
    selectMock.mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockResolvedValue([]),
      }),
    });
    const { GET } = await import("@/app/api/wallet/balance/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({ balances: {}, wallets: [] });
  });

  it("returns 500 when the balance query fails", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue({ userId: "user-1" });
    selectMock.mockImplementation(() => {
      throw new Error("db down");
    });
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { GET } = await import("@/app/api/wallet/balance/route");

    const response = await GET(makeRequest());
    const json = await response.json();

    expect(response.status).toBe(500);
    expect(json.title).toBe("Internal Server Error");
    consoleSpy.mockRestore();
  });
});
