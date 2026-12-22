import {
  FeeBumpTransaction,
  Horizon,
  Networks,
  Transaction,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

/** HTTP statuses from Horizon / RPC that are worth retrying. */
export const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);

/** Network-level error codes that indicate a transient connectivity failure. */
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EAI_AGAIN",
  "EPIPE",
]);

/** Operation types that must be submitted through Soroban RPC. */
const SOROBAN_OPERATION_TYPES = new Set([
  "invokeHostFunction",
  "extendFootprintTtl",
  "restoreFootprint",
]);

/** Upper bound on accepted XDR size (base64 chars) to reject abusive payloads. */
export const MAX_SIGNED_XDR_LENGTH = 100_000;

const BASE64_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export type SubmissionNetwork = "horizon" | "soroban";

/**
 * `completed`: included in a ledger (Horizon waits for inclusion).
 * `pending`:   accepted by Soroban RPC; final status is reconciled later
 *              by the transaction verifier job.
 */
export type SubmissionStatus = "completed" | "pending";

export interface SubmissionResult {
  hash: string;
  status: SubmissionStatus;
  network: SubmissionNetwork;
  attempts: number;
  ledger?: number;
}

export type SubmissionErrorCode =
  | "INVALID_XDR"
  | "TRANSACTION_REJECTED"
  | "NETWORK_UNAVAILABLE";

/** Error thrown by SubmissionService; `code` drives the API response. */
export class SubmissionError extends Error {
  constructor(
    public readonly code: SubmissionErrorCode,
    message: string,
    public readonly details: {
      hash?: string;
      attempts?: number;
      resultCodes?: unknown;
      errorResultXdr?: string;
      httpStatus?: number;
    } = {},
  ) {
    super(message);
    this.name = "SubmissionError";
  }
}

/** Minimal Horizon surface used by the service (eases mocking). */
export interface HorizonSubmitter {
  submitTransaction(
    tx: Transaction | FeeBumpTransaction,
  ): Promise<{ hash: string; ledger?: number; successful?: boolean }>;
}

/** Minimal Soroban RPC surface used by the service (eases mocking). */
export interface SorobanSubmitter {
  sendTransaction(tx: Transaction | FeeBumpTransaction): Promise<{
    status: string;
    hash: string;
    errorResult?: { toXDR(format: "base64"): string };
  }>;
}

export interface SubmissionServiceOptions {
  networkPassphrase?: string;
  horizon?: HorizonSubmitter;
  soroban?: SorobanSubmitter;
  /** Retries after the first attempt for transient failures. */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ParsedTransaction {
  tx: Transaction | FeeBumpTransaction;
  hash: string;
  network: SubmissionNetwork;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads the HTTP status from Horizon/axios-style errors, if any. */
function getHttpStatus(error: unknown): number | undefined {
  const err = error as {
    response?: { status?: number };
    status?: number;
  } | null;
  const status = err?.response?.status ?? err?.status;
  return typeof status === "number" ? status : undefined;
}

/** True for failures that may succeed if retried (5xx gateway, network). */
export function isTransientError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status !== undefined) return TRANSIENT_HTTP_STATUSES.has(status);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code);
}

/** Exponential backoff with full jitter: random in [0, min(max, base*2^n)]. */
export function backoffDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

/**
 * Submits client-signed Stellar / Soroban transactions to the network.
 *
 * Classic transactions go to Horizon (which waits for ledger inclusion);
 * transactions containing Soroban operations go to Soroban RPC
 * `sendTransaction`. Transient failures (HTTP 502/503/504, connection
 * errors, RPC `TRY_AGAIN_LATER`) are retried with exponential backoff.
 */
