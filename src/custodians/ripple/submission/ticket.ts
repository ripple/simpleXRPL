import type { TxResponse } from 'xrpl'

import type { SubmissionContext } from '../../../domain/index.js'
import { SimpleXRPLError } from '../../../errors.js'
import { uuidV7 } from '../../../ids/index.js'
import { transactionOrderPayload } from '../mapping/envelope.js'
import type { TransactionOrderPayload } from '../mapping/envelope.js'
import { toFeeStrategy } from '../mapping/fee-strategy.js'

import { awaitIntentOnLedger } from './await-on-ledger.js'
import type { ConfidentialAccount } from './confidential-flow.js'
import { postTransactionOrder } from './transaction-order.js'

/**
 * The ticket a validated `TicketCreate` created, from its metadata.
 *
 * @param landed - The ledger's response for the transaction.
 * @returns The ticket's sequence number, or `undefined` if none is recorded.
 */
function createdTicket(landed: TxResponse): number | undefined {
  const { meta } = landed.result
  if (meta === undefined || typeof meta === 'string') {
    return undefined
  }
  for (const node of meta.AffectedNodes) {
    if (
      'CreatedNode' in node &&
      node.CreatedNode.LedgerEntryType === 'Ticket'
    ) {
      const sequence: unknown = node.CreatedNode.NewFields.TicketSequence
      if (typeof sequence === 'number') {
        return sequence
      }
    }
  }
  return undefined
}

/**
 * The transaction order that creates one ticket on an account.
 *
 * @param target - The account.
 * @param context - The submission context; its fee applies.
 * @returns The unsigned payload, its intent id and the approvers' summary.
 */
function ticketOrder(
  target: ConfidentialAccount,
  context: SubmissionContext,
): TransactionOrderPayload {
  const { state, account, accountId } = target
  const intentId = uuidV7()
  const customProperties = {
    transactionType: 'TicketCreate',
    account: account.address,
    purpose: 'A ticket for a confidential transfer inside a Batch',
  }
  const { feeStrategy, maximumFee } = toFeeStrategy(
    context.fee ?? state.defaultFee,
  )
  return {
    payload: transactionOrderPayload({
      accountId,
      ledgerId: account.ledgerId,
      id: intentId,
      operation: { type: 'TicketCreate', ticketCount: 1 },
      feeStrategy,
      maximumFee,
      customProperties,
    }),
    intentId,
    customProperties,
  }
}

/**
 * Create one ticket on a Custody account, as a governed `TicketCreate`
 * transaction order, and wait for the ledger to validate it. The ticket
 * holds the account's owner reserve until a transaction uses it.
 *
 * @param target - The account.
 * @param context - The submission context of the operation that needs the
 * ticket; its ledger, fee and timeout apply, not its idempotency key.
 * @returns The ticket's sequence number.
 * @throws {@link UnsupportedInVersionError} if the instance cannot create
 * tickets.
 * @throws {@link IntentPendingError} if the transaction is not confirmed in
 * time, most likely because it awaits an approval.
 * @throws {@link SimpleXRPLError} if the validated transaction records no
 * ticket.
 */
export async function createTicket(
  target: ConfidentialAccount,
  context: SubmissionContext,
): Promise<number> {
  const { state, account } = target
  state.versionGuard.assertNativeTransaction('TicketCreate')
  const order = ticketOrder(target, context)
  const ctx: SubmissionContext = {
    ...context,
    account,
    idempotencyKey: order.intentId,
  }
  await postTransactionOrder({ state, ctx, order })
  const { landed } = await awaitIntentOnLedger({
    state,
    intentId: order.intentId,
    ctx,
  })
  const ticket = createdTicket(landed)
  if (ticket === undefined) {
    throw new SimpleXRPLError(
      `Ripple Custody created a ticket for ${account.address}, but the ` +
        "validated transaction records none. Pass one of the account's " +
        'tickets as `ticketSequence`.',
    )
  }
  return ticket
}
