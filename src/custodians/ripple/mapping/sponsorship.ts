import { SponsorshipSetFlags } from 'xrpl'
import type { Batch, SponsorshipSet, Transaction } from 'xrpl'

import { SignerCapabilityError } from '../../../errors.js'
import type { components } from '../../../generated/custody.js'
import {
  SPF_SPONSOR_FEE,
  SPF_SPONSOR_RESERVE,
  TF_SPONSOR_CREATED_ACCOUNT,
} from '../../../sponsorship/rules.js'
import type { VersionGuard } from '../versioning/version-guard.js'

import { toDestination } from './destination.js'
import { collectFlags, hasFlag } from './flags.js'
import { unsupported } from './unsupported.js'

type SponsorshipParams = components['schemas']['Core_XrplSponsorshipParams']
type SponsorFlag = components['schemas']['Core_Xrpl_SponsorFlag']
type SetFlag = components['schemas']['Core_Xrpl_SponsorshipSetFlag']

/**
 * The operation whose presence marks a Custody version as knowing XLS-68
 * sponsorship: its budget operations, the `sponsorship` parameter of every
 * transaction order, and the sponsored-account payment flag.
 */
export const SPONSORSHIP_MARKER_OPERATION = 'SponsorshipSetAsSponsor'

/** `SponsorFlags` bits, by Custody's name for them. */
const SPONSOR_FLAGS: ReadonlyArray<readonly [number, SponsorFlag]> = [
  [SPF_SPONSOR_FEE, 'spfSponsorFee'],
  [SPF_SPONSOR_RESERVE, 'spfSponsorReserve'],
]

/** `SponsorshipSet` flags, by Custody's name for them. */
const SET_FLAGS: ReadonlyArray<readonly [number, SetFlag]> = [
  [
    SponsorshipSetFlags.tfSponsorshipSetRequireSignForFee,
    'tfRequireSignForFee',
  ],
  [
    SponsorshipSetFlags.tfSponsorshipClearRequireSignForFee,
    'tfClearRequireSignForFee',
  ],
  [
    SponsorshipSetFlags.tfSponsorshipSetRequireSignForReserve,
    'tfRequireSignForReserve',
  ],
  [
    SponsorshipSetFlags.tfSponsorshipClearRequireSignForReserve,
    'tfClearRequireSignForReserve',
  ],
  [SponsorshipSetFlags.tfDeleteObject, 'tfDeleteObject'],
]

/**
 * Map a transaction's sponsor fields to the `sponsorship` parameter of a
 * Custody transaction order.
 *
 * Custody authorizes a sponsored order from a budget the sponsor funded, and
 * never adds a sponsor's signature; a transaction carrying one is refused.
 *
 * @param tx - The transaction.
 * @returns The parameter, or `undefined` when the transaction is not sponsored.
 * @throws {@link SignerCapabilityError} if it carries a `SponsorSignature`.
 */
export function toSponsorshipParams(
  tx: Transaction,
): SponsorshipParams | undefined {
  if (tx.SponsorSignature !== undefined) {
    unsupported(tx.TransactionType, 'SponsorSignature')
  }
  if (tx.Sponsor === undefined) {
    return undefined
  }
  return sponsorParams(tx.Sponsor, tx.SponsorFlags)
}

/**
 * The `sponsorship` parameter of a Custody transaction order.
 *
 * @param sponsor - The sponsor's address.
 * @param flags - The `SponsorFlags` value.
 * @returns The parameter.
 */
export function sponsorParams(
  sponsor: string,
  flags: number | undefined,
): SponsorshipParams {
  return {
    sponsor: toDestination(sponsor),
    flags: collectFlags(flags, SPONSOR_FLAGS),
  }
}

/**
 * Map an xrpl `SponsorshipSet` to Custody's operation: the sponsor's
 * create, update or delete, or the sponsee's delete.
 *
 * @param tx - The `SponsorshipSet` transaction.
 * @returns The Custody operation.
 * @throws {@link SignerCapabilityError} if it names neither side.
 */
export function mapSponsorshipSet(
  tx: SponsorshipSet,
):
  | components['schemas']['Core_XrplOperation_SponsorshipSetAsSponsor']
  | components['schemas']['Core_XrplOperation_SponsorshipSetAsSponsee'] {
  if (tx.CounterpartySponsor !== undefined) {
    if (
      !hasFlag(tx.Flags, SponsorshipSetFlags.tfDeleteObject, 'tfDeleteObject')
    ) {
      throw new SignerCapabilityError(
        'Ripple Custody takes a SponsorshipSet from the sponsee only to ' +
          'delete the budget.',
      )
    }
    return {
      type: 'SponsorshipSetAsSponsee',
      sponsor: toDestination(tx.CounterpartySponsor),
    }
  }
  if (tx.Sponsee === undefined) {
    unsupported('SponsorshipSet', 'Sponsee')
  }
  return {
    type: 'SponsorshipSetAsSponsor',
    sponsee: toDestination(tx.Sponsee),
    feeAmountDelta: tx.FeeAmountDelta,
    maxFee: tx.MaxFee,
    remainingOwnerCountDelta: tx.RemainingOwnerCountDelta,
    flags: collectFlags(tx.Flags, SET_FLAGS),
  }
}

/**
 * Assert the Custody version can take a transaction as a native order: the
 * operation it maps to and, for a sponsored write or a sponsored-account
 * payment, the sponsorship features that came with the budget operations.
 *
 * @param guard - The instance's version guard.
 * @param tx - The transaction.
 * @throws {@link UnsupportedInVersionError} if the version lacks any of them.
 */
export function assertNativeOrderSupported(
  guard: VersionGuard,
  tx: Transaction,
): void {
  const type = tx.TransactionType
  guard.assertNativeTransaction(
    type,
    type === 'SponsorshipSet' ? mapSponsorshipSet(tx).type : type,
  )
  const sponsoredAccount =
    type === 'Payment' && tx.Flags === TF_SPONSOR_CREATED_ACCOUNT
  if (tx.Sponsor !== undefined || sponsoredAccount) {
    guard.assertXrplOperation(
      SPONSORSHIP_MARKER_OPERATION,
      `the sponsorship fields of ${type}`,
    )
  }
}

/**
 * Assert the Custody version can take sponsored entries in a Batch: the
 * `sponsorship` parameter came with the budget operations.
 *
 * @param guard - The instance's version guard.
 * @param batch - The outer Batch.
 * @throws {@link UnsupportedInVersionError} if any entry is sponsored and the
 * version lacks the parameter.
 */
export function assertSponsoredEntriesSupported(
  guard: VersionGuard,
  batch: Batch,
): void {
  if (
    batch.RawTransactions.some(
      (raw) => raw.RawTransaction.Sponsor !== undefined,
    )
  ) {
    guard.assertXrplOperation(
      SPONSORSHIP_MARKER_OPERATION,
      'sponsored operations in a Batch',
    )
  }
}
