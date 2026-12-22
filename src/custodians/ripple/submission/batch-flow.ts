import { randomUUID } from 'node:crypto'

import type { Batch, Transaction } from 'xrpl'

import type { BatchSubmitRequest } from '../../../domain/index.js'
import {
  CustodyApiError,
  DryRunFailedError,
  IntentValidationError,
  SignerCapabilityError,
} from '../../../errors.js'
import type { components } from '../../../generated/custody.js'
import { uuidV7 } from '../../../ids/index.js'
import type { LedgerPort } from '../../../ports/index.js'
import type { RippleCustodyState } from '../construction.js'
import {
  batchCustomProperties,
  buildBatchOperation,
  toBatchInnerOperation,
} from '../mapping/batch.js'
import { transactionOrderPayload } from '../mapping/envelope.js'
import { toFeeStrategy } from '../mapping/fee-strategy.js'
import {
  buildEnvelopeRequest,
  buildProposeEnvelope,
} from '../mapping/propose-envelope.js'
import { assertSponsoredEntriesSupported } from '../mapping/sponsorship.js'

import {
  assertCosignersCanSign,
  collectCosignature,
  sortedByAccountId,
  toCustodyBatchSigner,
  verifyBatchSigningData,
} from './batch-cosign.js'
import { describeDryRunFailure, maybeDryRun, postDryRun } from './dry-run.js'
import { fetchIntent } from './intent-polling.js'

type BatchOperation = components['schemas']['Core_XrplOperation_Batch']
type BatchSigningData = components['schemas']['Core_ApiBatchSigningData']
type StringsMap = components['schemas']['Core_StringsMap']

/** HTTP status for an intent that does not exist. */
const HTTP_NOT_FOUND = 404

/** HTTP status Custody returns when an intent with the posted id already exists. */
const HTTP_CONFLICT = 409

/** Inputs for {@link proposeBatchIntent}. */
export interface ProposeBatchOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The Batch, its co-signers and the submission context. */
  readonly request: BatchSubmitRequest

  /** The Custody account UUID of the submitting account. */
  readonly accountId: string
}

/** What a Batch transaction order is built from, besides its operation. */
interface OrderContext extends ProposeBatchOptions {
  /** The intent id: the caller's idempotency key. */
  readonly intentId: string

  /** The summary approvers see. */
  readonly customProperties: StringsMap
}

/**
 * Narrow an autofilled transaction back to a Batch.
 *
 * @param transaction - What autofill returned.
 * @returns The same transaction, typed as a Batch.
 * @throws {@link IntentValidationError} if it is not one.
 */
function asBatch(transaction: Transaction): Batch {
  if (transaction.TransactionType !== 'Batch') {
    throw new IntentValidationError(
      `Expected a Batch transaction, got ${transaction.TransactionType}.`,
    )
  }
  return transaction
}

/**
 * Wrap a Batch operation in the transaction-order payload both the dry-run and
 * the proposal carry.
 *
 * @param order - The account, intent id, fee and summary.
 * @param operation - The Batch operation.
 * @returns The `v0_CreateTransactionOrder` payload.
 */
function orderPayload(
  order: OrderContext,
  operation: BatchOperation,
): ReturnType<typeof transactionOrderPayload> {
  const { state, request, accountId } = order
  const { feeStrategy, maximumFee } = toFeeStrategy(
    request.context.fee ?? state.defaultFee,
  )
  return transactionOrderPayload({
    accountId,
    ledgerId: request.context.account.ledgerId,
    id: order.intentId,
    operation,
    feeStrategy,
    maximumFee,
    customProperties: order.customProperties,
  })
}

/**
 * Whether Custody already holds an intent with this id: a re-drive of a Batch
 * whose first attempt got as far as being proposed.
 *
 * @param state - The custodian's construction state.
 * @param intentId - The intent id to look for.
 * @returns `true` if the intent exists.
 */
