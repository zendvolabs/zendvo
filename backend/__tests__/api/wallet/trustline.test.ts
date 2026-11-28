import { NextRequest } from "next/server";
import { POST } from "@/api/wallet/trustline";
import { db } from "@/lib/db";
import { getAuthPayload } from "@/lib/auth-session";
import { consumeRateLimit } from "@/lib/rate-limiter";
import {
  TrustlineError,
  TrustlineService,
} from "@/lib/stellar/trustline_service";

const mockBuildSponsoredUsdcTrustline = jest.fn();

jest.mock("@/lib/db", () => ({
  db: {
    query: {
      users: {
        findFirst: jest.fn(),
      },
    },
  },
}));

jest.mock("@/lib/auth-session", () => ({
  getAuthPayload: jest.fn(),
}));

jest.mock("@/lib/rate-limiter", () => ({
  consumeRateLimit: jest.fn(),
}));

jest.mock("@/lib/stellar/trustline_service", () => {
  const actual = jest.requireActual("@/lib/stellar/trustline_service");
  return {
    ...actual,
    TrustlineService: jest.fn().mockImplementation(() => ({
      buildSponsoredUsdcTrustline: mockBuildSponsoredUsdcTrustline,
    })),
  };
});

jest.mock("@/lib/services/telemetry_service", () => ({
  __esModule: true,
  default: {
    logXdrGenerationStart: jest.fn(),
    logXdrGenerationSuccess: jest.fn(),
    logXdrGenerationFailure: jest.fn(),
  },
  extractTraceId: jest.fn().mockReturnValue("trace-test-id"),
}));

const STELLAR_ADDRESS =
  "GDWF77422SKLZTBQT77BQEQLCIQY6PFTFZX5OFJTLAFFWJ2PK5WBOZAN";

const makeRequest = () =>
  new NextRequest("http://localhost/api/wallet/trustline/usdc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });

describe("POST /api/wallet/trustline/usdc", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (consumeRateLimit as jest.Mock).mockReturnValue({
      key: "wallet-usdc-trustline:user-1",
      count: 1,
      limit: 10,
      windowMs: 60_000,
      remaining: 9,
      resetMs: 60_000,
      limited: false,
    });
    (getAuthPayload as jest.Mock).mockResolvedValue({
      userId: "user-1",
      email: "user@example.com",
      role: "user",
    });
    (db.query.users.findFirst as jest.Mock).mockResolvedValue({
      id: "user-1",
      stellarAddress: STELLAR_ADDRESS,
    });
    mockBuildSponsoredUsdcTrustline.mockResolvedValue({
      envelopeXdr: "AAAA-usdc-envelope",
      networkPassphrase: "Test SDF Network ; September 2015",
      asset: { code: "USDC", issuer: STELLAR_ADDRESS },
      sponsor: STELLAR_ADDRESS,
      account: STELLAR_ADDRESS,
    });
  });

  it("returns 401 when the request is unauthenticated", async () => {
    (getAuthPayload as jest.Mock).mockResolvedValue(null);

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(401);
    expect(json.title).toBe("Unauthorized");
    expect(mockBuildSponsoredUsdcTrustline).not.toHaveBeenCalled();
  });

  it("returns 429 when the per-user rate limit is exceeded", async () => {
    (consumeRateLimit as jest.Mock).mockReturnValue({
      key: "wallet-usdc-trustline:user-1",
      count: 11,
      limit: 10,
      windowMs: 60_000,
      remaining: 0,
      resetMs: 30_000,
      limited: true,
    });

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(429);
    expect(json.title).toBe("Too Many Requests");
    expect(mockBuildSponsoredUsdcTrustline).not.toHaveBeenCalled();
  });

  it("returns 404 when the authenticated user no longer exists", async () => {
    (db.query.users.findFirst as jest.Mock).mockResolvedValue(undefined);

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.title).toBe("Not Found");
  });

  it("returns 400 when the user has no registered Stellar address", async () => {
    (db.query.users.findFirst as jest.Mock).mockResolvedValue({
      id: "user-1",
      stellarAddress: null,
    });

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.detail).toContain("registered Stellar address");
    expect(mockBuildSponsoredUsdcTrustline).not.toHaveBeenCalled();
  });

  it("builds a sponsored USDC trustline for the user's registered address", async () => {
    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.envelopeXdr).toBe("AAAA-usdc-envelope");
    expect(json.data.asset).toEqual({ code: "USDC", issuer: STELLAR_ADDRESS });
    expect(json.data.account).toBe(STELLAR_ADDRESS);
    expect(TrustlineService).toHaveBeenCalledTimes(1);
    expect(mockBuildSponsoredUsdcTrustline).toHaveBeenCalledWith({
      stellarAddress: STELLAR_ADDRESS,
    });
  });

  it("maps a configuration error to a 500 problem response", async () => {
    mockBuildSponsoredUsdcTrustline.mockRejectedValue(
      new TrustlineError(
        "STELLAR_SPONSOR_SECRET is not configured.",
        "CONFIGURATION_ERROR",
        500,
      ),
    );

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.detail).toContain("STELLAR_SPONSOR_SECRET");
  });

  it("maps an unreachable sponsor account to 502", async () => {
    mockBuildSponsoredUsdcTrustline.mockRejectedValue(
      new TrustlineError(
        "Unable to load the platform sponsor account from Horizon.",
        "SPONSOR_ACCOUNT_UNAVAILABLE",
        502,
      ),
    );

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(502);
    expect(json.title).toBe("Bad Gateway");
  });

  it("returns 500 for unexpected failures without leaking details", async () => {
    mockBuildSponsoredUsdcTrustline.mockRejectedValue(new Error("boom"));

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.detail).toBe("Failed to create the USDC trustline.");
  });
});
