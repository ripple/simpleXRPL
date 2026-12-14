import BigNumber from 'bignumber.js'
import { SponsorshipSetFlags } from 'xrpl'
import type { SponsorshipSet } from 'xrpl'

import { IntentValidationError } from '../errors.js'
import type {
  SponsorshipCreateParams,
  SponsorshipUpdateParams,
} from '../sponsorship/types.js'

/** 1 XRP = 10^6 drops. */
const XRP_DECIMALS = 6

/** The fields every `SponsorshipSet` from the sponsor has. */
const BASE_FIELDS = 3

/** The largest change to a reserve allowance (`RemainingOwnerCountDelta`, an Int32). */
const MAX_OWNER_COUNT_DELTA = 0x7fffffff

/**
 * Convert a signed XRP amount to whole drops.
 *
 * @param xrp - The amount, in XRP; may be negative.
 * @param field - The parameter, for the error.
 * @returns The amount in drops.
 * @throws {@link IntentValidationError} if it is not a whole number of
 * drops, or is zero.
 */
export function signedDrops(xrp: string, field: string): string {
  const drops = new BigNumber(xrp).shiftedBy(XRP_DECIMALS)
  if (!drops.isFinite() || !drops.isInteger() || drops.isZero()) {
    throw new IntentValidationError(
      `\`${field}\` must be a non-zero XRP amount of at most 6 decimal ` +
        `places; got ${JSON.stringify(xrp)}.`,
    )
  }
  return drops.toFixed(0)
}

/**
 * Check a drops amount: a whole number, zero or more.
 *
 * @param drops - The amount.
 * @param field - The parameter, for the error.
 * @returns The amount, normalized.
 * @throws {@link IntentValidationError} if it is not.
 */
export function wholeDrops(drops: string, field: string): string {
  const value = new BigNumber(drops)
  if (!value.isInteger() || value.isNegative()) {
    throw new IntentValidationError(
      `\`${field}\` must be a whole number of drops; got ${JSON.stringify(drops)}.`,
    )
  }
  return value.toFixed(0)
}

/**
 * Check a count change: a non-zero whole number that fits the ledger field.
 *
 * @param count - The change.
 * @param field - The parameter, for the error.
 * @returns The change.
 * @throws {@link IntentValidationError} if it is not.
 */
export function countDelta(count: number, field: string): number {
  if (
    !Number.isInteger(count) ||
    count === 0 ||
    Math.abs(count) > MAX_OWNER_COUNT_DELTA
  ) {
    throw new IntentValidationError(
      `\`${field}\` must be a non-zero whole number of at most ` +
        `${MAX_OWNER_COUNT_DELTA}; got ${count}.`,
    )
  }
  return count
}

/**
 * The `SponsorshipSet` flags that set or clear the signature requirements.
 *
 * @param params - The requirements to set (`true`) or clear (`false`).
 * @param params.requireSignForFee - The fee requirement.
 * @param params.requireSignForReserve - The reserve requirement.
 * @returns The flags, or `0`.
 */
export function requireSignFlags(params: {
  requireSignForFee?: boolean
  requireSignForReserve?: boolean
}): number {
  const fee = flagFor(
    params.requireSignForFee,
    SponsorshipSetFlags.tfSponsorshipSetRequireSignForFee,
    SponsorshipSetFlags.tfSponsorshipClearRequireSignForFee,
  )
  const reserve = flagFor(
    params.requireSignForReserve,
    SponsorshipSetFlags.tfSponsorshipSetRequireSignForReserve,
    SponsorshipSetFlags.tfSponsorshipClearRequireSignForReserve,
  )
  return fee + reserve
}

/**
 * The flag for one requirement.
 *
 * @param value - Set (`true`), clear (`false`), or leave (`undefined`).
 * @param set - The set flag.
 * @param clear - The clear flag.
 * @returns The flag, or `0`.
 */
function flagFor(
  value: boolean | undefined,
  set: number,
  clear: number,
): number {
  if (value === undefined) {
    return 0
  }
  return value ? set : clear
}

/**
 * Build the `SponsorshipSet` that creates a budget.
 *
 * @param sponsor - The sponsor's address.
 * @param params - The budget.
 * @returns The transaction.
 * @throws {@link IntentValidationError} if the budget is empty or invalid.
 */
export function buildCreate(
  sponsor: string,
  params: SponsorshipCreateParams,
): SponsorshipSet {
  const { feeBudget, reserveCount } = params
  if (feeBudget === undefined && reserveCount === undefined) {
    throw new IntentValidationError(
      'A sponsorship budget needs a `feeBudget`, a `reserveCount`, or both.',
    )
  }
  if (new BigNumber(feeBudget ?? 0).isNegative() || (reserveCount ?? 0) < 0) {
    throw new IntentValidationError(
      'A new sponsorship budget takes a positive `feeBudget` and ' +
        '`reserveCount`.',
    )
  }
  return buildUpdate(sponsor, {
    sponsee: params.sponsee,
    feeBudgetDelta: feeBudget,
    maxFeeDrops: params.maxFeeDrops,
    reserveCountDelta: reserveCount,
    // Clearing a requirement on a new budget means nothing: only set it.
    requireSignForFee: setOnly(params.requireSignForFee),
    requireSignForReserve: setOnly(params.requireSignForReserve),
  })
}

/**
 * Keep a requirement only when it is being set.
 *
 * @param value - The caller's value.
 * @returns `true`, or `undefined` to leave it alone.
 */
function setOnly(value: boolean | undefined): true | undefined {
  return (value ?? false) ? true : undefined
}

/**
 * Build the `SponsorshipSet` that changes a budget.
 *
 * @param sponsor - The sponsor's address.
 * @param params - The changes.
 * @returns The transaction.
 * @throws {@link IntentValidationError} if nothing changes, or a change is
 * invalid.
 */
export function buildUpdate(
  sponsor: string,
  params: SponsorshipUpdateParams,
): SponsorshipSet {
  const tx: SponsorshipSet = {
    TransactionType: 'SponsorshipSet',
    Account: sponsor,
    Sponsee: params.sponsee,
  }
  if (params.feeBudgetDelta !== undefined) {
    tx.FeeAmountDelta = signedDrops(params.feeBudgetDelta, 'feeBudgetDelta')
  }
  if (params.maxFeeDrops !== undefined) {
    tx.MaxFee = wholeDrops(params.maxFeeDrops, 'maxFeeDrops')
  }
  if (params.reserveCountDelta !== undefined) {
    tx.RemainingOwnerCountDelta = countDelta(
      params.reserveCountDelta,
      'reserveCountDelta',
    )
  }
  const flags = requireSignFlags(params)
  if (flags !== 0) {
    tx.Flags = flags
  }
  // TransactionType, Account and Sponsee alone change nothing.
  if (Object.keys(tx).length === BASE_FIELDS) {
    throw new IntentValidationError(
      '`sponsorship.update` needs at least one change.',
    )
  }
  return tx
}
