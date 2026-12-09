import type { ConfidentialBatchOperation, SubmittableTransaction } from 'xrpl'

import type { SubmissionResult } from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import type {
  ConfidentialSubmitOptions,
  QueuedConfidentialOperation,
  SubmissionHost,
} from '../pipeline/index.js'
import { submitTransaction } from '../pipeline/index.js'
import type { LedgerPort } from '../ports/index.js'

import {
  buildClawback,
  buildConvert,
  buildConvertBack,
  buildSend,
} from './build.js'

/** What became of a confidential operation handed to {@link submitConfidential}. */
export interface ConfidentialOutcome {
  /** The submission result, or a placeholder when the operation was queued. */
  readonly result: SubmissionResult

  /**
   * The transaction that was built and submitted. `undefined` when the
   * operation was queued for a Batch, where it is built later.
   */
  readonly transaction?: SubmittableTransaction
}

/**
 * Whether writes against this host are being collected for a Batch instead
 * of submitted.
 *
 * @param host - The client the operation runs against.
 * @returns `true` inside a `batch.submit` callback.
 */
export function isQueueing(host: SubmissionHost): boolean {
  return host.captureConfidential !== undefined
}

/**
 * Refuse a step that would be a second transaction when the operation is
 * being queued for a Batch, where each operation is exactly one transaction.
 *
 * @param requested - Whether the caller asked for the extra step.
 * @param instead - What to queue in its place, for the error message.
 * @throws {@link IntentValidationError} if the step was asked for.
 */
export function assertNoExtraStepInBatch(
  requested: boolean | undefined,
  instead: string,
): void {
  if (requested ?? false) {
    throw new IntentValidationError(
      'An operation in a Batch is a single transaction, so it cannot run ' +
        `another one first. ${instead}`,
    )
  }
}

/**
 * Build the transaction of one confidential operation against the ledger as
 * it is now. The proof-carrying ones come back with `Sequence` already set.
 *
 * @param ledger - The ledger connection to read state through.
 * @param operation - The operation.
 * @returns The unsigned transaction.
 */
async function buildOperation(
  ledger: LedgerPort,
  operation: ConfidentialBatchOperation,
): Promise<SubmittableTransaction> {
  switch (operation.operation) {
    case 'convert':
      return buildConvert(ledger, operation)
    case 'send':
      return buildSend(ledger, operation)
    case 'convertBack':
      return buildConvertBack(ledger, operation)
    case 'clawback':
      return buildClawback(ledger, operation)
    case 'mergeInbox':
    default:
      // A merge carries no proof, so there is nothing to derive.
      return {
        TransactionType: 'ConfidentialMPTMergeInbox',
        Account: operation.account,
        MPTokenIssuanceID: operation.mptIssuanceID,
      }
  }
}

/**
 * Carry out one confidential operation: build its transaction and submit it,
 * or, inside a `batch.submit` callback, queue it for the Batch to build.
 *
 * @param host - The client the operation runs against.
 * @param queued - The operation, its account and the caller's options.
 * @returns The result, with the transaction when one was submitted.
 */
export async function submitConfidential(
  host: SubmissionHost,
  queued: QueuedConfidentialOperation,
): Promise<ConfidentialOutcome> {
  if (host.captureConfidential !== undefined) {
    return { result: host.captureConfidential(queued) }
  }
  const transaction = await buildOperation(host.ledger, queued.operation)
  const result = await submitTransaction(host, {
    ...queued.options,
    transaction,
    account: queued.account,
  })
  return { result, transaction }
}

/**
 * The options a confidential operation passes on to its submission. `fee` and
 * `dryRun` go through so the signer refuses the ones it cannot honour, as it
 * does for any other write, instead of the operation dropping them.
 *
 * @param options - The caller's per-call options.
 * @returns The options to submit with.
 */
export function submitOptions(
  options: ConfidentialSubmitOptions | undefined,
): ConfidentialSubmitOptions {
  return {
    fee: options?.fee,
    dryRun: options?.dryRun,
    idempotencyKey: options?.idempotencyKey,
  }
}

/**
 * The options for a step an operation runs besides its own transaction: a
 * merge or lock ahead of it, or the key registration after an issuance. The
 * step is a submission of its own, so it takes the caller's `fee` and
 * `dryRun` and not the idempotency key, which names the operation itself.
 *
 * @param options - The caller's per-call options.
 * @returns The options to submit the extra step with.
 */
export function extraStepOptions(
  options: ConfidentialSubmitOptions | undefined,
): ConfidentialSubmitOptions {
  return { fee: options?.fee, dryRun: options?.dryRun }
}
