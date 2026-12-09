import { combineBatchSigners, decode, hashes } from 'xrpl'
import type { Batch as BatchTransaction, BatchSigner, Transaction } from 'xrpl'

import type {
  Account,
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

import {
  assertBatchMode,
  assertOperationCount,
  autofillBatch,
  buildBatch,
  plainInners,
  requiredBatchSigners,
  toBatchInner,
} from './assemble.js'
import type { BatchInner } from './assemble.js'
import { captureBatch } from './capture.js'
import type { BatchCapture } from './capture.js'
import { retrieveBatch } from './reads.js'
import {
  deriveBatchStatus,
  assertLandedBatchMatches,
  readLandedBatch,
  resolveBatchSteps,
} from './results.js'
import type {
  BatchBuilder,
  BatchMode,
  BatchOperation,
  BatchOutcome,
  BatchRetrieveParams,
  BatchRetrieveResult,
  BatchStep,
  BatchSubmitOptions,
} from './types.js'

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
        `${cosigner.address} has a transaction in this Batch, but its signer ` +
          `(${cosigner.signer.kind}) cannot co-sign a Batch yet.`,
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

/**
 * Redeem the operations a callback returned for what they captured, in
 * order: a built transaction each, or a confidential operation the Batch
 * builds when it is assembled.
 *
 * @param operations - What the caller's callback returned.
 * @param capture - The capture the callback's builder belongs to.
 * @returns The Batch's operations.
 * @throws {@link IntentValidationError} if there are too few or too many
 * operations, or one is invalid or not from this Batch's builder.
 */
async function collectInners(
  operations: readonly BatchOperation[],
  capture: BatchCapture,
): Promise<BatchInner[]> {
  if (!Array.isArray(operations)) {
    throw new IntentValidationError(
      'The Batch callback must return an array of operations.',
    )
  }
  assertOperationCount(operations.length)
  const inners: BatchInner[] = []
  for (const operation of operations) {
    // eslint-disable-next-line no-await-in-loop -- in order: the first invalid operation is the one reported
    inners.push(toBatchInner(await capture.take(operation)))
  }
  return inners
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
 * Batch: submit several operations as one XRPL transaction (XLS-56).
 *
 * A Batch is not tied to one asset. It takes operations from any vertical
 * (payments, token transfers, offers, account settings) and submits them as a
 * single transaction whose `mode` decides what happens if some of them fail.
 */
export class Batch {
  private readonly host: SubmissionHost

  /**
   * Construct the Batch helper.
   *
   * @param host - The client the Batch is submitted through.
   */
  public constructor(host: SubmissionHost) {
    this.host = host
  }

  /**
   * Build, sign and submit a Batch in one call.
   *
   * The callback receives a builder with the batchable write methods of every
   * vertical. Each takes the same parameters as the method on the client, but
   * queues its transaction instead of submitting it. The order of the returned
   * array is the order the ledger runs them in.
   *
   * ```ts
   * const result = await client.batch.submit('allOrNothing', (op) => [
   *   op.xrp.transfer({ to: alice, amount: '10' }),
   *   op.token.transfer({ to: bob, amount: units }),
   * ])
   * result.intent.steps // one entry per operation: hash, result, applied
   * ```
   *
   * An operation acts as the Batch's `from` account unless it sets its own
   * `from`. Every other account with an operation co-signs the Batch; the
   * `from` account submits it and pays the whole fee.
   *
   * A `from` account whose signer builds the Batch itself (Ripple Custody)
   * is handed the operations instead of a signed transaction: the Batch goes
   * through that backend as one governed intent, and the steps are read from
   * the transaction the ledger recorded.
   *
   * The outer Batch transaction succeeds even when inner transactions fail, so
   * read the outcome from `intent.status` and `intent.steps`. If no inner
   * transaction succeeds, this throws {@link BatchFailedError} instead.
   *
   * Preconditions a write method checks itself (for example, that a token has
   * no balance left before `token.destroy`) are checked against the ledger as
   * it is now, not as an earlier operation in the same Batch will leave it.
   *
   * @param mode - What happens when some operations fail; see {@link BatchMode}.
   * @param build - Returns the operations, built with the given builder.
   * @param options - The submitting account and idempotency key.
   * @returns The outer transaction's result, with the Batch outcome as `intent`.
   * @throws {@link IntentValidationError} if there are fewer than 2 or more
   * than 8 operations, or an operation is invalid.
   * @throws {@link SignerCapabilityError} if an involved account's signer
   * cannot submit or co-sign a Batch.
   * @throws {@link BatchFailedError} if no inner transaction succeeded.
   * @throws {@link BatchOutcomeUnknownError} if the Batch was submitted but its
   * inner results could not be read. Do not resubmit: check them by hash.
   */
  public async submit(
    mode: BatchMode,
    build: (
      builder: BatchBuilder,
    ) => readonly BatchOperation[] | Promise<readonly BatchOperation[]>,
    options?: BatchSubmitOptions,
  ): Promise<SubmissionResult<BatchOutcome>> {
    assertBatchMode(mode)
    const submitter = this.host.resolveAccount(options?.from)
    const capture = captureBatch(this.host, submitter)
    const inners = await collectInners(await build(capture.builder), capture)
    const cosigners = requiredBatchSigners(submitter.address, inners).map(
      (address) => this.host.resolveAccount(address),
    )
    assertSignersCanBatch(submitter, cosigners)
    const context: SubmissionContext = {
      account: submitter,
      ledger: this.host.ledger,
      idempotencyKey: options?.idempotencyKey ?? uuidV7(),
    }

    const prepared: PreparedBatch = { mode, inners, cosigners, context }
    const { result, steps } =
      submitter.signer.submitBatch === undefined
        ? await this.submitAssembled(prepared)
        : await this.submitThroughSigner(prepared)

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
   * Read a Batch back from the ledger by the hash of its outer transaction:
   * who submitted it, in which mode, and what happened to each inner
   * transaction. No signer required, and the Batch need not have been
   * submitted through this client.
   *
   * ```ts
   * const { data } = await client.batch.retrieve({ hash })
   * data?.status // 'success' | 'partial' | 'failed'
   * data?.inner // one entry per inner transaction: hash, result, applied
   * ```
   *
   * The outer transaction's own result is `tesSUCCESS` even when inner
   * transactions failed, so read the outcome from `status` and `inner`. An
   * inner transaction the mode left out is not on the ledger at all; it is
   * listed with the result `notApplied`.
   *
   * @param params - The outer transaction's hash.
   * @returns The Batch, or `data: undefined` if the server has no validated
   * transaction with that hash. A server that keeps only part of the ledger
   * history answers the same way for a Batch older than what it holds.
   * @throws {@link SimpleXRPLError} if `hash` is not a transaction hash, or
   * the transaction it names is not a Batch the SDK can read.
   * @throws {@link BatchOutcomeUnknownError} if the Batch was found but its
   * inner results could not be read.
   */
  public async retrieve(
    params: BatchRetrieveParams,
  ): Promise<BatchRetrieveResult> {
    return retrieveBatch(this.host, params)
  }

  /**
   * Assemble, co-sign and submit the Batch here: the path for a submitter
   * whose signer signs a transaction the SDK built.
   *
   * @param prepared - The mode, inner transactions, co-signers and context.
   * @returns The outer result and one step per inner transaction.
   */
  private async submitAssembled(
    prepared: PreparedBatch,
  ): Promise<SubmittedBatch> {
    const { cosigners, context } = prepared
    const submitter = context.account
    const { batch, innerHashes } = await this.assemble(prepared)
    const signed =
      cosigners.length === 0 ? batch : await cosign(batch, cosigners)
    const result = await submitter.signer.submitAndWait(signed, context)
    const steps = await resolveBatchSteps({
      ledger: this.host.ledger,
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
   * @param prepared - The mode, inner transactions, co-signers and context.
   * @returns The outer result and one step per inner transaction.
   * @throws {@link BatchOutcomeUnknownError} if the validated Batch cannot be
   * read back.
   * @throws {@link BatchMismatchError} if the Batch on the ledger is not the
   * one described.
   */
  private async submitThroughSigner(
    prepared: PreparedBatch,
  ): Promise<SubmittedBatch> {
    const { mode, inners, cosigners, context } = prepared
    const submitter = context.account
    // That backend builds every inner transaction itself, which it cannot do
    // for a confidential one: those need the account's confidential key.
    const batch = buildBatch(mode, submitter.address, plainInners(inners))
    validateProtocol(batch)
    const result = await submitter.signer.submitBatch?.({
      batch,
      cosigners,
      context,
    })
    if (result === undefined) {
      throw new SignerCapabilityError(
        `${submitter.address}'s signer cannot submit a Batch.`,
      )
    }
    const landed = await readLandedBatch({
      ledger: this.host.ledger,
      txHash: result.txHash,
    })
    // The signer reported a hash; make sure the Batch behind it is this one
    // before its results are presented as the outcome of these operations.
    assertLandedBatchMatches(batch, landed.batch, result.txHash)
    const steps = await resolveBatchSteps({
      ledger: this.host.ledger,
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
   * @param prepared - The mode, inner transactions, co-signers and context.
   * @returns The autofilled Batch and its inner hashes.
   */
  private async assemble(prepared: PreparedBatch): Promise<AssembledBatch> {
    const { mode, inners, cosigners, context } = prepared
    // Autofill assigns every inner sequence and prices the outer fee, which
    // must cover one extra signature per co-signer. Co-signatures cover the
    // result, so nothing may change after this point.
    const batch = asBatch(
      await autofillBatch(this.host.ledger, {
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
}
