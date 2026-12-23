import type { Transaction, TxResponse } from 'xrpl'

import type {
  Account,
  ConfidentialOperation,
  ConfidentialPlacement,
  ConfidentialSubmission,
  ConfidentialSubmitRequest,
} from '../../../domain/index.js'
import { ConfidentialKeyError } from '../../../errors.js'
import { CUSTODY_ROUTES } from '../../../generated/custody-routes.js'
import { uuidV7 } from '../../../ids/index.js'
import type { PollSchedule } from '../../poll-schedule.js'
import { pollDelayMs, sleep } from '../../poll-schedule.js'
import type { CustodyApi } from '../api.js'
import type { RippleCustodyState } from '../construction.js'
import {
  assertBatchable,
  confidentialCustomProperties,
  confidentialOperationType,
  fromCustodyPublicKey,
  toConfidentialOperation,
} from '../mapping/confidential.js'
import { transactionOrderPayload } from '../mapping/envelope.js'
import type { TransactionOrderPayload } from '../mapping/envelope.js'
import { toFeeStrategy } from '../mapping/fee-strategy.js'
import {
  SPONSORSHIP_MARKER_OPERATION,
  sponsorParams,
} from '../mapping/sponsorship.js'

import { awaitIntentOnLedger } from './await-on-ledger.js'
import { pollIntentUntilExecuted } from './intent-polling.js'
import { postTransactionOrder } from './transaction-order.js'

/**
 * How often to look for a just-provisioned key on its account. Custody
 * creates the key after the intent executes, usually within seconds.
 */
const KEY_POLL_SCHEDULE: PollSchedule = { initialMs: 1000, maxMs: 5000 }

/**
 * The least time to wait for a confidential transaction. Custody builds the
 * proof before it signs, which on its own took about a minute on the
 * pre-release builds: the default wait is sized for transactions without one
 * and would hand most of these back as still pending.
 */
const MIN_CONFIDENTIAL_TIMEOUT_MS = 300_000

/**
 * Whether a key on a Custody account is a confidential one. The purpose is
 * read as plain text: an instance may list keys with purposes this SDK's
 * types do not know yet.
 *
 * @param purpose - The key's purpose, as Custody names it.
 * @returns `true` for a confidential (ElGamal) key.
 */
function isConfidentialKeyPurpose(purpose: string): boolean {
  return purpose === 'ElGamal'
}

/** One of this custodian's accounts, as the confidential calls address it. */
export interface ConfidentialAccount {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The custodian's API surface. */
  readonly api: CustodyApi

  /** The account. */
  readonly account: Account

  /** The account's Custody id. */
  readonly accountId: string
}

/**
 * The validated transaction's own fields. They sit under `tx_json` in the
 * current API version and beside the metadata in the earlier one.
 *
 * @param landed - The ledger's response for the transaction.
 * @returns The transaction, or `undefined` if the response carries none.
 */
function landedTransaction(landed: TxResponse): Transaction | undefined {
  const nested: unknown = Reflect.get(landed.result, 'tx_json')
  const fields: object =
    typeof nested === 'object' && nested !== null ? nested : landed.result
  return 'TransactionType' in fields
    ? // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a validated transaction, as the ledger returned it
      (fields as Transaction)
    : undefined
}

/**
 * Check, without sending anything, that the instance can take a confidential
 * operation and that Custody's operation can carry everything it sets.
 * Inside a Batch only a transfer is carried, on an instance that computes its
 * proof ahead of the Batch.
 *
 * @param state - The custodian's construction state.
 * @param operation - The operation.
 * @param placement - Where the operation is going; on its own when omitted.
 * @returns The operation in Custody's terms.
 * @throws {@link UnsupportedInVersionError} if the instance has no such
 * operation, or cannot carry it inside a Batch.
 * @throws {@link SignerCapabilityError} if the operation sets something
 * Custody's operation cannot carry, or cannot go in a Batch.
 */
export function checkConfidentialOperation(
  state: RippleCustodyState,
  operation: ConfidentialOperation,
  placement?: ConfidentialPlacement,
): ReturnType<typeof toConfidentialOperation> {
  if (placement?.inBatch ?? false) {
    assertBatchable(operation)
    const inBatch = `${confidentialOperationType(operation)} inside a Batch`
    state.versionGuard.assertNativeTransaction('Batch')
    const route = CUSTODY_ROUTES.initiateParametersCompute
    state.versionGuard.assertEndpoint(route.method, route.path, inBatch)
  }
  const sdkMethod = `submitting ${confidentialOperationType(operation)}`
  state.versionGuard.assertIntentType('v0_CreateTransactionOrder', sdkMethod)
  state.versionGuard.assertXrplOperation(
    confidentialOperationType(operation),
    sdkMethod,
  )
  return toConfidentialOperation(operation)
}

/**
 * Build the transaction order for a confidential operation, after checking
 * the instance can take it.
 *
 * @param target - The submitting account.
 * @param request - The operation and the submission context.
 * @returns The unsigned payload, its intent id and the approvers' summary.
 * @throws {@link UnsupportedInVersionError} if the instance has no such
 * operation.
 * @throws {@link SignerCapabilityError} if the operation sets something
 * Custody's operation cannot carry.
 */
