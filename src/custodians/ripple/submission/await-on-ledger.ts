import type { TxResponse } from 'xrpl'

import type { OnChainResult, SubmissionContext } from '../../../domain/index.js'
import { IntentPendingError } from '../../../errors.js'
import {
  assertOnLedgerSuccess,
  isValidatedOnLedger,
} from '../../on-ledger-result.js'
import type { RippleCustodyState } from '../construction.js'

import { pollIntentUntilExecuted } from './intent-polling.js'
import { pollTransactionOnChain } from './transaction-polling.js'

/** Inputs for {@link awaitIntentOnLedger}. */
export interface AwaitOnLedgerOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The intent Custody accepted. */
  readonly intentId: string

  /** The submission context. */
  readonly ctx: SubmissionContext

  /**
   * Whether the order is a Batch, whose outcome is read from its inner
   * transactions on the ledger and not from Custody's failure tag.
   */
  readonly isBatch?: boolean
}

/**
 * Drive an accepted transaction-order intent to a successful on-ledger
 * transaction: wait for the intent to execute, for Custody to report the
 * transaction on-chain, and for the ledger to confirm `tesSUCCESS`.
 *
 * @param options - The state, the intent, the context and whether it is a Batch.
 * @returns The executed intent, the on-chain outcome, and the validated
 * transaction as the ledger returned it.
 * @throws {@link IntentPendingError} if the transaction is not confirmed in
 * time.
 * @throws {@link XrpldSubmitError} if it landed with a non-success result.
 */
export async function awaitIntentOnLedger(
  options: AwaitOnLedgerOptions,
): Promise<{ executed: unknown; onChain: OnChainResult; landed: TxResponse }> {
  const { state, intentId, ctx } = options
  const pollArgs = {
    client: state.client,
    domainId: state.domainId,
    intentId,
    timeoutMs: ctx.timeoutMs ?? state.defaultTimeoutMs,
  }
  // The intent reaching `Executed` only means Custody submitted the XRPL
  // transaction — a separate, on-chain layer decides whether it actually
  // applied. Stopping here reported a `tec` (on-ledger, fee burned, intent
  // *not* achieved) as success, so drive on to the on-chain outcome.
  const executed = await pollIntentUntilExecuted(pollArgs)
  const onChain = await pollTransactionOnChain({
    ...pollArgs,
    isValidatedOnLedger: async (txHash) =>
      isValidatedOnLedger(ctx.ledger, txHash),
    outcomeReadFromLedger: options.isBatch ?? false,
  })
  // `undefined` is the indeterminate outcome: the transaction never reached a
  // terminal ledger state within the budget. It may yet confirm, so surface it
  // as pending rather than success — a retry must re-drive the same intent.
  if (onChain === undefined) {
    throw new IntentPendingError(intentId, 'ripple-custody', 'Executed')
  }
  // Custody exposes no raw engine result, so confirm `tesSUCCESS` straight off
  // the ledger by hash. A `tec` on-ledger transaction throws here.
  const landed = await assertOnLedgerSuccess({
    ledger: ctx.ledger,
    txHash: onChain.txHash,
    custodian: 'ripple-custody',
    intentId,
  })
  return { executed, onChain, landed }
}
