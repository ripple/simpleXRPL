import type { Transaction } from 'xrpl'

import type { Account } from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import type { SubmissionHost } from '../pipeline/host.js'

import { reserveByDefault } from './reserve-default.js'
import {
  assertBudgetCovers,
  needsCosign,
  readBudget,
  readNeeds,
  registeredAccount,
  sponsorFlags,
} from './resolve.js'
import type { SponsorRequest } from './resolve.js'
import { SPF_SPONSOR_RESERVE } from './rules.js'

/**
 * What an inner transaction of a Batch carries in `SponsorSignature` when its
 * sponsor must sign. It stays empty: the sponsor signs the whole Batch, in
 * the outer transaction's `BatchSigners`, and the placeholder is what tells
 * the ledger to expect that signature.
 */
export const INNER_SPONSOR_SIGNATURE = Object.freeze({ SigningPubKey: '' })

/** A Batch operation with its sponsor fields. */
export interface SponsoredInner {
  /** The transaction, carrying `Sponsor` and `SponsorFlags`. */
  readonly transaction: Transaction
  /**
   * Whether the sponsor must sign the Batch (there is no budget, or it
   * requires the signature). The transaction then also needs
   * {@link INNER_SPONSOR_SIGNATURE}.
   */
  readonly cosigns: boolean
}

/**
 * Work out the sponsor fields of an operation going into a Batch.
 *
 * Inside a Batch the outer transaction pays every fee, so a sponsor can only
 * hold the reserve of the entry an operation creates. It authorizes that from
 * a budget, as for any write, or by signing the Batch itself. A sponsor that
 * signs must be one of this client's accounts; one that is also the Batch's
 * submitter signs it anyway.
 *
 * @param host - The client.
 * @param account - The account making the operation (the sponsee).
 * @param request - The operation as the vertical built it, and the sponsor
 * option.
 * @param request.transaction - The operation.
 * @param request.sponsor - The sponsor option.
 * @returns The sponsored transaction, and whether the sponsor must sign.
 * @throws {@link IntentValidationError} if the option asks for the fee, the
 * operation creates nothing to hold a reserve for, or the budget cannot cover
 * it.
 * @throws {@link SignerCapabilityError} if the sponsor must sign and is not one
 * of this client's accounts.
 */
export async function sponsorBatchInner(
  host: SubmissionHost,
  account: Account,
  request: { transaction: Transaction; sponsor: SponsorRequest },
): Promise<SponsoredInner> {
  const { transaction, sponsor: option } = request
  const type = transaction.TransactionType
  await assertReserveOnly(host, account, request)
  const needs = readNeeds(host, account, {
    transaction,
    sponsor: { account: option.account, fee: false, reserve: true },
  })
  const budget = await readBudget(host, needs.sponsor, account.address)
  if (budget !== undefined) {
    assertBudgetCovers(budget, needs, type)
  }
  const sponsored: Transaction = {
    ...transaction,
    Sponsor: needs.sponsor,
    SponsorFlags: sponsorFlags(needs),
  }
  const cosigns = needsCosign(budget, needs, false)
  if (cosigns) {
    assertSponsorHeld(host, needs.sponsor, {
      sponsee: account.address,
      hasBudget: budget !== undefined,
    })
  }
  return { transaction: sponsored, cosigns }
}

/**
 * Check a sponsor that must sign a Batch is one of this client's accounts.
 *
 * @param host - The client.
 * @param sponsor - The sponsor's address.
 * @param context - The sponsee, and whether a budget exists (and so
 * requires the signature).
 * @param context.sponsee - The sponsee's address.
 * @param context.hasBudget - Whether a budget exists.
 * @throws {@link SignerCapabilityError} if the client does not hold it.
 */
function assertSponsorHeld(
  host: SubmissionHost,
  sponsor: string,
  context: { sponsee: string; hasBudget: boolean },
): void {
  const why = context.hasBudget
    ? `The sponsorship budget ${sponsor} → ${context.sponsee} requires the sponsor to sign the Batch`
    : `${sponsor} has no sponsorship budget for ${context.sponsee}, so it must sign the Batch`
  registeredAccount(
    host,
    sponsor,
    `${why}. Have the sponsor fund a budget with \`sponsorship.create\`.`,
  )
}

/**
 * Check a sponsor option asks a Batch operation for its reserve only: the
 * outer transaction pays every fee.
 *
 * @param host - The client.
 * @param account - The account making the operation.
 * @param request - The operation and the sponsor option.
 * @param request.transaction - The operation.
 * @param request.sponsor - The sponsor option.
 * @throws {@link IntentValidationError} if it asks for the fee, or the
 * operation creates nothing to hold a reserve for.
 */
async function assertReserveOnly(
  host: SubmissionHost,
  account: Account,
  request: { transaction: Transaction; sponsor: SponsorRequest },
): Promise<void> {
  const { transaction, sponsor: option } = request
  const type = transaction.TransactionType
  if (option.fee ?? false) {
    throw new IntentValidationError(
      `Inside a Batch the outer transaction pays every fee, so a sponsor can ` +
        `only hold the reserve of this ${type}. Leave \`fee\` unset.`,
    )
  }
  const reserve =
    option.reserve ??
    (await reserveByDefault(host, account.address, transaction))
  if (!reserve) {
    throw new IntentValidationError(
      `Inside a Batch a sponsor can only hold a reserve, and this ${type} ` +
        `creates no entry for ${account.address} to hold one for. Drop the ` +
        '`sponsor` option.',
    )
  }
}

/**
 * Check that each budget an all-or-nothing Batch draws on holds a reserve for
 * every operation that draws on it. Each operation was checked on its own
 * when it was queued; this catches several that together ask for more than is
 * left. It is not for the other modes, where not every operation applies.
 *
 * @param host - The client.
 * @param inners - The Batch's plain inner transactions.
 * @throws {@link IntentValidationError} if a budget falls short.
 */
export async function assertBudgetsCoverBatch(
  host: SubmissionHost,
  inners: readonly Transaction[],
): Promise<void> {
  const draws = new Map<
    string,
    { sponsor: string; sponsee: string; count: number }
  >()
  for (const inner of inners) {
    // eslint-disable-next-line no-bitwise -- SponsorFlags is a bitmask.
    const reserve = ((inner.SponsorFlags ?? 0) & SPF_SPONSOR_RESERVE) !== 0
    if (inner.Sponsor !== undefined && reserve) {
      const key = `${inner.Sponsor}:${inner.Account}`
      const draw = draws.get(key) ?? {
        sponsor: inner.Sponsor,
        sponsee: inner.Account,
        count: 0,
      }
      draws.set(key, { ...draw, count: draw.count + 1 })
    }
  }
  const several = Array.from(draws.values()).filter((draw) => draw.count > 1)
  await Promise.all(
    several.map(async ({ sponsor, sponsee, count }) => {
      const budget = await readBudget(host, sponsor, sponsee)
      const left = budget?.RemainingOwnerCount ?? 0
      if (budget !== undefined && left < count) {
        throw new IntentValidationError(
          `This Batch draws ${count} reserves from the sponsorship budget ` +
            `${sponsor} → ${sponsee}, which has ${left} left. Add to it with ` +
            '`sponsorship.update({ reserveCountDelta })`, or sponsor fewer ' +
            'operations.',
        )
      }
    }),
  )
}
