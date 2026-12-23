import {
  Account,
  Address,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  assertValidContractId,
  assertValidPublicKey,
  getSorobanServer,
  getStellarConfig,
} from "@/lib/stellar/transaction_builder";

export class DefindexServiceError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 500) {
    super(message);
    this.name = "DefindexServiceError";
    this.code = code;
    this.status = status;
  }
}

export interface DefindexVaultMetrics {
  vaultContractId: string;
  userAddress: string | null;
  vaultBalance: string | null;
  shareBalance: string | null;
  sharePrice: string | null;
  totalShares: string | null;
  totalAssets: string | null;
  apy: number | null;
  source: "soroban";
  updatedAt: string;
}

type RpcServer = Pick<rpc.Server, "simulateTransaction">;

const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function toReadAccount(): Account {
  return new Account(READ_SOURCE, "0");
}

function parseNumberish(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "object") {
    // Some contract responses wrap numbers in nested structures.
    for (const key of ["amount", "balance", "shares", "price", "value", "apy"]) {
      const v = (value as Record<string, unknown>)[key];
      const parsed = parseNumberish(v);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function parseApy(value: unknown): number | null {
  const raw = parseNumberish(value);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  // Heuristic: values > 1 are likely basis points or percent*100; keep as percent.
  if (n > 10000) return n / 10000;
  if (n > 100) return n / 100;
  return n;
}

async function simulateRead(
  server: RpcServer,
  vaultContractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<unknown | null> {
  try {
    const contract = new Contract(vaultContractId);
    const tx = new TransactionBuilder(toReadAccount(), {
      fee: "100",
      networkPassphrase: getStellarConfig().networkPassphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim)) return null;
    const retval = sim.result?.retval;
    if (!retval) return null;
    return scValToNative(retval);
  } catch {
    return null;
  }
}

async function firstRead(
  server: RpcServer,
  vaultContractId: string,
  methods: string[],
  args: xdr.ScVal[] = [],
): Promise<unknown | null> {
  for (const method of methods) {
    const value = await simulateRead(server, vaultContractId, method, args);
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

export function resolveVaultContractId(userVaultContractId?: string | null): string {
  const id =
    userVaultContractId?.trim() ||
    process.env.STELLAR_SAVINGS_CONTRACT_ID?.trim() ||
    process.env.DEFINDEX_VAULT_CONTRACT_ID?.trim() ||
    "";
  if (!id) {
    throw new DefindexServiceError(
      "VAULT_NOT_CONFIGURED",
      "No DeFindex vault contract is configured for this account.",
      400,
    );
  }
  return assertValidContractId(id, "Vault contract ID");
}

export async function getDefindexVaultMetrics(params: {
  vaultContractId?: string | null;
  userAddress?: string | null;
  server?: RpcServer;
}): Promise<DefindexVaultMetrics> {
  const vaultContractId = resolveVaultContractId(params.vaultContractId);
  const userAddress = params.userAddress?.trim() || null;
  if (userAddress) assertValidPublicKey(userAddress, "User Stellar address");
  const server = params.server ?? getSorobanServer();

  const userArgs = userAddress
    ? [nativeToScVal(Address.fromString(userAddress), { type: "address" })]
    : [];

  const [shareBalanceRaw, vaultBalanceRaw, sharePriceRaw, totalSharesRaw, totalAssetsRaw, apyRaw] =
    await Promise.all([
      userAddress
        ? firstRead(server, vaultContractId, ["balance", "shares", "get_shares", "balance_of"], userArgs)
        : Promise.resolve(null),
      userAddress
        ? firstRead(
            server,
            vaultContractId,
            ["get_balance", "balance_of", "convert_to_assets", "assets_of", "get_assets"],
            userArgs,
          )
        : Promise.resolve(null),
      firstRead(server, vaultContractId, [
        "get_price_per_share",
        "price_per_share",
        "get_share_price",
        "share_price",
        "convert_to_assets",
      ], userAddress ? [] : []),
      firstRead(server, vaultContractId, ["total_supply", "total_shares", "get_total_shares"]),
      firstRead(server, vaultContractId, ["total_assets", "get_total_assets", "total_managed_funds"]),
      firstRead(server, vaultContractId, ["get_apy", "apy", "get_yield", "yield_rate"]),
    ]);

  // Some vaults expose convert_to_assets(shares) for price; if sharePriceRaw is null
  // but we have a per-share conversion method, try converting 1 share unit (1e7).
  let sharePrice = parseNumberish(sharePriceRaw);
  if (sharePrice === null) {
    const oneShare = nativeToScVal(10_000_000n, { type: "i128" });
    const converted = await firstRead(
      server,
      vaultContractId,
      ["convert_to_assets", "to_assets", "get_asset_amounts_per_shares"],
      [oneShare],
    );
    sharePrice = parseNumberish(converted);
  }

  return {
    vaultContractId,
    userAddress,
    vaultBalance: parseNumberish(vaultBalanceRaw) ?? parseNumberish(shareBalanceRaw),
    shareBalance: parseNumberish(shareBalanceRaw),
    sharePrice,
    totalShares: parseNumberish(totalSharesRaw),
    totalAssets: parseNumberish(totalAssetsRaw),
    apy: parseApy(apyRaw),
    source: "soroban",
    updatedAt: new Date().toISOString(),
  };
}
