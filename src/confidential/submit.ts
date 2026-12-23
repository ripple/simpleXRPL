import type {
  ConfidentialBatchOperation,
  ConfidentialKeypair,
  Transaction,
} from 'xrpl'

import type {
  ConfidentialOperation,
  SubmissionResult,
} from '../domain/index.js'
import {
  ConfidentialKeyError,
  IntentValidationError,
  SignerCapabilityError,
} from '../errors.js'
import { uuidV7 } from '../ids/index.js'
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
import { assertSignerCarriesInBatch, signerHoldsKey } from './guards.js'
import {
  extraStepSponsor,
  refuseSponsorInBatch,
  resolveConfidentialSponsor,
} from './sponsor.js'

/** What became of a confidential operation handed to {@link submitConfidential}. */
export interface ConfidentialOutcome {
  /** The submission result, or a placeholder when the operation was queued. */
  readonly result: SubmissionResult

  /**
   * The transaction that was built and submitted: by this client, or by the
   * account's signer when it holds the key, in which case this is what the
   * ledger recorded. `undefined` when the operation was queued for a Batch,
   * where it is built later.
   */
  readonly transaction?: Transaction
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
 * Attach the key that proves an operation, giving the transaction builders'
 * input. A merge carries no proof and needs no key.
 *
 * @param operation - The operation.
 * @param keypair - The account's confidential key, if this client holds it.
 * @returns The operation with its key.
 * @throws {@link ConfidentialKeyError} if a key is needed and none was given.
 */
export function withKeypair(
  operation: ConfidentialOperation,
  keypair: ConfidentialKeypair | undefined,
): ConfidentialBatchOperation {
  if (operation.operation === 'mergeInbox') {
    return operation
  }
  if (keypair === undefined) {
    throw new ConfidentialKeyError(
      `No confidential key is bound on this client for ${operation.account}.`,
    )
  }
  switch (operation.operation) {
    case 'convert':
      return { ...operation, holderKeypair: keypair }
    case 'convertBack':
      return { ...operation, holderKeypair: keypair }
    case 'send':
      return { ...operation, senderKeypair: keypair }
    case 'clawback':
    default:
      return { ...operation, issuerKeypair: keypair }
  }
}

/**
 * Build the transaction of one confidential operation against the ledger as
 * it is now. The proof-carrying ones come back with `Sequence` already set.
 *
 * @param ledger - The ledger connection to read state through.
 * @param operation - The operation, with the key that proves it.
 * @returns The unsigned transaction.
 */
async function buildOperation(
  ledger: LedgerPort,
  operation: ConfidentialBatchOperation,
): Promise<Transaction> {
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
 * Hand a confidential operation to the signer that holds the account's
 * confidential key, which builds, signs and submits the transaction.
 *
 * @param host - The client the operation runs against.
 * @param queued - The operation, its account and the caller's options.
 * @returns The result, with the transaction as the ledger recorded it.
 * @throws {@link SignerCapabilityError} if the signer cannot do that.
 */
async function submitThroughSigner(
  host: SubmissionHost,
  queued: QueuedConfidentialOperation,
): Promise<ConfidentialOutcome> {
  const { account, operation, options } = queued
  if (account.signer.submitConfidential === undefined) {
    throw new SignerCapabilityError(
      `${account.address}'s signer cannot carry out confidential operations.`,
    )
  }
  const sponsor = await resolveConfidentialSponsor(host, queued)
  const idempotencyKey = options?.idempotencyKey ?? uuidV7()
  const submission = await account.signer.submitConfidential({
    operation,
    context: {
      account,
      ledger: host.ledger,
      fee: options?.fee,
      dryRun: options?.dryRun,
      idempotencyKey,
    },
    ...(sponsor === undefined ? {} : { sponsorship: sponsor.sponsorship }),
  })
  return {
    result: {
      ...submission.result,
      idempotencyKey,
      ...(sponsor === undefined ? {} : { sponsorship: sponsor.summary }),
    },
    transaction: submission.transaction,
  }
}

/**
 * Carry out one confidential operation: build its transaction and submit it,
 * or hand it to the signer when that holds the account's confidential key.
 * Inside a `batch.submit` callback the operation is queued for the Batch to
 * build instead.
 *
 * @param host - The client the operation runs against.
 * @param queued - The operation, its account and the caller's options.
 * @returns The result, with the transaction when one was submitted.
 * @throws {@link SignerCapabilityError} for an operation queued for a Batch
 *   whose account's signer holds the key and has no check for what it can
 *   carry inside one.
 * @throws Whatever the account's signer refuses the operation with, when it
 *   holds the key and cannot carry the operation inside a Batch.
 */
export async function submitConfidential(
  host: SubmissionHost,
  queued: QueuedConfidentialOperation,
): Promise<ConfidentialOutcome> {
  const custodial = signerHoldsKey(queued.account)
  if (host.captureConfidential !== undefined) {
    refuseSponsorInBatch(queued.options?.sponsor, queued.operation)
    // A signer that holds the key says here, as the operation is queued,
    // whether it can carry it inside a Batch at all.
    assertSignerCarriesInBatch(queued.account, queued.operation)
    return { result: host.captureConfidential(queued) }
  }
  if (custodial) {
    return submitThroughSigner(host, queued)
  }
  const transaction = await buildOperation(
    host.ledger,
    withKeypair(queued.operation, queued.keypair),
  )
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
 * does for any other write, instead of the operation dropping them; `sponsor`
 * has another account pay the fee.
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
    sponsor: options?.sponsor,
  }
}

/**
 * The options for a step an operation runs besides its own transaction: a
 * merge or lock ahead of it, or the key registration after an issuance. The
 * step is a submission of its own, so it takes the caller's `fee` and
 * `dryRun` and not the idempotency key, which names the operation itself. A
 * sponsor that pays the operation's fee pays the step's too.
 *
 * @param options - The caller's per-call options.
 * @returns The options to submit the extra step with.
 */
export function extraStepOptions(
  options: ConfidentialSubmitOptions | undefined,
): ConfidentialSubmitOptions {
  return {
    fee: options?.fee,
    dryRun: options?.dryRun,
    sponsor: extraStepSponsor(options?.sponsor),
  }
}