function confidentialOrder(
  target: ConfidentialAccount,
  request: ConfidentialSubmitRequest,
): TransactionOrderPayload {
  const { state, accountId } = target
  const { operation, context } = request
  const custodyOperation = checkConfidentialOperation(state, operation)
  const { feeStrategy, maximumFee } = toFeeStrategy(
    context.fee ?? state.defaultFee,
  )
  const customProperties = confidentialCustomProperties(operation)
  const intentId = context.idempotencyKey ?? uuidV7()
  const { sponsorship } = request
  if (sponsorship !== undefined) {
    state.versionGuard.assertXrplOperation(
      SPONSORSHIP_MARKER_OPERATION,
      `a sponsored ${confidentialOperationType(operation)}`,
    )
  }
  return {
    payload: transactionOrderPayload({
      accountId,
      ledgerId: context.account.ledgerId,
      id: intentId,
      operation: custodyOperation,
      feeStrategy,
      maximumFee,
      customProperties,
      sponsorship:
        sponsorship === undefined
          ? undefined
          : sponsorParams(sponsorship.sponsor, sponsorship.flags),
    }),
    intentId,
    customProperties,
  }
}

/**
 * Carry out a confidential token operation as one governed
 * `v0_CreateTransactionOrder` intent and wait for the ledger to validate the
 * transaction Custody builds from it.
 *
 * @param target - The submitting account.
 * @param request - The operation and the submission context.
 * @returns The result, with the transaction as the ledger recorded it.
 * @throws {@link UnsupportedInVersionError} if the instance has no such
 * operation (no official release has one yet).
 * @throws {@link SignerCapabilityError} if the operation sets something
 * Custody's operation cannot carry.
 * @throws {@link IntentPendingError} if the transaction is not confirmed in
 * time.
 * @throws {@link XrpldSubmitError} if it landed with a non-success result.
 */
export async function submitConfidentialOrder(
  target: ConfidentialAccount,
  request: ConfidentialSubmitRequest,
): Promise<ConfidentialSubmission> {
  const { state } = target
  const { context } = request
  const intentId = await postTransactionOrder({
    state,
    ctx: context,
    order: confidentialOrder(target, request),
  })
  const { executed, onChain, landed } = await awaitIntentOnLedger({
    state,
    intentId,
    ctx: {
      ...context,
      timeoutMs:
        context.timeoutMs ??
        Math.max(state.defaultTimeoutMs, MIN_CONFIDENTIAL_TIMEOUT_MS),
    },
  })
  return {
    result: {
      source: 'custody',
      response: executed,
      intent: undefined,
      intentId,
      txHash: onChain.txHash,
    },
    transaction: landedTransaction(landed),
  }
}

/**
 * Read the public half of the confidential key Custody holds for an account
 * on the account's ledger.
 *
 * @param target - The account.
 * @returns The public key in uppercase hex, or `undefined` if Custody holds
 * no confidential key for the account on that ledger.
 * @throws {@link UnsupportedInVersionError} if the instance holds no
 * confidential keys at all (no official release does yet).
 */
export async function readConfidentialPublicKey(
  target: ConfidentialAccount,
): Promise<string | undefined> {
  const { state, api, account, accountId } = target
  // Without this, an instance that cannot hold such a key reads as an account
  // that merely has none yet, and the caller is told to create one.
  state.versionGuard.assertIntentType(
    'v0_ProvisionElGamalKeyPair',
    'holding a confidential key',
  )
  const response = await api.call('getAccount', {
    path: { domainId: state.domainId, accountId },
  })
  const keys = response.data.providerDetails.purposeKeys ?? []
  const key = keys.find(
    (candidate) =>
      isConfidentialKeyPurpose(candidate.purpose) &&
      (account.ledgerId === undefined ||
        candidate.ledgerId === account.ledgerId),
  )
  return key === undefined ? undefined : fromCustodyPublicKey(key.publicKey)
}

/**
 * Wait for a provisioned key to show on its account.
 *
 * @param target - The account.
 * @returns The public key in uppercase hex.
 * @throws {@link ConfidentialKeyError} if the key does not appear in time.
 */
async function awaitProvisionedKey(
  target: ConfidentialAccount,
): Promise<string> {
  const deadline = Date.now() + target.state.defaultTimeoutMs
  for (let attempt = 0; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    const key = await readConfidentialPublicKey(target)
    if (key !== undefined) {
      return key
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new ConfidentialKeyError(
        `Ripple Custody executed the key provisioning for ` +
          `${target.account.address}, but the key is not on the account ` +
          'yet. Call account.createConfidentialKey again to pick it up.',
      )
    }
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    await sleep(Math.min(pollDelayMs(attempt, KEY_POLL_SCHEDULE), remaining))
  }
}

/**
 * Have Custody create a confidential key for an account, through a governed
 * `v0_ProvisionElGamalKeyPair` intent, and return its public half. The
 * private half never leaves Custody. An account that already has a key keeps
 * it, and nothing is proposed.
 *
 * @param target - The account.
 * @returns The public key in uppercase hex.
 * @throws {@link UnsupportedInVersionError} if the instance cannot provision
 * confidential keys (no official release can yet).
 * @throws {@link ConfidentialKeyError} if the account names no ledger, or the
 * key does not appear after the intent executes.
 * @throws {@link IntentPendingError} if the intent is still waiting, most
 * likely for an approval; call again once it has executed.
 * @throws {@link IntentValidationError} if the intent is rejected, expires or
 * fails.
 */
export async function provisionConfidentialKey(
  target: ConfidentialAccount,
): Promise<string> {
  const { state, api, account, accountId } = target
  const existing = await readConfidentialPublicKey(target)
  if (existing !== undefined) {
    return existing
  }
  if (account.ledgerId === undefined) {
    throw new ConfidentialKeyError(
      `Ripple Custody creates a confidential key for one ledger, and no ` +
        `ledger id is known for ${account.address}.`,
    )
  }
  const { intentId } = await api.propose({
    type: 'v0_ProvisionElGamalKeyPair',
    accountId,
    ledgerId: account.ledgerId,
  })
  await pollIntentUntilExecuted({
    client: state.client,
    domainId: state.domainId,
    intentId,
    timeoutMs: state.defaultTimeoutMs,
  })
  return awaitProvisionedKey(target)
}
