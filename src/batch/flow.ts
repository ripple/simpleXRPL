import { combineBatchSigners, decode, hashes } from 'xrpl'
import type { Batch as BatchTransaction, BatchSigner, Transaction } from 'xrpl'

import type {
  Account,
  PartyRefs,
  SubmissionContext,
  SubmissionResult,
} from '../domain/index.js'
import {
  BatchFailedError,
  IntentValidationError,
  SignerCapabilityError,
} from '../errors.js'
import { uuidV7 } from '../ids/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { withIntent } from '../pipeline/index.js'
import { validateProtocol } from '../pipeline/pipeline.js'
import { assertBudgetsCoverBatch } from '../sponsorship/batch-inner.js'

import {
  assertOperationCount,
  autofillBatch,
  buildBatch,
  builtHere,
  isPlainInner,
  requiredBatchSigners,
  toInnerTransaction,
} from './assemble.js'
import type { BatchInner } from './assemble.js'
import type { CollectedInners } from './collect.js'
import { assertLandedBatchMatches } from './landed-match.js'
import {
  deriveBatchStatus,
  readLandedBatch,
  resolveBatchSteps,
} from './results.js'
import { describeForSigner } from './signer-built.js'
import type { BatchMode, BatchOutcome, BatchStep } from './types.js'

/** The signer kinds that sign a Batch the SDK assembles for them. */
const SUBMITTER_KINDS: ReadonlySet<string> = new Set(['local', 'external'])

/**
 * Narrow a transaction to a Batch.
 *
 * @param transaction - The transaction to check.
 * @returns The same transaction, typed as a Batch.
 * @throws {@link IntentValidationError} if it is not one.
 */
function asBatch(transaction: Transaction): BatchTransaction {
  if (transaction.TransactionType !== 'Batch') {
    throw new IntentValidationError(
      `Expected a Batch transaction, got ${transaction.TransactionType}.`,
    )
  }
  return transaction
}

/**
 * Check that every account involved is held by a signer that can play its
 * part, before anything is signed.
 *
 * @param submitter - The account submitting the Batch.
 * @param cosigners - The other accounts with a transaction in it.
 * @throws {@link SignerCapabilityError} naming the account that cannot.
 */
function assertSignersCanBatch(
  submitter: Account,
  cosigners: readonly Account[],
): void {
  if (
    !SUBMITTER_KINDS.has(submitter.signer.kind) &&
    submitter.signer.submitBatch === undefined
  ) {
    throw new SignerCapabilityError(
      `A ${submitter.signer.kind} account cannot submit a Batch yet. ` +
        'Submit it from an account held by a local, external or Ripple ' +
        'Custody signer.',
    )
  }
  for (const cosigner of cosigners) {
    if (cosigner.signer.signBatch === undefined) {
      throw new SignerCapabilityError(
        `${cosigner.address} must sign this Batch (it has a transaction in ` +
          `it, or sponsors one), but its signer (${cosigner.signer.kind}) ` +
          'cannot co-sign a Batch yet.',
      )
    }
  }
}

/**
 * Collect every co-signer's signature and attach them to the Batch in the
 * order the ledger requires.
 *
 * @param batch - The autofilled Batch.
 * @param cosigners - The accounts that must co-sign it.
 * @returns The Batch carrying its `BatchSigners`, ready for the submitter.
 */
async function cosign(
  batch: BatchTransaction,
  cosigners: readonly Account[],
): Promise<BatchTransaction> {
  const signatures: BatchSigner[] = []
  for (const account of cosigners) {
    // eslint-disable-next-line no-await-in-loop -- one at a time: a refusal stops the rest being asked
    const signature = await account.signer.signBatch?.({ batch, account })
    if (signature === undefined) {
      throw new SignerCapabilityError(
        `${account.address}'s signer cannot co-sign a Batch.`,
      )
    }
    signatures.push(signature)
  }
  // The client library owns the signer ordering (and re-checks that every
  // signature covers the same Batch); it hands back the encoded transaction.
  const combined = combineBatchSigners(
    signatures.map((signature) => ({ ...batch, BatchSigners: [signature] })),
  )
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- untyped codec output, validated below
  const decoded = decode(combined) as unknown as Transaction
  validateProtocol(decoded)
  return asBatch(decoded)
}

/**
 * The ledger index a submission was validated in, when the result has one.
 *
 * @param result - The outer Batch's submission result.
 * @returns The ledger index, or `undefined`.
 */
