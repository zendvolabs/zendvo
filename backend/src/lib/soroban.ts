import {
  Address,
  Keypair,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import {
  assertValidContractId,
  assertValidPublicKey,
  buildSorobanTransaction,
  getSorobanServer,
  getStellarConfig,
  prepareSorobanTransaction,
  toStroops,
} from "./stellar/transaction_builder";

export class SorobanError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "SorobanError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface SorobanSubmissionResult {
  hash: string;
  status: "SUCCESS" | "PENDING" | "DUPLICATE";
  ledger?: number;
  resultXdr?: string;
}

export interface SorobanCallOptions {
  fee?: string;
  timeoutSeconds?: number;
  contractId?: string;
  networkPassphrase?: string;
}

function getGiftContractId(override?: string): string {
  const contractId = override || getStellarConfig().giftContractId;
  if (!contractId) {
    throw new SorobanError(
      "GIFT_CONTRACT_NOT_CONFIGURED",
      "STELLAR_GIFT_CONTRACT_ID must be configured",
      500,
    );
  }
  return assertValidContractId(contractId, "Gift contract ID");
}

function getSavingsContractId(override?: string): string {
  const contractId = override || getStellarConfig().savingsContractId;
  if (!contractId) {
    throw new SorobanError(
      "SAVINGS_CONTRACT_NOT_CONFIGURED",
      "STELLAR_SAVINGS_CONTRACT_ID must be configured",
      500,
    );
  }
  return assertValidContractId(contractId, "Savings contract ID");
}

function addressScVal(address: string): xdr.ScVal {
  assertValidPublicKey(address);
  return Address.fromString(address).toScVal();
}

function u64ScVal(value: number | string | bigint): xdr.ScVal {
  const normalized =
    typeof value === "bigint" ? value.toString() : String(value).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error("Gift ID must be a non-negative integer");
  }
  return nativeToScVal(BigInt(normalized), { type: "u64" });
}

function i128ScVal(amount: string | number | bigint): xdr.ScVal {
  const stroops =
    typeof amount === "bigint" ? amount : toStroops(amount as string | number);
  if (stroops <= 0n) {
    throw new Error("Amount must be greater than zero");
  }
  return nativeToScVal(stroops, { type: "i128" });
}

export interface GiftCancellationParams extends SorobanCallOptions {
  senderPublicKey: string;
  giftId: number | string | bigint;
  sequence: string;
}

