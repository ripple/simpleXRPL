import { toLedgerAmount } from '../amount/index.js'
import type { Amount } from '../amount/index.js'
import type {
  Account,
  AccountSelector,
  SubmissionResult,
} from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import type {
  ConfidentialSubmitOptions,
  SubmissionHost,
} from '../pipeline/index.js'

import { encryptsZero } from './build.js'
import {
  assertConfidentialSigner,
  assertKeyMatchesLedger,
  assertNotIssuer,
  requireConfidentialHolding,
  requireConfidentialIssuance,
  requireConfidentialKey,
} from './guards.js'
import type { ConfidentialKeyRef } from './guards.js'
import type { HoldingNode, IssuanceNode } from './ledger-state.js'
import {
  assertNoExtraStepInBatch,
  extraStepOptions,
  isQueueing,
  submitConfidential,
} from './submit.js'

/** An MPT amount resolved to its issuance and whole base units. */
export interface BaseUnits {
  readonly mptIssuanceId: string
  readonly baseUnits: bigint
}

/**
 * Resolve an amount to the issuance it is of and its value in base units.
 *
 * @param amount - The display amount.
 * @param operation - The operation's name, for the error message.
 * @returns The issuance id and the base-unit value.
 * @throws {@link IntentValidationError} if the amount's asset is not an MPT.
 */
export function mptBaseUnits(amount: Amount, operation: string): BaseUnits {
  const ledgerAmount = toLedgerAmount(amount)
  if (
    typeof ledgerAmount === 'string' ||
    !('mpt_issuance_id' in ledgerAmount)
  ) {
    throw new IntentValidationError(`${operation} requires an MPT amount.`)
  }
  return {
    mptIssuanceId: ledgerAmount.mpt_issuance_id,
    baseUnits: BigInt(ledgerAmount.value),
  }
}

/** Which account an operation runs as, on which token. */
export interface HolderQuery {
  readonly from?: AccountSelector
  readonly mptIssuanceId: string
}

/** A holder about to change its own confidential balance. */
export interface Holder {
  readonly account: Account
  /** The account's confidential key, with the keypair if this client holds it. */
  readonly key: ConfidentialKeyRef
  readonly issuance: IssuanceNode
  readonly mptIssuanceId: string
}

/** A holder that already has a confidential balance to spend from. */
export interface Spender extends Holder {
  readonly holding: HoldingNode
}

/**
 * Resolve the holder an operation runs as and check what every holder
 * operation needs: a signer that can run it, the account's confidential key,
 * and a token that is ready for confidential balances and not its own.
 *
 * @param host - The client the operation runs against.
 * @param operation - The operation's name, for error messages.
 * @param query - The source account and the issuance.
 * @returns The holder.
 */
export async function resolveHolder(
  host: SubmissionHost,
  operation: string,
  query: HolderQuery,
): Promise<Holder> {
  const account = host.resolveAccount(query.from)
  assertConfidentialSigner(account, operation)
  const key = await requireConfidentialKey(host, account, operation)
  const { mptIssuanceId } = query
  const issuance = await requireConfidentialIssuance(host, mptIssuanceId)
  assertNotIssuer(issuance, account.address, operation)
  return { account, key, issuance, mptIssuanceId }
}

/**
 * Resolve a holder that spends from its confidential balance, which must
 * exist and be encrypted under the key the account acts with.
 *
 * @param host - The client the operation runs against.
 * @param operation - The operation's name, for error messages.
 * @param query - The source account and the issuance.
 * @returns The spender, with its holding.
 */
export async function resolveSpender(
  host: SubmissionHost,
  operation: string,
  query: HolderQuery,
): Promise<Spender> {
  const holder = await resolveHolder(host, operation, query)
  const { address } = holder.account
  const holding = await requireConfidentialHolding(
    host,
    holder.mptIssuanceId,
    address,
  )
  assertKeyMatchesLedger(holding.HolderEncryptionKey, holder.key, address)
  return { ...holder, holding }
}

/** How a spend treats the inbox merge that may have to run ahead of it. */
export interface MergeStep {
  /** Whether to merge (default `true`). */
  readonly mergeFirst?: boolean
  /** The caller's per-call options for the spend. */
  readonly options?: ConfidentialSubmitOptions
}

