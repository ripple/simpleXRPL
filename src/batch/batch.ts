import type { SubmissionResult } from '../domain/index.js'
import { uuidV7 } from '../ids/index.js'
import type { SubmissionHost } from '../pipeline/index.js'

import { assertBatchMode } from './assemble.js'
import { captureBatch } from './capture.js'
import { collectInners } from './collect.js'
import { submitCollected } from './flow.js'
import { retrieveBatch } from './reads.js'
import type {
  BatchBuilder,
  BatchMode,
  BatchOperation,
  BatchOutcome,
  BatchRetrieveParams,
  BatchRetrieveResult,
  BatchSubmitOptions,
} from './types.js'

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
    const collected = await collectInners(
      await build(capture.builder),
      capture,
      submitter,
    )
    return submitCollected(this.host, {
      mode,
      collected,
      context: {
        account: submitter,
        ledger: this.host.ledger,
        idempotencyKey: options?.idempotencyKey ?? uuidV7(),
      },
    })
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
}