async function intentExists(
  state: RippleCustodyState,
  intentId: string,
): Promise<boolean> {
  try {
    await fetchIntent(state.client, state.domainId, intentId)
    return true
  } catch (error) {
    if (error instanceof CustodyApiError && error.status === HTTP_NOT_FOUND) {
      return false
    }
    throw error
  }
}

/**
 * Dry-run a Batch that carries no co-signatures yet, to learn what each
 * co-signer must sign. A dry-run creates nothing in Custody.
 *
 * @param order - The account, intent id, fee and summary.
 * @param operation - The Batch operation, without co-signatures.
 * @returns Custody's signing data for the Batch.
 * @throws {@link DryRunFailedError} if Custody refuses the Batch.
 * @throws {@link SignerCapabilityError} if the dry-run returns no signing data.
 */
async function dryRunForSigningData(
  order: OrderContext,
  operation: BatchOperation,
): Promise<BatchSigningData> {
  const { state } = order
  const response = await postDryRun(
    state.client,
    buildEnvelopeRequest({
      domainId: state.domainId,
      authorUserId: state.authorUserId,
      payload: orderPayload(order, operation),
      overrides: {
        id: randomUUID(),
        customProperties: order.customProperties,
      },
    }),
  )
  if (!response.success) {
    throw new DryRunFailedError(describeDryRunFailure(response), response)
  }
  const signingData =
    response.type === 'v0_CreateTransactionOrder' &&
    response.estimate.type === 'XRPL'
      ? response.estimate.batchSigningData
      : undefined
  if (signingData === undefined) {
    throw new SignerCapabilityError(
      'Ripple Custody returned no signing data for this Batch, so its ' +
        'co-signers cannot sign it. This instance may not support ' +
        'multi-account Batches.',
    )
  }
  return signingData
}

/** How many ledgers a co-signed Batch stays submittable for; autofill's own margin. */
const EXPIRY_LEDGERS = 20

/**
 * The last ledger a Batch proposed now may land in.
 *
 * @param ledger - The ledger connection.
 * @returns The current ledger index plus the usual margin, or `undefined`
 * (keeping the autofilled expiry) when the ledger does not say.
 */
async function freshExpiry(ledger: LedgerPort): Promise<number | undefined> {
  try {
    const response = await ledger.request<{
      result?: { ledger_current_index?: unknown }
    }>({ command: 'ledger_current' })
    const current = response.result?.ledger_current_index
    return typeof current === 'number' ? current + EXPIRY_LEDGERS : undefined
  } catch {
    return undefined
  }
}

/**
 * Build the operation for a Batch other accounts have transactions in: fix
 * every sequence number, have Custody say what each co-signer must sign, check
 * that against the Batch as described, and only then collect the signatures.
 *
 * @param order - The request, intent id and summary.
 * @returns The Batch operation, carrying every co-signature.
 * @throws {@link BatchSigningMismatchError} if Custody's signing payloads are
 * not the ones this Batch implies; nothing is signed in that case.
 */
async function cosignedOperation(order: OrderContext): Promise<BatchOperation> {
  const { batch, context } = order.request
  // The ledger requires co-signatures in ascending account order.
  const cosigners = sortedByAccountId(order.request.cosigners)
  assertCosignersCanSign(cosigners)
  // Co-signatures cover the outer sequence and every inner transaction's
  // hash, so all sequence numbers are fixed here and stated explicitly;
  // Custody cannot be left to assign any of them. Autofill fills its argument
  // in place, so it is given a copy: the caller's Batch stays as described.
  const filled = asBatch(
    await context.ledger.autofill(structuredClone(batch), cosigners.length),
  )
  const signingData = await dryRunForSigningData(
    order,
    buildBatchOperation({
      batch: filled,
      sequencing: 'explicit',
      partyRefs: order.request.partyRefs,
    }),
  )
  const signers = verifyBatchSigningData(filled, cosigners, signingData)

  const batchSigners: Array<components['schemas']['Core_BatchSigner']> = []
  for (const cosigner of cosigners) {
    const entry = signers.get(cosigner.address)
    // eslint-disable-next-line no-await-in-loop -- one at a time: a refusal stops the rest being asked
    const signature = await collectCosignature(filled, cosigner)
    if (entry === undefined) {
      throw new SignerCapabilityError(
        `${cosigner.address}'s signer cannot co-sign a Batch.`,
      )
    }
    batchSigners.push(toCustodyBatchSigner(signature, entry.participant))
  }
  return buildBatchOperation({
    batch: filled,
    sequencing: 'explicit',
    partyRefs: order.request.partyRefs,
    batchSigners,
    // Co-signing can take a while (each Custody co-signer is an approval), and
    // the expiry is not part of what was signed, so it is set afresh here.
    lastLedgerSequence: await freshExpiry(context.ledger),
  })
}