/**
 * Whether a spender's inbox holds nothing to merge. Only the key can tell an
 * emptied inbox from a full one, so when the account's signer holds the key
 * every inbox the ledger has a value for counts as possibly holding funds.
 *
 * @param spender - The spending holder.
 * @returns `true` if a merge would move nothing, as far as can be told.
 */
async function hasEmptyInbox(spender: Spender): Promise<boolean> {
  const inbox = spender.holding.ConfidentialBalanceInbox
  const { keypair } = spender.key
  return keypair === undefined
    ? inbox === undefined
    : encryptsZero(inbox, keypair.privateKey)
}

/**
 * Merge a spender's inbox before it spends, when asked to and when the inbox
 * holds anything. The merge is its own transaction and is validated before
 * this returns, so the proof built next is against the merged balance.
 *
 * When the account's signer holds the confidential key, the SDK cannot see
 * whether the inbox is empty and merges whenever it is asked to.
 *
 * Inside a Batch nothing is merged here: the caller queues the merge as its
 * own operation, ahead of the one that spends.
 *
 * @param host - The client the operation runs against.
 * @param spender - The spending holder.
 * @param step - Whether to merge, and the spend's options.
 * @returns The merge's result, or `undefined` when none was submitted.
 * @throws {@link IntentValidationError} if a merge is asked for inside a Batch.
 */
export async function mergeInboxFirst(
  host: SubmissionHost,
  spender: Spender,
  step: MergeStep,
): Promise<SubmissionResult | undefined> {
  const { account, key, mptIssuanceId } = spender
  const { mergeFirst } = step
  if (isQueueing(host)) {
    assertNoExtraStepInBatch(
      mergeFirst,
      'Queue `op.token.mergeInbox` ahead of it instead of `mergeFirst`.',
    )
    return undefined
  }
  if (!(mergeFirst ?? true) || (await hasEmptyInbox(spender))) {
    return undefined
  }
  const merged = await submitConfidential(host, {
    operation: {
      operation: 'mergeInbox',
      account: account.address,
      mptIssuanceID: mptIssuanceId,
    },
    keypair: key.keypair,
    account,
    options: extraStepOptions(step.options),
  })
  return merged.result
}

/** What a conversion needs to know to register the holder's key first. */
export interface RegisterStep {
  /** The key the ledger has for the holder, if one is registered. */
  readonly registered: string | undefined
  /** The amount about to be converted, in base units. */
  readonly baseUnits: bigint
  /** The caller's per-call options for the conversion. */
  readonly options?: ConfidentialSubmitOptions
}

/**
 * Register a holder's confidential key ahead of its first conversion of an
 * amount, when the account's signer holds the key. A conversion of nothing
 * is what registers the key there: the pre-release Ripple Custody builds send
 * a first conversion of an amount without the key, and the ledger rejects it.
 * A client that holds the key registers it in the conversion itself.
 *
 * @param host - The client the operation runs against.
 * @param holder - The converting holder.
 * @param step - The key on the ledger, the amount and the caller's options.
 * @returns The registration's result, or `undefined` when none was needed.
 */
export async function registerKeyFirst(
  host: SubmissionHost,
  holder: Holder,
  step: RegisterStep,
): Promise<SubmissionResult | undefined> {
  const { account, key, mptIssuanceId } = holder
  if (
    key.keypair !== undefined ||
    step.registered !== undefined ||
    step.baseUnits === BigInt(0) ||
    isQueueing(host)
  ) {
    return undefined
  }
  const registered = await submitConfidential(host, {
    operation: {
      operation: 'convert',
      account: account.address,
      amount: BigInt(0),
      mptIssuanceID: mptIssuanceId,
    },
    account,
    options: extraStepOptions(step.options),
  })
  return registered.result
}

/**
 * The steps already committed ahead of an operation's own transaction.
 *
 * @param step - The earlier step's result, if one ran.
 * @returns The committed results.
 */
export function committedBefore(
  step: SubmissionResult | undefined,
): readonly SubmissionResult[] {
  return step === undefined ? [] : [step]
}
