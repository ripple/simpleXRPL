import {
  MPTokenAuthorizeFlags,
  MPTokenIssuanceCreateFlags,
  MPTokenIssuanceSetFlags,
} from 'xrpl'
import type {
  MPTokenAuthorize,
  MPTokenIssuanceCreate,
  MPTokenIssuanceDestroy,
  MPTokenIssuanceSet,
} from 'xrpl'

import type { PartyRefs } from '../../../domain/index.js'
import { SignerCapabilityError } from '../../../errors.js'
import type { components } from '../../../generated/custody.js'

import { toCustodyPublicKey } from './confidential.js'
import { toDestination } from './destination.js'
import { collectFlags, hasFlag } from './flags.js'

type MPTokenIdentifier = components['schemas']['Core_Xrpl_MPTokenIdentifier']

/**
 * Resolve an `MPTokenIssuanceID` string to Custody's identifier union.
 *
 * @param issuanceId - The MPT issuance id (192-bit hex).
 * @returns The Custody token identifier reference.
 */
function toMptIdentifier(issuanceId: string): MPTokenIdentifier {
  return { issuanceId, type: 'MPTokenIssuanceId' }
}

/**
 * Map an xrpl `MPTokenAuthorize` to Custody's native operation.
 *
 * @param tx - The `MPTokenAuthorize` transaction.
 * @param refs - The Custody references its addresses were resolved from.
 * @returns The Custody `MPTokenAuthorize` operation.
 */
export function mapMPTokenAuthorize(
  tx: MPTokenAuthorize,
  refs?: PartyRefs,
): components['schemas']['Core_XrplOperation_MPTokenAuthorize'] {
  const unauthorize = hasFlag(
    tx.Flags,
    MPTokenAuthorizeFlags.tfMPTUnauthorize,
    'tfMPTUnauthorize',
  )
  return {
    type: 'MPTokenAuthorize',
    tokenIdentifier: toMptIdentifier(tx.MPTokenIssuanceID),
    flags: unauthorize ? ['tfMPTUnauthorize'] : [],
    holder:
      tx.Holder === undefined
        ? undefined
        : toDestination(tx.Holder, refs?.Holder),
  }
}

/**
 * `MPTokenIssuanceCreateFlags` bit values, in the exact order the Custody
 * gateway emits them when it reconstructs the operation to verify the intent
 * signature.
 *
 * This order is load-bearing, not cosmetic. Every intent is signed over the
 * JCS-canonicalized request (RFC 8785), and JCS preserves array order — it only
 * sorts object keys. The gateway decodes our `flags` array to a bitmask, then
 * re-encodes it to a string array in *this* fixed order before it canonicalizes
 * and verifies. If our array is in any other order the two canonical forms
 * differ and the gateway rejects the intent with `InvalidSignatureError`. The
 * order is a hand-maintained server enum (it matches no sort of the bit values),
 * so it is pinned here empirically and must be kept in lockstep with the gateway.
 */
const MPT_ISSUANCE_CREATE_FLAGS: ReadonlyArray<
  readonly [
    number,
    components['schemas']['Core_Xrpl_MPTokenIssuanceCreateFlag'],
  ]
> = [
  // Accepted by pre-release Custody builds only, which emit it ahead of the
  // others (observed December 2026, with the five flags that follow
  // `tfMPTCanTransfer` here minus `tfMPTRequireAuth`).
  [
    MPTokenIssuanceCreateFlags.tfMPTCanHoldConfidentialBalance,
    'tfMPTCanConfidentialAmount',
  ],
  [MPTokenIssuanceCreateFlags.tfMPTCanTransfer, 'tfMPTCanTransfer'],
  [MPTokenIssuanceCreateFlags.tfMPTCanLock, 'tfMPTCanLock'],
  [MPTokenIssuanceCreateFlags.tfMPTRequireAuth, 'tfMPTRequireAuth'],
  [MPTokenIssuanceCreateFlags.tfMPTCanTrade, 'tfMPTCanTrade'],
  [MPTokenIssuanceCreateFlags.tfMPTCanClawback, 'tfMPTCanClawback'],
  [MPTokenIssuanceCreateFlags.tfMPTCanEscrow, 'tfMPTCanEscrow'],
]