export class SubmissionService {
  readonly networkPassphrase: string;
  private readonly horizon?: HorizonSubmitter;
  private readonly soroban?: SorobanSubmitter;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SubmissionServiceOptions = {}) {
    this.networkPassphrase =
      options.networkPassphrase ??
      process.env.STELLAR_NETWORK_PASSPHRASE ??
      Networks.TESTNET;
    this.horizon = options.horizon;
    this.soroban = options.soroban;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 8_000;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Validates base64 shape and decodes the signed envelope. */
  parse(signedXdr: unknown): ParsedTransaction {
    if (typeof signedXdr !== "string" || signedXdr.trim().length === 0) {
      throw new SubmissionError("INVALID_XDR", "signedXdr must be a non-empty string");
    }
    const xdr = signedXdr.trim();
    if (xdr.length > MAX_SIGNED_XDR_LENGTH) {
      throw new SubmissionError("INVALID_XDR", "signedXdr is too large");
    }
    if (xdr.length % 4 !== 0 || !BASE64_REGEX.test(xdr)) {
      throw new SubmissionError("INVALID_XDR", "signedXdr must be valid base64");
    }

    let tx: Transaction | FeeBumpTransaction;
    try {
      tx = TransactionBuilder.fromXDR(xdr, this.networkPassphrase);
    } catch {
      throw new SubmissionError(
        "INVALID_XDR",
        "signedXdr is not a valid transaction envelope",
      );
    }

    if (tx.signatures.length === 0) {
      throw new SubmissionError("INVALID_XDR", "Transaction is not signed");
    }

    const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
    const network: SubmissionNetwork = inner.operations.some((op) =>
      SOROBAN_OPERATION_TYPES.has(op.type),
    )
      ? "soroban"
      : "horizon";

    return { tx, hash: tx.hash().toString("hex"), network };
  }

  /** Parses and submits a signed XDR, retrying transient failures. */
  async submit(signedXdr: unknown): Promise<SubmissionResult> {
    const parsed = this.parse(signedXdr);
    return parsed.network === "soroban"
      ? this.submitSoroban(parsed)
      : this.submitHorizon(parsed);
  }

  private getHorizon(): HorizonSubmitter {
    if (this.horizon) return this.horizon;
    const url = process.env.STELLAR_HORIZON_URL ?? process.env.HORIZON_URL;
    if (!url) {
      throw new SubmissionError(
        "NETWORK_UNAVAILABLE",
        "STELLAR_HORIZON_URL is not configured",
      );
    }
    return new Horizon.Server(url, { allowHttp: url.startsWith("http://") });
  }

  private getSoroban(): SorobanSubmitter {
    if (this.soroban) return this.soroban;
    const url = process.env.SOROBAN_RPC_URL ?? process.env.STELLAR_RPC_URL;
    if (!url) {
      throw new SubmissionError(
        "NETWORK_UNAVAILABLE",
        "SOROBAN_RPC_URL or STELLAR_RPC_URL is not configured",
      );
    }
    return new rpc.Server(url, { allowHttp: url.startsWith("http://") });
  }

  private async withRetry<T>(
    hash: string,
    run: (attempt: number) => Promise<T>,
  ): Promise<{ value: T; attempts: number }> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return { value: await run(attempt), attempts: attempt + 1 };
      } catch (error) {
        if (error instanceof SubmissionError || !isTransientError(error)) {
          throw error;
        }
        lastError = error;
        if (attempt < this.maxRetries) {
          await this.sleep(
            backoffDelay(attempt, this.baseDelayMs, this.maxDelayMs),
          );
        }
      }
    }
    throw new SubmissionError(
      "NETWORK_UNAVAILABLE",
      "Stellar network is temporarily unavailable; retries exhausted",
      {
        hash,
        attempts: this.maxRetries + 1,
        httpStatus: getHttpStatus(lastError),
      },
    );
  }

  private async submitHorizon(parsed: ParsedTransaction): Promise<SubmissionResult> {
    const horizon = this.getHorizon();
    try {
      const { value, attempts } = await this.withRetry(parsed.hash, () =>
        horizon.submitTransaction(parsed.tx),
      );
      return {
        hash: value.hash ?? parsed.hash,
        status: "completed",
        network: "horizon",
        attempts,
        ledger: value.ledger,
      };
    } catch (error) {
      if (error instanceof SubmissionError) throw error;
      const httpStatus = getHttpStatus(error);
      if (httpStatus === undefined || httpStatus < 400 || httpStatus >= 500) {
        throw error;
      }
      const extras = (error as {
        response?: { data?: { extras?: { result_codes?: unknown; result_xdr?: string } } };
      })?.response?.data?.extras;
      throw new SubmissionError(
        "TRANSACTION_REJECTED",
        "Transaction was rejected by the network",
        {
          hash: parsed.hash,
          httpStatus,
          resultCodes: extras?.result_codes,
          errorResultXdr: extras?.result_xdr,
        },
      );
    }
  }

  private async submitSoroban(parsed: ParsedTransaction): Promise<SubmissionResult> {
    const soroban = this.getSoroban();
    const { value, attempts } = await this.withRetry(parsed.hash, async () => {
      const response = await soroban.sendTransaction(parsed.tx);
      if (response.status === "TRY_AGAIN_LATER") {
        // RPC is congested: treat like a 503 so it is retried.
        throw Object.assign(new Error("Soroban RPC asked to try again later"), {
          status: 503,
        });
      }
      return response;
    });

    if (value.status === "ERROR") {
      throw new SubmissionError(
        "TRANSACTION_REJECTED",
        "Transaction was rejected by Soroban RPC",
        {
          hash: value.hash ?? parsed.hash,
          attempts,
          errorResultXdr: value.errorResult?.toXDR("base64"),
        },
      );
    }

    // PENDING or DUPLICATE: accepted; inclusion is confirmed asynchronously.
    return {
      hash: value.hash ?? parsed.hash,
      status: "pending",
      network: "soroban",
      attempts,
    };
  }
}

let sharedService: SubmissionService | null = null;

/** Lazily-created service configured from environment variables. */
export function getSubmissionService(): SubmissionService {
  if (!sharedService) sharedService = new SubmissionService();
  return sharedService;
}
