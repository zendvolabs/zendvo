import {
  Asset,
  Horizon,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  buildTransaction,
  changeTrustOperation,
  getHorizonServer,
  getStellarConfig,
  getUsdcAsset,
  loadStellarAccount,
  normalizeStellarAmount,
} from "./transaction_builder";

export class TrustlineServiceError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: string,
    message: string,
    status = 400,
    details?: unknown,
  ) {
    super(message);
    this.name = "TrustlineServiceError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface UsdcAssetInfo {
  code: string;
  issuer: string;
}

export interface UsdcTrustlineBuildResult {
  xdr: string | null;
  networkPassphrase: string;
  asset: UsdcAssetInfo;
  alreadyHasTrustline: boolean;
}

export interface UsdcTrustlineSubmissionResult {
  hash: string;
  ledger?: number;
  status: "submitted";
  asset: UsdcAssetInfo;
}

interface HorizonBalance {
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  balance?: string;
  limit?: string;
}

export function getUsdcAssetInfo(): UsdcAssetInfo {
  const asset = getUsdcAsset();
  return { code: asset.code, issuer: asset.getIssuer() };
}

function hasUsdcTrustlineInBalances(
  balances: HorizonBalance[],
  assetInfo: UsdcAssetInfo,
): boolean {
  return balances.some(
    (balance) =>
      balance.asset_type !== "native" &&
      balance.asset_code === assetInfo.code &&
      balance.asset_issuer === assetInfo.issuer,
  );
}

/** Returns true when the account already holds a trustline for USDC. */
export async function checkUsdcTrustline(
  accountPublicKey: string,
  horizon: Horizon.Server = getHorizonServer(),
): Promise<boolean> {
  if (!StrKey.isValidEd25519PublicKey(accountPublicKey)) {
    throw new TrustlineServiceError(
      "INVALID_ACCOUNT",
      "Account must be a valid Stellar public key",
      400,
    );
  }

  const assetInfo = getUsdcAssetInfo();
  try {
    const account = await horizon.loadAccount(accountPublicKey);
    return hasUsdcTrustlineInBalances(
      account.balances as unknown as HorizonBalance[],
      assetInfo,
    );
  } catch (error) {
    const status = getHorizonErrorStatus(error);
    if (status === 404) {
      return false;
    }
    throw mapHorizonLoadError(error);
  }
}

export interface BuildUsdcTrustlineOptions {
  limit?: string | number;
  fee?: string;
  timeoutSeconds?: number;
  sequence?: string;
  horizon?: Horizon.Server;
}

/** Builds an unsigned ChangeTrust transaction for USDC. */
export async function buildUsdcTrustlineTransaction(
  accountPublicKey: string,
  options: BuildUsdcTrustlineOptions = {},
): Promise<Transaction> {
  if (!StrKey.isValidEd25519PublicKey(accountPublicKey)) {
    throw new TrustlineServiceError(
      "INVALID_ACCOUNT",
      "Account must be a valid Stellar public key",
      400,
    );
  }

  const asset: Asset = getUsdcAsset();
  const limit =
    options.limit !== undefined
      ? normalizeStellarAmount(options.limit)
      : undefined;

  let sequence = options.sequence;
  if (!sequence) {
    const horizon = options.horizon ?? getHorizonServer();
    try {
      const account = await loadStellarAccount(accountPublicKey, horizon);
      sequence = account.sequenceNumber();
    } catch (error) {
      throw mapHorizonLoadError(error);
    }
  }

  return buildTransaction({
    sourcePublicKey: accountPublicKey,
    sequence,
    operations: [changeTrustOperation(asset, limit)],
    fee: options.fee,
    timeoutSeconds: options.timeoutSeconds,
  });
}

/**
 * Prepares the trustline setup for an account. If the trustline already exists
 * no XDR is generated, making the operation idempotent for callers.
 */
export async function buildUsdcTrustlineXdr(
  accountPublicKey: string,
  horizon: Horizon.Server = getHorizonServer(),
): Promise<UsdcTrustlineBuildResult> {
  if (!StrKey.isValidEd25519PublicKey(accountPublicKey)) {
    throw new TrustlineServiceError(
      "INVALID_ACCOUNT",
      "Account must be a valid Stellar public key",
      400,
    );
  }

  const assetInfo = getUsdcAssetInfo();
  const config = getStellarConfig();

  let account;
  try {
    account = await horizon.loadAccount(accountPublicKey);
  } catch (error) {
    const status = getHorizonErrorStatus(error);
    if (status === 404) {
      throw new TrustlineServiceError(
        "ACCOUNT_NOT_FOUND",
        "Stellar account was not found on the network",
        404,
      );
    }
    throw mapHorizonLoadError(error);
  }

  const alreadyHasTrustline = hasUsdcTrustlineInBalances(
    account.balances as unknown as HorizonBalance[],
    assetInfo,
  );

  if (alreadyHasTrustline) {
    return {
      xdr: null,
      networkPassphrase: config.networkPassphrase,
      asset: assetInfo,
      alreadyHasTrustline: true,
    };
  }

  const transaction = await buildUsdcTrustlineTransaction(accountPublicKey, {
    sequence: account.sequenceNumber(),
    horizon,
  });

  return {
    xdr: transaction.toXDR(),
    networkPassphrase: config.networkPassphrase,
    asset: assetInfo,
    alreadyHasTrustline: false,
  };
}

function getHorizonErrorStatus(error: unknown): number | undefined {
  const candidate = error as {
    response?: { status?: number };
    status?: number;
  };
  return candidate?.response?.status ?? candidate?.status;
}