function ledgerIndexOf(result: SubmissionResult): number | undefined {
  if (result.source !== 'xrpld') {
    return undefined
  }
  const ledgerIndex: unknown = Reflect.get(
    result.response.result,
    'ledger_index',
  )
  return typeof ledgerIndex === 'number' ? ledgerIndex : undefined
}

/** A Batch that is assembled and autofilled, but not yet signed. */
interface AssembledBatch {
  /** The autofilled outer Batch. */
  readonly batch: BatchTransaction

  /** The inner transaction hashes, index-aligned with the operations. */
  readonly innerHashes: readonly string[]
}

/** Everything known about a Batch before it is assembled or handed over. */
interface PreparedBatch {
  /** The Batch mode. */
  readonly mode: BatchMode

  /** The operations, in order. */
  readonly inners: readonly BatchInner[]

  /**
   * The custodian references behind each operation's addresses, index-aligned
   * with `inners`. Used only by a signer that builds the Batch itself.
   */
  readonly partyRefs: ReadonlyArray<PartyRefs | undefined>

  /** The accounts, other than the submitter, that must co-sign. */
  readonly cosigners: readonly Account[]

  /** The submission context; `context.account` is the submitter. */
  readonly context: SubmissionContext
}

/** A Batch that has been validated, with its inner results read back. */
interface SubmittedBatch {
  /** The outer transaction's result. */
  readonly result: SubmissionResult

  /** One step per inner transaction, in order. */
  readonly steps: readonly BatchStep[]
}

/**
 * Assemble, co-sign and submit the Batch here: the path for a submitter
 * whose signer signs a transaction the SDK built.
 *
 * @param host - The client the Batch is submitted through.
 * @param prepared - The mode, inner transactions, co-signers and context.
 * @returns The outer result and one step per inner transaction.
 */
async function submitAssembled(
  host: SubmissionHost,
  prepared: PreparedBatch,
): Promise<SubmittedBatch> {
  const { cosigners, context } = prepared
  const submitter = context.account
  const { batch, innerHashes } = await assemble(host, prepared)
  const signed = cosigners.length === 0 ? batch : await cosign(batch, cosigners)
  const result = await submitter.signer.submitAndWait(signed, context)
  const steps = await resolveBatchSteps({
    ledger: host.ledger,
    batch,
    hashes: innerHashes,
    txHash: result.txHash,
    ledgerIndex: ledgerIndexOf(result),
  })
  return { result, steps }
}

/**
 * Hand the Batch to a signer that builds and submits it itself, then read
 * what the ledger recorded: that backend picks the inner sequence numbers,
 * so the inner hashes are not known before the Batch is validated.
 *
 * @param host - The client the Batch is submitted through.
 * @param prepared - The mode, inner transactions, co-signers and context.
 * @returns The outer result and one step per inner transaction.
 * @throws {@link BatchOutcomeUnknownError} if the validated Batch cannot be
 * read back.
 * @throws {@link BatchMismatchError} if the Batch on the ledger is not the
 * one described.
 */
async function submitThroughSigner(
  host: SubmissionHost,
  prepared: PreparedBatch,
): Promise<SubmittedBatch> {
  const { mode, inners, partyRefs, cosigners, context } = prepared
  const submitter = context.account
  // That backend builds every inner transaction itself. A confidential one
  // it can build only for an account whose confidential key it holds.
  const { transactions, operations } = describeForSigner(inners, {
    submitter,
    resolveAccount: (address) => host.resolveAccount(address),
  })
  const batch = buildBatch(mode, submitter.address, transactions)
  validateProtocol(batch)
  const result = await submitter.signer.submitBatch?.({
    batch,
    operations,
    cosigners,
    context,
    partyRefs,
  })
  if (result === undefined) {
    throw new SignerCapabilityError(
      `${submitter.address}'s signer cannot submit a Batch.`,
    )
  }
  const landed = await readLandedBatch({
    ledger: host.ledger,
    txHash: result.txHash,
  })
  // The signer reported a hash; make sure the Batch behind it is this one
  // before its results are presented as the outcome of these operations.
  assertLandedBatchMatches({ batch, operations }, landed.batch, result.txHash)
  const steps = await resolveBatchSteps({
    ledger: host.ledger,
    batch: landed.batch,
    hashes: landed.hashes,
    txHash: result.txHash,
    ledgerIndex: landed.ledgerIndex,
  })
  return { result, steps }
}

