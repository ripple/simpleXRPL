import type { Transaction } from 'xrpl'

import type { SubmissionContext } from '../../../domain/index.js'
import { CustodyApiError } from '../../../errors.js'
import type { RippleCustodyState } from '../construction.js'
import { usesConfidentialFields } from '../mapping/confidential.js'
import { buildTransactionOrderPayload } from '../mapping/envelope.js'
import type { TransactionOrderPayload } from '../mapping/envelope.js'
import { buildProposeEnvelope } from '../mapping/propose-envelope.js'
import { assertNativeOrderSupported } from '../mapping/sponsorship.js'

import { maybeDryRun } from './dry-run.js'

/**
 * HTTP status Custody returns when an intent with the posted id already exists.
 * The intent id is the caller's idempotency key, so a 409 is the custodian's
 * de-duplication firing on a same-key re-drive — expected, not an error.
 */
const HTTP_CONFLICT = 409

/**
 * The operation whose presence marks a version as having the confidential
 * token features: its own operations, and the fields older operations gained
 * with them.
 */
const CONFIDENTIAL_MARKER_OPERATION = 'ConfidentialMPTConvert'

/** Inputs for {@link postTransactionOrder}. */
export interface PostTransactionOrderOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The submission context (carries the per-call `dryRun` override). */
  readonly ctx: SubmissionContext

  /** The unsigned payload, its intent id and the summary approvers see. */
  readonly order: TransactionOrderPayload
}

/**
 * Sign, optionally dry-run, and POST a `v0_CreateTransactionOrder` intent.
 *
 * The intent id is derived from the caller's idempotency key, so re-driving a
 * key the custodian has already accepted is safe: Custody answers the second
 * POST with `409 Conflict`, which this treats as "already submitted" and
 * absorbs, returning the existing intent id. The caller's wait/observe then
 * resolves that original intent rather than creating a duplicate — so a retry
 * with the same key can never double-apply. Any other error is re-thrown.
 *
 * @param options - The state, the context and the order.
 * @returns The client-generated intent id Custody accepted (or already had).
 * @throws {@link DryRunFailedError} if the pre-flight fails; nothing is
 * proposed then.
 */
export async function postTransactionOrder(
  options: PostTransactionOrderOptions,
): Promise<string> {
  const { state, ctx, order } = options
  const body = await buildProposeEnvelope(state.intentSigner, {
    domainId: state.domainId,
    authorUserId: state.authorUserId,
    payload: order.payload,
    overrides: {
      id: order.intentId,
      customProperties: order.customProperties,
    },
  })
  await maybeDryRun({
    state,
    ctx,
    payload: body.request.payload,
    customProperties: body.request.customProperties,
  })
  try {
    await state.client.post('/v1/intents', body)
  } catch (error) {
    // A 409 means this idempotency key already created an intent: the
    // de-duplication working as intended, not a failure. Absorb it and fall
    // through to return the existing intent id.
    if (!(error instanceof CustodyApiError) || error.status !== HTTP_CONFLICT) {
      throw error
    }
  }
  return body.request.id
}

/** Inputs for {@link postNativeTransaction}. */
export interface PostNativeTransactionOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The transaction to map and submit. */
  readonly tx: Transaction

  /** The submission context. */
  readonly ctx: SubmissionContext

  /** The Custody account UUID of the submitting account. */
  readonly accountId: string
}

/**
 * Map a transaction to Custody's native operation and post it as a
 * `v0_CreateTransactionOrder` intent (see {@link postTransactionOrder}).
 *
 * @param options - The state, the transaction, the context and the account.
 * @returns The client-generated intent id Custody accepted (or already had).
 * @throws {@link UnsupportedInVersionError} if the instance's Custody version
 * has no such operation, or would drop the transaction's confidential-token
 * settings.
 * @throws {@link SignerCapabilityError} if the transactor (or one of its
 * fields) has no native Custody representation.
 */
export async function postNativeTransaction(
  options: PostNativeTransactionOptions,
): Promise<string> {
  const { state, tx, ctx, accountId } = options
  assertNativeOrderSupported(state.versionGuard, tx)
  if (usesConfidentialFields(tx)) {
    // The operation is an old one, but these fields of it are as new as the
    // confidential operations: a version without those would drop them.
    state.versionGuard.assertXrplOperation(
      CONFIDENTIAL_MARKER_OPERATION,
      `the confidential settings of ${tx.TransactionType}`,
    )
  }
  const order = buildTransactionOrderPayload({
    accountId,
    ledgerId: ctx.account.ledgerId,
    transaction: tx,
    fee: ctx.fee ?? state.defaultFee,
    idempotencyKey: ctx.idempotencyKey,
    partyRefs: ctx.partyRefs,
  })
  return postTransactionOrder({
    state,
    ctx,
    order: state.versionGuard.knowsXrplOperation(CONFIDENTIAL_MARKER_OPERATION)
      ? withRequiredLists(order)
      : order,
  })
}

/**
 * Fill in the lists a version with the confidential operations requires on
 * an `MPTokenIssuanceSet`, even on one that only locks. Earlier versions do
 * not know the field, so it is sent only where it is required.
 *
 * @param order - The order, as mapped from the transaction.
 * @returns The order, with an empty `mutableFlags` list if it had none.
 */
function withRequiredLists(
  order: TransactionOrderPayload,
): TransactionOrderPayload {
  const { parameters } = order.payload
  if (
    parameters.type !== 'XRPL' ||
    parameters.operation?.type !== 'MPTokenIssuanceSet'
  ) {
    return order
  }
  const operation = {
    ...parameters.operation,
    mutableFlags: parameters.operation.mutableFlags ?? [],
  }
  return {
    ...order,
    payload: { ...order.payload, parameters: { ...parameters, operation } },
  }
}