/** Builds an unsigned (unprepared) gift cancellation transaction. */
export function buildGiftCancellationTransaction(
  params: GiftCancellationParams,
): Transaction {
  const contractId = getGiftContractId(params.contractId);
  return buildSorobanTransaction({
    sourcePublicKey: params.senderPublicKey,
    sequence: params.sequence,
    contractId,
    method: "cancel_gift",
    args: [addressScVal(params.senderPublicKey), u64ScVal(params.giftId)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export const buildCancelGiftTransaction = buildGiftCancellationTransaction;
export const buildGiftCancelTransaction = buildGiftCancellationTransaction;

/** Builds and simulates a gift cancellation transaction ready for signing. */
export async function prepareGiftCancellationTransaction(
  params: Omit<GiftCancellationParams, "sequence">,
): Promise<Transaction> {
  const contractId = getGiftContractId(params.contractId);
  return prepareSorobanTransaction({
    sourcePublicKey: params.senderPublicKey,
    contractId,
    method: "cancel_gift",
    args: [addressScVal(params.senderPublicKey), u64ScVal(params.giftId)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export const prepareCancelGiftTransaction =
  prepareGiftCancellationTransaction;

export interface GiftCreationParams extends SorobanCallOptions {
  senderPublicKey: string;
  recipientPublicKey: string;
  amount: string | number;
  unlockTime: number | string | bigint;
  sequence: string;
}

export function buildGiftCreationTransaction(
  params: GiftCreationParams,
): Transaction {
  const contractId = getGiftContractId(params.contractId);
  const unlockTime = BigInt(params.unlockTime);
  if (unlockTime < 0n) {
    throw new Error("unlockTime must be a non-negative unix timestamp");
  }
  return buildSorobanTransaction({
    sourcePublicKey: params.senderPublicKey,
    sequence: params.sequence,
    contractId,
    method: "create_gift",
    args: [
      addressScVal(params.senderPublicKey),
      addressScVal(params.recipientPublicKey),
      i128ScVal(params.amount),
      nativeToScVal(unlockTime, { type: "u64" }),
    ],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export async function prepareGiftCreationTransaction(
  params: Omit<GiftCreationParams, "sequence">,
): Promise<Transaction> {
  const contractId = getGiftContractId(params.contractId);
  const unlockTime = BigInt(params.unlockTime);
  if (unlockTime < 0n) {
    throw new Error("unlockTime must be a non-negative unix timestamp");
  }
  return prepareSorobanTransaction({
    sourcePublicKey: params.senderPublicKey,
    contractId,
    method: "create_gift",
    args: [
      addressScVal(params.senderPublicKey),
      addressScVal(params.recipientPublicKey),
      i128ScVal(params.amount),
      nativeToScVal(unlockTime, { type: "u64" }),
    ],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export interface GiftClaimParams extends SorobanCallOptions {
  recipientPublicKey: string;
  giftId: number | string | bigint;
  sequence: string;
}

export function buildGiftClaimTransaction(params: GiftClaimParams): Transaction {
  const contractId = getGiftContractId(params.contractId);
  return buildSorobanTransaction({
    sourcePublicKey: params.recipientPublicKey,
    sequence: params.sequence,
    contractId,
    method: "claim_gift",
    args: [addressScVal(params.recipientPublicKey), u64ScVal(params.giftId)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export async function prepareGiftClaimTransaction(
  params: Omit<GiftClaimParams, "sequence">,
): Promise<Transaction> {
  const contractId = getGiftContractId(params.contractId);
  return prepareSorobanTransaction({
    sourcePublicKey: params.recipientPublicKey,
    contractId,
    method: "claim_gift",
    args: [addressScVal(params.recipientPublicKey), u64ScVal(params.giftId)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export interface SavingsCallParams extends SorobanCallOptions {
  userPublicKey: string;
  amount: string | number;
  sequence: string;
}

export function buildSavingsDepositTransaction(
  params: SavingsCallParams,
): Transaction {
  const contractId = getSavingsContractId(params.contractId);
  return buildSorobanTransaction({
    sourcePublicKey: params.userPublicKey,
    sequence: params.sequence,
    contractId,
    method: "deposit_savings",
    args: [addressScVal(params.userPublicKey), i128ScVal(params.amount)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export async function prepareSavingsDepositTransaction(
  params: Omit<SavingsCallParams, "sequence">,
): Promise<Transaction> {
  const contractId = getSavingsContractId(params.contractId);
  return prepareSorobanTransaction({
    sourcePublicKey: params.userPublicKey,
    contractId,
    method: "deposit_savings",
    args: [addressScVal(params.userPublicKey), i128ScVal(params.amount)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export function buildSavingsWithdrawalTransaction(
  params: SavingsCallParams,
): Transaction {
  const contractId = getSavingsContractId(params.contractId);
  return buildSorobanTransaction({
    sourcePublicKey: params.userPublicKey,
    sequence: params.sequence,
    contractId,
    method: "withdraw_savings",
    args: [addressScVal(params.userPublicKey), i128ScVal(params.amount)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export async function prepareSavingsWithdrawalTransaction(
  params: Omit<SavingsCallParams, "sequence">,
): Promise<Transaction> {
  const contractId = getSavingsContractId(params.contractId);
  return prepareSorobanTransaction({
    sourcePublicKey: params.userPublicKey,
    contractId,
    method: "withdraw_savings",
    args: [addressScVal(params.userPublicKey), i128ScVal(params.amount)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export interface SavingsYieldClaimParams extends SorobanCallOptions {
  userPublicKey: string;
  sequence: string;
}

export function buildSavingsYieldClaimTransaction(
  params: SavingsYieldClaimParams,
): Transaction {
  const contractId = getSavingsContractId(params.contractId);
  return buildSorobanTransaction({
    sourcePublicKey: params.userPublicKey,
    sequence: params.sequence,
    contractId,
    method: "claim_yield",
    args: [addressScVal(params.userPublicKey)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

export async function prepareSavingsYieldClaimTransaction(
  params: Omit<SavingsYieldClaimParams, "sequence">,
): Promise<Transaction> {
  const contractId = getSavingsContractId(params.contractId);
  return prepareSorobanTransaction({
    sourcePublicKey: params.userPublicKey,
    contractId,
    method: "claim_yield",
    args: [addressScVal(params.userPublicKey)],
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
    networkPassphrase: params.networkPassphrase,
  });
}

/**
 * Submits a signed Soroban transaction and polls until it succeeds, fails, or
 * the polling attempts run out.
 */
export async function submitSorobanTransaction(
  signedXdr: string,
  options: { server?: rpc.Server; pollAttempts?: number; pollIntervalMs?: number } = {},
): Promise<SorobanSubmissionResult> {
  if (!signedXdr || typeof signedXdr !== "string") {
    throw new SorobanError(
      "INVALID_XDR",
      "signedXdr must be a base64-encoded transaction envelope",
      400,
    );
  }

  const config = getStellarConfig();
  let parsed: unknown;
  try {
    parsed = TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase);
  } catch {
    throw new SorobanError(
      "INVALID_XDR",
      "signedXdr is not a valid transaction for this network",
      400,
    );
  }
  if (!(parsed instanceof Transaction)) {
    throw new SorobanError(
      "UNSUPPORTED_TRANSACTION",
      "Fee-bump transactions are not supported",
      400,
    );
  }

  const transaction = parsed as Transaction;
  if (!transaction.signatures || transaction.signatures.length === 0) {
    throw new SorobanError(
      "UNSIGNED_TRANSACTION",
      "Transaction must be signed before submission",
      400,
    );
  }

  const server = options.server ?? getSorobanServer();
  let sendResponse: Awaited<ReturnType<rpc.Server["sendTransaction"]>>;
  try {
    sendResponse = await server.sendTransaction(transaction);
  } catch (error) {
    throw new SorobanError(
      "SUBMISSION_FAILED",
      "Failed to submit transaction to Soroban RPC",
      502,
      error,
    );
  }

  if (sendResponse.status === "ERROR") {
    throw new SorobanError(
      "SUBMISSION_REJECTED",
      "Soroban RPC rejected the transaction",
      400,
      sendResponse.errorResult?.toXDR?.("base64"),
    );
  }

  if (sendResponse.status === "DUPLICATE") {
    return { hash: sendResponse.hash, status: "DUPLICATE" };
  }

  const attempts = options.pollAttempts ?? 10;
  const intervalMs = options.pollIntervalMs ?? 1000;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let result: Awaited<ReturnType<rpc.Server["getTransaction"]>>;
    try {
      result = await server.getTransaction(sendResponse.hash);
    } catch (error) {
      throw new SorobanError(
        "POLL_FAILED",
        "Failed to fetch transaction status from Soroban RPC",
        502,
        error,
      );
    }

    if (result.status === "SUCCESS") {
      return {
        hash: sendResponse.hash,
        status: "SUCCESS",
        ledger: result.latestLedger,
        resultXdr:
          "returnValue" in result && result.returnValue
            ? result.returnValue.toXDR("base64")
            : undefined,
      };
    }

    if (result.status === "FAILED") {
      throw new SorobanError(
        "TRANSACTION_FAILED",
        "Soroban transaction failed on the network",
        400,
        result,
      );
    }

    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  return { hash: sendResponse.hash, status: "PENDING" };
}

/** Signs a prepared Soroban transaction and submits it. */
export async function signAndSubmitSorobanTransaction(
  transaction: Transaction,
  signer: Keypair,
  options: { server?: rpc.Server; pollAttempts?: number; pollIntervalMs?: number } = {},
): Promise<SorobanSubmissionResult> {
  const signed = TransactionBuilder.fromXDR(
    transaction.toXDR(),
    getStellarConfig().networkPassphrase,
  ) as Transaction;
  signed.sign(signer);
  return submitSorobanTransaction(signed.toXDR(), options);
}

/** Builds, simulates, signs and submits a gift cancellation. */
export async function cancelGift(params: {
  senderKeypair: Keypair;
  giftId: number | string | bigint;
  contractId?: string;
  fee?: string;
  timeoutSeconds?: number;
  server?: rpc.Server;
  pollAttempts?: number;
  pollIntervalMs?: number;
}): Promise<SorobanSubmissionResult> {
  const transaction = await prepareGiftCancellationTransaction({
    senderPublicKey: params.senderKeypair.publicKey(),
    giftId: params.giftId,
    contractId: params.contractId,
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
  });
  return signAndSubmitSorobanTransaction(transaction, params.senderKeypair, {
    server: params.server,
    pollAttempts: params.pollAttempts,
    pollIntervalMs: params.pollIntervalMs,
  });
}

/** Generic raw contract-call builder for custom Soroban methods. */
export function buildContractCallTransaction(params: {
  sourcePublicKey: string;
  contractId: string;
  method: string;
  args?: xdr.ScVal[];
  sequence: string;
  fee?: string;
  timeoutSeconds?: number;
}): Transaction {
  const contractId = assertValidContractId(params.contractId);
  return buildSorobanTransaction({
    sourcePublicKey: params.sourcePublicKey,
    contractId,
    method: params.method,
    args: params.args,
    sequence: params.sequence,
    fee: params.fee,
    timeoutSeconds: params.timeoutSeconds,
  });
}
