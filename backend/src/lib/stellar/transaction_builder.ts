import {
  Account,
  Asset,
  BASE_FEE,
  Contract,
  Horizon,
  Memo,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

const DEFAULT_TESTNET_HORIZON_URL = "https://horizon-testnet.stellar.org";
const DEFAULT_MAINNET_HORIZON_URL = "https://horizon.stellar.org";
const DEFAULT_TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
const DEFAULT_MAINNET_RPC_URL = "https://mainnet.sorobanrpc.com";
const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_ASSET_CODE = "USDC";
const STROOPS_PER_UNIT = 10_000_000n;

export type StellarNetworkName = "testnet" | "public" | "mainnet" | "futurenet";

export interface StellarConfig {
  horizonUrl: string;
  rpcUrl: string;
  networkPassphrase: string;
  usdcAssetCode: string;
  usdcIssuer: string | null;
  giftContractId: string | null;
  savingsContractId: string | null;
}

export class StellarConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StellarConfigurationError";
  }
}

function readEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function resolveNetworkPassphrase(
  network: string | undefined = process.env.STELLAR_NETWORK,
): string {
  const normalized = (network || "testnet").trim().toLowerCase();
  if (normalized === "mainnet" || normalized === "public") {
    return Networks.PUBLIC;
  }
  if (normalized === "futurenet") {
    return Networks.FUTURENET;
  }
  if (normalized === "testnet" || normalized === "test") {
    return Networks.TESTNET;
  }
  // Allow a raw passphrase to be supplied for custom/private networks.
  return network || Networks.TESTNET;
}

export function getStellarConfig(): StellarConfig {
  const networkPassphrase = resolveNetworkPassphrase();
  const isPublicNetwork = networkPassphrase === Networks.PUBLIC;

  return {
    horizonUrl:
      readEnv("STELLAR_HORIZON_URL", "HORIZON_URL") ||
      (isPublicNetwork
        ? DEFAULT_MAINNET_HORIZON_URL
        : DEFAULT_TESTNET_HORIZON_URL),
    rpcUrl:
      readEnv("SOROBAN_RPC_URL", "STELLAR_RPC_URL") ||
      (isPublicNetwork ? DEFAULT_MAINNET_RPC_URL : DEFAULT_TESTNET_RPC_URL),
    networkPassphrase,
    usdcAssetCode:
      readEnv("STELLAR_USDC_ASSET_CODE", "SAVINGS_TRUSTLINE_ASSET_CODE") ||
      DEFAULT_ASSET_CODE,
    usdcIssuer:
      readEnv(
        "STELLAR_USDC_ISSUER",
        "STELLAR_USDC_ASSET_ISSUER",
        "SAVINGS_TRUSTLINE_ASSET_ISSUER",
      ) || null,
    giftContractId:
      readEnv(
        "STELLAR_GIFT_CONTRACT_ID",
        "GIFT_CONTRACT_ID",
        "SOROBAN_GIFT_CONTRACT_ID",
        "STELLAR_CONTRACT_ID",
      ) || null,
    savingsContractId:
      readEnv(
        "STELLAR_SAVINGS_CONTRACT_ID",
        "SAVINGS_CONTRACT_ID",
        "SOROBAN_SAVINGS_CONTRACT_ID",
      ) || null,
  };
}

export function getHorizonServer(): Horizon.Server {
  return new Horizon.Server(getStellarConfig().horizonUrl);
}

export function getSorobanServer(): rpc.Server {
  const config = getStellarConfig();
  return new rpc.Server(config.rpcUrl, { timeout: 15 * 1000 });
}

export function assertValidPublicKey(
  address: string,
  label = "Stellar public key",
): string {
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new Error(`${label} must be a valid Stellar public key`);
  }
  return address;
}

export function assertValidContractId(
  contractId: string,
  label = "Contract ID",
): string {
  if (!contractId || !StrKey.isValidContract(contractId)) {
    throw new Error(`${label} must be a valid Soroban contract ID`);
  }
  return contractId;
}

