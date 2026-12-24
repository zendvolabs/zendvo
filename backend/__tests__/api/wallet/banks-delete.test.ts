import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { DELETE } from "../../../src/api/wallet/banks/route";
import { getAuthPayload } from "../../../src/lib/auth-session";

jest.mock("../../../src/lib/auth-session", () => ({ getAuthPayload: jest.fn() }));
jest.mock("../../../src/lib/db", () => {
  const returning = jest.fn();
  const where = jest.fn().mockReturnValue({ returning });
  const del = jest.fn().mockReturnValue({ where });
  return { db: { delete: del }, __mock: { del, where, returning } };
});
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { __mock } = require("../../../src/lib/db");

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const request = () => new NextRequest(`http://localhost:3000/api/wallet/banks/${ACCOUNT_ID}`, { method: "DELETE" });
const context = (id = ACCOUNT_ID) => ({ params: Promise.resolve({ id }) });

describe("DELETE /api/wallet/banks/:id", () => {
  const auth = getAuthPayload as jest.Mock;
  const originalJwtSecret = process.env.JWT_SECRET;
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = "test-only-jwt-secret";
    __mock.where.mockReturnValue({ returning: __mock.returning });
    __mock.returning.mockResolvedValue([{ id: ACCOUNT_ID }]);
    auth.mockResolvedValue({ userId: "user-1" });
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
  });

  it("fails closed when the JWT signing secret is not configured", async () => {
    delete process.env.JWT_SECRET;
    const res = await DELETE(request(), context());
    expect(res.status).toBe(500);
    expect(auth).not.toHaveBeenCalled();
    expect(__mock.del).not.toHaveBeenCalled();
  });

  it("requires authentication", async () => {
    auth.mockResolvedValue(null);
    expect((await DELETE(request(), context())).status).toBe(401);
    expect(__mock.del).not.toHaveBeenCalled();
  });

  it("rejects malformed ids", async () => {
    expect((await DELETE(request(), context("not-a-uuid"))).status).toBe(400);
    expect(__mock.del).not.toHaveBeenCalled();
  });

  it("deletes only a row owned by the authenticated user", async () => {
    expect((await DELETE(request(), context())).status).toBe(200);
    const { sql, params } = new PgDialect().sqlToQuery(__mock.where.mock.calls[0][0]);
    expect(sql).toContain('"bank_accounts"."id" = $1');
    expect(sql).toContain('"bank_accounts"."user_id" = $2');
    expect(sql).toMatch(/\\sAND\\s/);
    expect(params).toEqual([ACCOUNT_ID, "user-1"]);
  });

  it("returns 404 for another user's or missing account", async () => {
    __mock.returning.mockResolvedValue([]);
    expect((await DELETE(request(), context())).status).toBe(404);
  });

  it("does not leak database errors", async () => {
    __mock.returning.mockRejectedValue(new Error("database password secret"));
    const res = await DELETE(request(), context());
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
  });
});
