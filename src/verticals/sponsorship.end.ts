import BigNumber from 'bignumber.js'
import { SponsorshipTransferFlags } from 'xrpl'
import type { Payment, SponsorshipTransfer } from 'xrpl'

import { submitBuiltBatch } from '../batch/flow.js'
import type { Account, SubmissionResult } from '../domain/index.js'
import { IntentValidationError, SignerCapabilityError } from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { withIntent } from '../pipeline/index.js'
import { dropsToXrpString } from '../reads/read-helpers.js'
import type {
  SponsorshipEndIntent,
  SponsorshipEndParams,
  SponsorshipTransferOptions,
} from '../sponsorship/types.js'

import { retrieveAccount } from './account.reads.js'

/** 1 XRP = 10^6 drops. */
const XRP_DECIMALS = 6

/**
 * Build the `SponsorshipTransfer` that ends a sponsorship.
 *
 * @param address - The account ending it.
 * @param params - The entry (if any) and the sponsee (when the sponsor ends
 * it).
 * @returns The transaction.
 */
export function buildEnd(
  address: string,
  params: SponsorshipEndParams,
): SponsorshipTransfer {
  return {
    TransactionType: 'SponsorshipTransfer',
    Account: address,
    Flags: SponsorshipTransferFlags.tfSponsorshipEnd,
    ...(params.objectID === undefined ? {} : { ObjectID: params.objectID }),
    ...(params.sponsee === undefined ? {} : { Sponsee: params.sponsee }),
  }
}

/**
 * Refuse `fundShortfall` from a sponsee: only the sponsor pays the owner.
 *
 * @param params - The caller's parameters.
 * @throws {@link IntentValidationError} if it is set without `sponsee`.
 */
export function assertFundedBySponsor(params: SponsorshipEndParams): void {
  if ((params.fundShortfall ?? false) && params.sponsee === undefined) {
    throw new IntentValidationError(
      '`fundShortfall` is for a sponsor ending a sponsorship: pass ' +
        '`sponsee`. A sponsee tops its own balance up before ending it.',
    )
  }
}

/** How far an account's balance falls short of carrying a reserve again. */
export interface Shortfall {
  /** What the account holds, in XRP. */
  readonly held: string
  /** What it would need, in XRP. */
  readonly needed: string
  /** The difference, in drops (rounded up). */
  readonly drops: string
}

/**
 * How far an account falls short of carrying a reserve it is given back: one
 * base reserve for the account itself, one owner reserve for an entry.
 *
 * @param host - The client.
 * @param owner - The account.
 * @param ofAccount - Whether it is the account's own base reserve.
 * @returns The shortfall, or `undefined` when its balance covers it (or the
 * reserve cannot be read).
 */
export async function readShortfall(
  host: SubmissionHost,
  owner: string,
  ofAccount: boolean,
): Promise<Shortfall | undefined> {
  const { data } = await retrieveAccount(host, { account: owner })
  const info = await host.ledger.request<{
    result?: {
      info?: {
        validated_ledger?: {
          reserve_base_xrp?: number
          reserve_inc_xrp?: number
        }
      }
    }
  }>({ command: 'server_info' })
  const ledger = info.result?.info?.validated_ledger
  const added = ofAccount ? ledger?.reserve_base_xrp : ledger?.reserve_inc_xrp
  if (data.reserve === undefined || added === undefined) {
    return undefined
  }
  const needed = new BigNumber(data.reserve.total).plus(added)
  if (!new BigNumber(data.xrpBalance).isLessThan(needed)) {
    return undefined
  }
  return {
    held: data.xrpBalance,
    needed: needed.toString(),
    drops: needed
      .minus(data.xrpBalance)
      .shiftedBy(XRP_DECIMALS)
      .integerValue(BigNumber.ROUND_CEIL)
      .toFixed(0),
  }
}

/**
 * The error for a sponsorship that cannot end because its owner cannot carry
 * the reserve.
 *
 * @param owner - The account.
 * @param shortfall - How far it falls short.
 * @param bySponsor - Whether the sponsor is ending it (and so can pay).
 * @returns The error.
 */
export function shortfallError(
  owner: string,
  shortfall: Shortfall,
  bySponsor: boolean,
): IntentValidationError {
  const short = dropsToXrpString(shortfall.drops)
  const base =
    `${owner} holds ${shortfall.held} XRP but would need ` +
    `${shortfall.needed} XRP to carry this reserve itself`
  return new IntentValidationError(
    bySponsor
      ? `${base}. Send it ${short} XRP first, or pass \`fundShortfall: true\` ` +
          'to pay the difference and end the sponsorship in one step; that ' +
          'XRP is not returned.'
      : `${base}; send it ${short} XRP first.`,
  )
}

/** What {@link endFunded} needs. */
export interface FundedEnd {
  /** The sponsor ending the sponsorship. */
  readonly account: Account
  /** The `SponsorshipTransfer` that ends it. */
  readonly transaction: SponsorshipTransfer
  /** What ended: the entry (if any) and its owner. */
  readonly intent: SponsorshipEndIntent
  /** How much the owner is short. */
  readonly shortfall: Shortfall
  /** The caller's options. */
  readonly options: SponsorshipTransferOptions
}

/**
 * Pay the owner what it is short and end the sponsorship, in one
 * all-or-nothing Batch from the sponsor, so the owner cannot spend the
 * payment before the sponsorship ends.
 *
 * @param host - The client.
 * @param end - The sponsor, the ending transaction, and the shortfall.
 * @returns The Batch's result, naming what ended and what was paid.
 * @throws {@link SignerCapabilityError} if the sponsor's signer cannot submit
 * such a Batch.
 * @throws {@link BatchFailedError} if the Batch landed but did not apply.
 */
export async function endFunded(
  host: SubmissionHost,
  end: FundedEnd,
): Promise<SubmissionResult<SponsorshipEndIntent>> {
  const { account, shortfall, options } = end
  const owner = end.intent.sponsee
  const funded = dropsToXrpString(shortfall.drops)
  const { kind } = account.signer
  if (kind !== 'local' && kind !== 'external') {
    throw new SignerCapabilityError(
      `\`fundShortfall\` sends ${owner} ${funded} XRP and ends the ` +
        'sponsorship in one Batch, which a Batch from a ' +
        `${kind} account cannot carry (it has no Batch operation for ` +
        `SponsorshipTransfer). Send ${owner} ${funded} XRP, then end the ` +
        'sponsorship.',
    )
  }
  const payment: Payment = {
    TransactionType: 'Payment',
    Account: account.address,
    Destination: owner,
    Amount: shortfall.drops,
  }
  const result = await submitBuiltBatch(host, {
    mode: 'allOrNothing',
    transactions: [payment, end.transaction],
    context: {
      account,
      ledger: host.ledger,
      fee: options.fee,
      dryRun: options.dryRun,
      idempotencyKey: options.idempotencyKey,
    },
  })
  return withIntent(result, { ...end.intent, funded })
}