function mapHorizonLoadError(error: unknown): TrustlineServiceError {
  if (error instanceof TrustlineServiceError) return error;
  const status = getHorizonErrorStatus(error);
  if (status === 404) {
    return new TrustlineServiceError(
      "ACCOUNT_NOT_FOUND",
      "Stellar account was not found on the network",
      404,
      error,
    );
  }
  return new TrustlineServiceError(
    "HORIZON_UNAVAILABLE",
    "Could not load the Stellar account from Horizon",
    502,
    error,
  );
}

function extractHorizonResultCodes(error: unknown): {
  transaction?: string;
  operations?: string[];
} | null {
  const candidate = error as {
    response?: { data?: { extras?: { result_codes?: unknown } } };
  };
  const resultCodes = candidate?.response?.data?.extras?.result_codes as
    | { transaction?: string; operations?: string[] }
    | undefined;
  return resultCodes ?? null;
}

function isUsdcChangeTrustOperation(
  operation: Operation,
  assetInfo: UsdcAssetInfo,
): boolean {
  if (operation.type !== "changeTrust") return false;
  const asset = (operation as { asset?: Asset }).asset;
  if (!asset || !(asset instanceof Asset) || asset.isNative()) return false;
  return (
    asset.code === assetInfo.code && asset.getIssuer() === assetInfo.issuer
  );
}

/**
 * Validates a signed trustline transaction and submits it to Horizon.
 * Only ChangeTrust operations for the configured USDC asset are allowed so
 * this endpoint cannot be abused to submit unrelated signed transactions.
 */
export async function submitUsdcTrustlineTransaction(
  signedXdr: string,
  expectedAccountPublicKey?: string,
  horizon: Horizon.Server = getHorizonServer(),
): Promise<UsdcTrustlineSubmissionResult> {
  if (!signedXdr || typeof signedXdr !== "string") {
    throw new TrustlineServiceError(
      "INVALID_XDR",
      "signedXdr must be a base64-encoded Stellar transaction envelope",
      400,
    );
  }

  const config = getStellarConfig();
  const assetInfo = getUsdcAssetInfo();

  let parsed: Transaction | unknown;
  try {
    parsed = TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase);
  } catch {
    throw new TrustlineServiceError(
      "INVALID_XDR",
      "signedXdr is not a valid transaction for this network",
      400,
    );
  }

  if (!(parsed instanceof Transaction)) {
    throw new TrustlineServiceError(
      "UNSUPPORTED_TRANSACTION",
      "Fee-bump transactions are not supported for trustline submission",
      400,
    );
  }

  const transaction = parsed as Transaction;

  if (expectedAccountPublicKey && transaction.source !== expectedAccountPublicKey) {
    throw new TrustlineServiceError(
      "TRANSACTION_SOURCE_MISMATCH",
      "Transaction source does not match the authenticated wallet",
      403,
    );
  }

  if (transaction.operations.length === 0) {
    throw new TrustlineServiceError(
      "UNSUPPORTED_TRANSACTION",
      "Transaction must contain a USDC ChangeTrust operation",
      400,
    );
  }

  for (const operation of transaction.operations) {
    if (!isUsdcChangeTrustOperation(operation, assetInfo)) {
      throw new TrustlineServiceError(
        "UNSUPPORTED_TRANSACTION",
        "Transaction may only contain ChangeTrust operations for USDC",
        400,
      );
    }
  }

  // Require a signature on the envelope before sending it to Horizon.
  if (!transaction.signatures || transaction.signatures.length === 0) {
    throw new TrustlineServiceError(
      "UNSIGNED_TRANSACTION",
      "Trustline transaction must be signed by the account before submission",
      400,
    );
  }

  try {
    const response = await horizon.submitTransaction(transaction);
    const ledger = (response as unknown as { ledger_attr?: number; ledger?: number })
      .ledger_attr ??
      (response as unknown as { ledger?: number }).ledger;
    return {
      hash: response.hash,
      ...(typeof ledger === "number" ? { ledger } : {}),
      status: "submitted",
      asset: assetInfo,
    };
  } catch (error) {
    const resultCodes = extractHorizonResultCodes(error);
    const transactionCode = resultCodes?.transaction;
    const operationCodes = resultCodes?.operations ?? [];

    if (
      transactionCode === "op_low_reserve" ||
      operationCodes.includes("op_low_reserve")
    ) {
      throw new TrustlineServiceError(
        "INSUFFICIENT_RESERVE",
        "Account does not have enough XLM reserve to open a USDC trustline",
        400,
        resultCodes,
      );
    }
    if (
      operationCodes.includes("op_already_exists") ||
      operationCodes.includes("op_src_no_trust")
    ) {
      throw new TrustlineServiceError(
        "TRUSTLINE_FAILED",
        "The USDC trustline operation was rejected by the network",
        409,
        resultCodes,
      );
    }
    if (transactionCode === "tx_bad_seq") {
      throw new TrustlineServiceError(
        "BAD_SEQUENCE",
        "Transaction sequence number is stale. Build a new transaction and sign it again.",
        409,
        resultCodes,
      );
    }
    if (
      transactionCode === "tx_bad_auth" ||
      transactionCode === "tx_bad_auth_extra"
    ) {
      throw new TrustlineServiceError(
        "BAD_AUTH",
        "Transaction signature is missing or invalid",
        401,
        resultCodes,
      );
    }
    throw new TrustlineServiceError(
      "SUBMISSION_FAILED",
      "Failed to submit the USDC trustline transaction to Horizon",
      502,
      resultCodes ?? error,
    );
  }
}