/**
 * Sign and post the Batch's intent. A `409 Conflict` means the idempotency key
 * already created the intent, which is the de-duplication working: it is
 * absorbed, and the caller goes on to wait for the existing intent.
 *
 * @param order - The request, intent id and summary.
 * @param operation - The final Batch operation.
 * @param dryRun - Whether to pre-flight it first when dry-run is enabled. A
 * co-signed Batch was already dry-run to get its signing payloads.
 */
async function postProposal(
  order: OrderContext,
  operation: BatchOperation,
  dryRun: boolean,
): Promise<void> {
  const { state, request } = order
  const payload = orderPayload(order, operation)
  if (dryRun) {
    await maybeDryRun({
      state,
      ctx: request.context,
      payload,
      customProperties: order.customProperties,
    })
  }
  const body = await buildProposeEnvelope(state.intentSigner, {
    domainId: state.domainId,
    authorUserId: state.authorUserId,
    payload,
    overrides: {
      id: order.intentId,
      customProperties: order.customProperties,
    },
  })
  try {
    await state.client.post('/v1/intents', body)
  } catch (error) {
    if (!(error instanceof CustodyApiError) || error.status !== HTTP_CONFLICT) {
      throw error
    }
  }
}

/**
 * Propose a Batch as one governed `v0_CreateTransactionOrder` intent.
 *
 * When every inner transaction belongs to the submitting account, Custody
 * assigns all the sequence numbers. As soon as another account has one, the
 * sequence numbers are fixed up front and that account's co-signature is
 * collected first (see {@link cosignedOperation}).
 *
 * The intent id is the caller's idempotency key. A key Custody already holds
 * resolves to the existing intent: nothing is co-signed or proposed again.
 *
 * @param options - The state, the request and the submitter's account id.
 * @returns The intent id Custody accepted (or already had).
 * @throws {@link UnsupportedInVersionError} if the instance has no Batch
 * operation.
 * @throws {@link SignerCapabilityError} if an inner transaction cannot be
 * carried in a Custody Batch.
 */
export async function proposeBatchIntent(
  options: ProposeBatchOptions,
): Promise<string> {
  const { state, request } = options
  const { batch, cosigners, context } = request
  state.versionGuard.assertNativeTransaction('Batch')

  const order: OrderContext = {
    ...options,
    intentId: context.idempotencyKey ?? uuidV7(),
    customProperties: batchCustomProperties(batch),
  }
  // Map every inner transaction first, so an unsupported one is refused
  // before anything is looked up, signed or sent.
  batch.RawTransactions.forEach((raw, index) => {
    toBatchInnerOperation(raw.RawTransaction, request.partyRefs?.[index])
  })
  assertSponsoredEntriesSupported(state.versionGuard, batch)

  let operation: BatchOperation
  if (cosigners.length === 0) {
    operation = buildBatchOperation({
      batch,
      sequencing: 'platform',
      partyRefs: request.partyRefs,
    })
  } else {
    if (await intentExists(state, order.intentId)) {
      return order.intentId
    }
    operation = await cosignedOperation(order)
  }
  await postProposal(order, operation, cosigners.length === 0)
  return order.intentId
}