/**
 * Map an xrpl `MPTokenIssuanceCreate` to Custody's native operation.
 * Custody models the six long-standing xrpl flags, plus the one that allows
 * confidential balances under its own name for it.
 *
 * @param tx - The `MPTokenIssuanceCreate` transaction.
 * @returns The Custody `MPTokenIssuanceCreate` operation.
 */
export function mapMPTokenIssuanceCreate(
  tx: MPTokenIssuanceCreate,
): components['schemas']['Core_XrplOperation_MPTokenIssuanceCreate'] {
  const flags = collectFlags(tx.Flags, MPT_ISSUANCE_CREATE_FLAGS)
  return {
    type: 'MPTokenIssuanceCreate',
    flags,
    assetScale: tx.AssetScale,
    transferFee: tx.TransferFee,
    maximumAmount: tx.MaximumAmount,
    metadata:
      tx.MPTokenMetadata === undefined
        ? undefined
        : { value: tx.MPTokenMetadata, type: 'HexEncodedMetadata' },
  }
}

/**
 * Map an xrpl `MPTokenIssuanceDestroy` to Custody's native operation.
 *
 * @param tx - The `MPTokenIssuanceDestroy` transaction.
 * @returns The Custody `MPTokenIssuanceDestroy` operation.
 */
export function mapMPTokenIssuanceDestroy(
  tx: MPTokenIssuanceDestroy,
): components['schemas']['Core_XrplOperation_MPTokenIssuanceDestroy'] {
  return {
    type: 'MPTokenIssuanceDestroy',
    tokenIdentifier: toMptIdentifier(tx.MPTokenIssuanceID),
  }
}

/**
 * Map an xrpl `MPTokenIssuanceSet` to Custody's native operation, including
 * the encryption keys that set a token up for confidential balances.
 *
 * @param tx - The `MPTokenIssuanceSet` transaction.
 * @param refs - The Custody references its addresses were resolved from.
 * @returns The Custody `MPTokenIssuanceSet` operation.
 * @throws {@link SignerCapabilityError} if the transaction turns confidential
 *   balances on for an existing token: pre-release Custody builds accept
 *   that and then never broadcast it, which blocks the account's later
 *   transactions.
 */
export function mapMPTokenIssuanceSet(
  tx: MPTokenIssuanceSet,
  refs?: PartyRefs,
): components['schemas']['Core_XrplOperation_MPTokenIssuanceSet'] {
  if (
    hasFlag(
      tx.Flags,
      MPTokenIssuanceSetFlags.tfMPTSetCanHoldConfidentialBalance,
      'tfMPTSetCanHoldConfidentialBalance',
    )
  ) {
    throw new SignerCapabilityError(
      'Ripple Custody cannot turn confidential balances on for a token ' +
        'that was created without them. Create the token with ' +
        '`allowConfidentialBalance: true`, or submit this from an account ' +
        'held by a local or external (KMS/HSM) signer.',
    )
  }
  const flags = collectFlags(tx.Flags, [
    [MPTokenIssuanceSetFlags.tfMPTLock, 'tfMPTLock'],
    [MPTokenIssuanceSetFlags.tfMPTUnlock, 'tfMPTUnlock'],
  ])
  return {
    type: 'MPTokenIssuanceSet',
    tokenIdentifier: toMptIdentifier(tx.MPTokenIssuanceID),
    holder:
      tx.Holder === undefined
        ? undefined
        : toDestination(tx.Holder, refs?.Holder),
    flags,
    ...confidentialKeyFields(tx),
  }
}

/**
 * The confidential encryption keys an `MPTokenIssuanceSet` registers, as
 * Custody's operation carries them. A registration also sends an empty
 * `mutableFlags` list, which Custody requires beside the keys.
 *
 * @param tx - The `MPTokenIssuanceSet` transaction.
 * @returns The key fields, or nothing when the transaction registers no key.
 */
function confidentialKeyFields(
  tx: MPTokenIssuanceSet,
): Partial<components['schemas']['Core_XrplOperation_MPTokenIssuanceSet']> {
  const { IssuerEncryptionKey: issuer, AuditorEncryptionKey: auditor } = tx
  if (issuer === undefined && auditor === undefined) {
    return {}
  }
  return {
    mutableFlags: [],
    ...(issuer === undefined
      ? {}
      : { issuerEncryptionKey: toCustodyPublicKey(issuer) }),
    ...(auditor === undefined
      ? {}
      : { auditorEncryptionKey: toCustodyPublicKey(auditor) }),
  }
}