/**
 * Turn the inner transactions into an autofilled Batch. Nothing is signed
 * here.
 *
 * @param host - The client the Batch is submitted through.
 * @param prepared - The mode, inner transactions, co-signers and context.
 * @returns The autofilled Batch and its inner hashes.
 */
async function assemble(
  host: SubmissionHost,
  prepared: PreparedBatch,
): Promise<AssembledBatch> {
  const { mode, inners, cosigners, context } = prepared
  // Autofill assigns every inner sequence and prices the outer fee, which
  // must cover one extra signature per co-signer. Co-signatures cover the
  // result, so nothing may change after this point.
  const batch = asBatch(
    await autofillBatch(host.ledger, {
      mode,
      account: context.account.address,
      inners,
      signersCount: cosigners.length,
    }),
  )
  validateProtocol(batch)
  // Inner hashes are fixed before submission: they are how each inner
  // transaction is found on the ledger afterwards.
  const innerHashes = batch.RawTransactions.map((raw) =>
    hashes.hashSignedTx(raw.RawTransaction),
  )
  return { batch, innerHashes }
}

/** A Batch whose operations are collected, ready to be submitted. */
export interface CollectedBatch {
  /** The Batch mode. */
  readonly mode: BatchMode

  /** The operations, and the custodian references behind them. */
  readonly collected: CollectedInners

  /** The submission context; `context.account` is the submitter. */
  readonly context: SubmissionContext
}

/**
 * Submit a Batch whose operations are collected: find its co-signers, check
 * every account can play its part, submit it the way the submitter's signer
 * takes it, and read the outcome.
 *
 * @param host - The client the Batch is submitted through.
 * @param batch - The mode, the operations and the submission context.
 * @returns The outer transaction's result, with the Batch outcome as `intent`.
 * @throws {@link SignerCapabilityError} if an involved account's signer
 * cannot submit or co-sign a Batch.
 * @throws {@link BatchFailedError} if no inner transaction succeeded.
 */
export async function submitCollected(
  host: SubmissionHost,
  batch: CollectedBatch,
): Promise<SubmissionResult<BatchOutcome>> {
  const { mode, collected, context } = batch
  const submitter = context.account
  // Only an all-or-nothing Batch applies every operation: in the other modes
  // some may not apply, so each operation's own check is the right one.
  if (mode === 'allOrNothing') {
    await assertBudgetsCoverBatch(host, collected.inners.filter(isPlainInner))
  }
  if (submitter.signer.submitBatch === undefined) {
    // Refused before any co-signer is looked at: a Batch assembled here
    // cannot hold an operation only an account's signer can build.
    builtHere(collected.inners)
  }
  const cosigners = requiredBatchSigners(
    submitter.address,
    collected.inners,
  ).map((address) => host.resolveAccount(address))
  assertSignersCanBatch(submitter, cosigners)
  const prepared: PreparedBatch = { mode, ...collected, cosigners, context }
  const { result, steps } =
    submitter.signer.submitBatch === undefined
      ? await submitAssembled(host, prepared)
      : await submitThroughSigner(host, prepared)

  const outcome = { mode, status: deriveBatchStatus(mode, steps), steps }
  if (outcome.status === 'failed') {
    throw new BatchFailedError(outcome, result.txHash)
  }
  return withIntent(
    { ...result, idempotencyKey: context.idempotencyKey },
    outcome,
  )
}

/**
 * Submit transactions the SDK built itself as one Batch, for an operation
 * that needs several to land together. Not part of the public API.
 *
 * @param host - The client the Batch is submitted through.
 * @param request - The mode, the transactions and the submission context.
 * @param request.mode - The Batch mode.
 * @param request.transactions - The transactions, in order.
 * @param request.context - The submission context; `context.account` is the
 * submitter.
 * @returns The outer transaction's result, with the Batch outcome as `intent`.
 * @throws {@link SignerCapabilityError} if an involved account's signer
 * cannot submit or co-sign a Batch.
 * @throws {@link BatchFailedError} if no inner transaction succeeded.
 */
export async function submitBuiltBatch(
  host: SubmissionHost,
  request: {
    mode: BatchMode
    transactions: readonly Transaction[]
    context: SubmissionContext
  },
): Promise<SubmissionResult<BatchOutcome>> {
  assertOperationCount(request.transactions.length)
  return submitCollected(host, {
    mode: request.mode,
    collected: {
      inners: request.transactions.map(toInnerTransaction),
      partyRefs: request.transactions.map(() => undefined),
    },
    context: {
      ...request.context,
      idempotencyKey: request.context.idempotencyKey ?? uuidV7(),
    },
  })
}