function numberToPlainDecimal(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Amount must be a positive decimal number");
  }
  const str = value.toString();
  if (!/[eE]/.test(str)) {
    return str;
  }
  const [coefficient, expPart] = str.toLowerCase().split("e");
  const exponent = Number(expPart);
  const [intPart, fracPart = ""] = coefficient.split(".");
  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart.length + exponent;

  if (decimalPos <= 0) {
    return `0.${"0".repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${"0".repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Validates a positive Stellar amount and normalizes it to a plain decimal
 * string with at most 7 decimal places. Stellar assets use 7 decimal places.
 */
export function normalizeStellarAmount(amount: string | number): string {
  const raw =
    typeof amount === "number" ? numberToPlainDecimal(amount) : amount.trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error("Amount must be a positive decimal number");
  }
  const [wholePart, fractionalPart = ""] = raw.split(".");
  if (fractionalPart.length > 7) {
    throw new Error("Amount cannot have more than 7 decimal places");
  }
  const normalized = `${wholePart}.${fractionalPart.padEnd(7, "0")}`;
  if (normalized === "0.0000000") {
    throw new Error("Amount must be greater than zero");
  }
  return normalized.replace(/\.?0+$/, "");
}

/** Converts a decimal Stellar amount into integer stroops (i128). */
export function toStroops(amount: string | number): bigint {
  const normalized = normalizeStellarAmount(amount);
  const [wholePart, fractionalPart = ""] = normalized.split(".");
  const paddedFraction = fractionalPart.padEnd(7, "0");
  return BigInt(wholePart) * STROOPS_PER_UNIT + BigInt(paddedFraction || "0");
}

export function getUsdcAssetFromConfig(config: StellarConfig = getStellarConfig()): Asset {
  if (!config.usdcIssuer) {
    throw new StellarConfigurationError(
      "STELLAR_USDC_ISSUER (or STELLAR_USDC_ASSET_ISSUER) must be configured",
    );
  }
  assertValidPublicKey(config.usdcIssuer, "USDC issuer");
  if (config.usdcAssetCode.length < 1 || config.usdcAssetCode.length > 12) {
    throw new StellarConfigurationError(
      "USDC asset code must be between 1 and 12 characters",
    );
  }
  return new Asset(config.usdcAssetCode, config.usdcIssuer);
}

export function getUsdcAsset(): Asset {
  return getUsdcAssetFromConfig();
}

export function createAccountOperation(
  destination: string,
  startingBalance: string | number,
): xdr.Operation {
  assertValidPublicKey(destination, "Destination public key");
  return Operation.createAccount({
    destination,
    startingBalance: normalizeStellarAmount(startingBalance),
  });
}

export function paymentOperation(params: {
  destination: string;
  asset: Asset;
  amount: string | number;
}): xdr.Operation {
  assertValidPublicKey(params.destination, "Destination public key");
  return Operation.payment({
    destination: params.destination,
    asset: params.asset,
    amount: normalizeStellarAmount(params.amount),
  });
}

export function changeTrustOperation(
  asset: Asset,
  limit?: string | number,
): xdr.Operation {
  return Operation.changeTrust({
    asset,
    ...(limit !== undefined
      ? { limit: normalizeStellarAmount(limit) }
      : {}),
  });
}

export function manageDataOperation(
  name: string,
  value: string | Buffer,
): xdr.Operation {
  return Operation.manageData({ name, value });
}

export interface BuildTransactionParams {
  sourcePublicKey: string;
  sequence: string;
  operations: xdr.Operation[];
  memo?: string;
  fee?: string;
  timeoutSeconds?: number;
  networkPassphrase?: string;
}

/** Builds an unsigned classic Stellar transaction from an explicit sequence. */
export function buildTransaction(params: BuildTransactionParams): Transaction {
  assertValidPublicKey(params.sourcePublicKey, "Source public key");
  if (!params.operations || params.operations.length === 0) {
    throw new Error("At least one operation is required");
  }

  const sourceAccount = new Account(params.sourcePublicKey, params.sequence);
  const networkPassphrase =
    params.networkPassphrase ?? getStellarConfig().networkPassphrase;
  const builder = new TransactionBuilder(sourceAccount, {
    fee: params.fee ?? BASE_FEE,
    networkPassphrase,
  });

  for (const operation of params.operations) {
    builder.addOperation(operation);
  }

  if (params.memo) {
    builder.addMemo(Memo.text(params.memo));
  }

  builder.setTimeout(params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS);
  return builder.build();
}

/** Loads the current account record (including sequence) from Horizon. */
export async function loadStellarAccount(
  publicKey: string,
  horizon: Horizon.Server = getHorizonServer(),
): Promise<Account> {
  assertValidPublicKey(publicKey);
  const response = await horizon.loadAccount(publicKey);
  return new Account(publicKey, response.sequenceNumber());
}

export async function buildAccountCreationTransaction(params: {
  sourcePublicKey: string;
  destination: string;
  startingBalance: string | number;
  memo?: string;
  fee?: string;
  timeoutSeconds?: number;
}): Promise<Transaction> {
  assertValidPublicKey(params.sourcePublicKey, "Source public key");
  const account = await loadStellarAccount(params.sourcePublicKey);
  return buildTransaction({
    sourcePublicKey: params.sourcePublicKey,
    sequence: account.sequenceNumber(),
    operations: [
      createAccountOperation(params.destination, params.startingBalance),
    ],
    memo: params.memo,
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
  });
}

export async function buildUsdcPaymentTransaction(params: {
  sourcePublicKey: string;
  destination: string;
  amount: string | number;
  memo?: string;
  fee?: string;
  timeoutSeconds?: number;
}): Promise<Transaction> {
  const asset = getUsdcAsset();
  const account = await loadStellarAccount(params.sourcePublicKey);
  return buildTransaction({
    sourcePublicKey: params.sourcePublicKey,
    sequence: account.sequenceNumber(),
    operations: [
      paymentOperation({
        destination: params.destination,
        asset,
        amount: params.amount,
      }),
    ],
    memo: params.memo,
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
  });
}

/** Classic USDC deposit/transfer transaction (alias for payment). */
export function buildUsdcDepositTransaction(params: {
  sourcePublicKey: string;
  destination: string;
  amount: string | number;
  memo?: string;
  fee?: string;
  timeoutSeconds?: number;
}): Promise<Transaction> {
  return buildUsdcPaymentTransaction(params);
}

/**
 * Builds a transaction that creates a new account and optionally opens a USDC
 * trustline on it in the same envelope.
 */
export async function buildAccountSetupTransaction(params: {
  sourcePublicKey: string;
  destination: string;
  startingBalance: string | number;
  addUsdcTrustline?: boolean;
  memo?: string;
  fee?: string;
  timeoutSeconds?: number;
}): Promise<Transaction> {
  const account = await loadStellarAccount(params.sourcePublicKey);
  const operations: xdr.Operation[] = [
    createAccountOperation(params.destination, params.startingBalance),
  ];
  if (params.addUsdcTrustline) {
    operations.push(changeTrustOperation(getUsdcAsset()));
  }
  return buildTransaction({
    sourcePublicKey: params.sourcePublicKey,
    sequence: account.sequenceNumber(),
    operations,
    memo: params.memo,
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
  });
}

export interface BuildSorobanTransactionParams {
  sourcePublicKey: string;
  sequence: string;
  contractId: string;
  method: string;
  args?: xdr.ScVal[];
  fee?: string;
  timeoutSeconds?: number;
  networkPassphrase?: string;
}

/** Builds an unsigned, unprepared Soroban contract-call transaction. */
export function buildSorobanTransaction(
  params: BuildSorobanTransactionParams,
): Transaction {
  assertValidPublicKey(params.sourcePublicKey, "Source public key");
  assertValidContractId(params.contractId);
  if (!params.method) {
    throw new Error("Contract method name is required");
  }

  const contract = new Contract(params.contractId);
  const operation = contract.call(params.method, ...(params.args ?? []));

  return buildTransaction({
    sourcePublicKey: params.sourcePublicKey,
    sequence: params.sequence,
    operations: [operation],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

/**
 * Builds and simulates a Soroban contract call through RPC so the returned
 * transaction includes the footprint, resource fee and auth entries needed
 * before signing.
 */
export async function prepareSorobanTransaction(
  params: Omit<BuildSorobanTransactionParams, "sequence">,
): Promise<Transaction> {
  const server = getSorobanServer();
  const account = await server.getAccount(params.sourcePublicKey);
  const transaction = buildSorobanTransaction({
    ...params,
    sequence: account.sequenceNumber(),
  });
  const prepared = await server.prepareTransaction(transaction);
  return prepared as Transaction;
}
