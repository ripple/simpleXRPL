import type { ConfidentialKeypair } from 'xrpl'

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
import type { HoldingNode, IssuanceNode } from './ledger-state.js'
import {
  assertNoExtraStepInBatch,
  earlierStepOptions,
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
  readonly keypair: ConfidentialKeypair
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
  const keypair = requireConfidentialKey(host, account.address, operation)
  const { mptIssuanceId } = query
  const issuance = await requireConfidentialIssuance(host, mptIssuanceId)
  assertNotIssuer(issuance, account.address, operation)
  return { account, keypair, issuance, mptIssuanceId }
}

/**
 * Resolve a holder that spends from its confidential balance, which must
 * exist and be encrypted under the key bound on this client.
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
  assertKeyMatchesLedger(holding.HolderEncryptionKey, holder.keypair, address)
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
 * Merge a spender's inbox before it spends, when asked to and when the inbox
 * holds anything. The merge is its own transaction and is validated before
 * this returns, so the proof built next is against the merged balance.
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
  const { account, holding, keypair, mptIssuanceId } = spender
  const { mergeFirst } = step
  if (isQueueing(host)) {
    assertNoExtraStepInBatch(
      mergeFirst,
      'Queue `op.token.mergeInbox` ahead of it instead of `mergeFirst`.',
    )
    return undefined
  }
  if (
    !(mergeFirst ?? true) ||
    (await encryptsZero(holding.ConfidentialBalanceInbox, keypair.privateKey))
  ) {
    return undefined
  }
  const merged = await submitConfidential(host, {
    operation: {
      operation: 'mergeInbox',
      account: account.address,
      mptIssuanceID: mptIssuanceId,
    },
    account,
    options: earlierStepOptions(step.options),
  })
  return merged.result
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
