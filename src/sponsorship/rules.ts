import type { Transaction } from 'xrpl'

/** `SponsorFlags` bit: the sponsor pays the transaction fee. */
export const SPF_SPONSOR_FEE = 0x1

/** `SponsorFlags` bit: the sponsor holds the reserve of what the write creates. */
export const SPF_SPONSOR_RESERVE = 0x2

/** `Sponsorship` ledger flag: every fee draw needs the sponsor's signature. */
export const LSF_REQUIRE_SIGN_FOR_FEE = 0x00010000

/** `Sponsorship` ledger flag: every reserve draw needs the sponsor's signature. */
export const LSF_REQUIRE_SIGN_FOR_RESERVE = 0x00020000

/** `Payment` flag creating the destination account on the sender's reserve. */
export const TF_SPONSOR_CREATED_ACCOUNT = 0x00080000

type TransactorType = Transaction['TransactionType']

/**
 * The transactors whose reserve the protocol lets a sponsor hold
 * (`spfSponsorReserve`). Any other transactor rejects the flag.
 */
export const RESERVE_SPONSORABLE: ReadonlySet<TransactorType> = new Set([
  'AccountSet',
  'CheckCancel',
  'CheckCash',
  'CheckCreate',
  'Clawback',
  'CredentialAccept',
  'CredentialCreate',
  'CredentialDelete',
  'DelegateSet',
  'DepositPreauth',
  'EscrowCancel',
  'EscrowCreate',
  'EscrowFinish',
  'MPTokenAuthorize',
  'MPTokenIssuanceCreate',
  'MPTokenIssuanceDestroy',
  'MPTokenIssuanceSet',
  'Payment',
  'PaymentChannelClaim',
  'PaymentChannelCreate',
  'PaymentChannelFund',
  'SetRegularKey',
  'SignerListSet',
  'SponsorshipTransfer',
  'TrustSet',
])

/** `MPTokenAuthorize` flag: the holder gives up its `MPToken`. */
const TF_MPT_UNAUTHORIZE = 0x1

/**
 * Transactors that always create an entry the submitting account owns, or
 * move one to it (`CredentialAccept`).
 */
const ALWAYS_CREATES: ReadonlySet<TransactorType> = new Set([
  'CheckCreate',
  'CredentialAccept',
  'CredentialCreate',
  'EscrowCreate',
  'MPTokenIssuanceCreate',
  'PaymentChannelCreate',
])

/**
 * Whether a write creates an entry the submitting account owns, and so is
 * reserve-sponsored unless the caller says otherwise. A write that creates
 * nothing (giving up an `MPToken`, an issuer authorizing a holder, deleting a
 * signer list) would still draw on, or need the signature for, the sponsor's
 * reserve allowance if it carried the flag.
 *
 * @param tx - The write.
 * @returns `true` or `false`, or `undefined` when it depends on the ledger: a
 * `TrustSet` with a limit creates an entry only when the caller's side of the
 * line does not hold a reserve yet.
 */
export function createsOwnedEntry(tx: Transaction): boolean | undefined {
  if (ALWAYS_CREATES.has(tx.TransactionType)) {
    return true
  }
  if (tx.TransactionType === 'MPTokenAuthorize') {
    return tx.Holder === undefined && !hasFlag(tx.Flags, TF_MPT_UNAUTHORIZE)
  }
  if (tx.TransactionType === 'DepositPreauth') {
    return tx.Authorize !== undefined || tx.AuthorizeCredentials !== undefined
  }
  if (tx.TransactionType === 'SignerListSet') {
    return tx.SignerQuorum > 0
  }
  if (tx.TransactionType === 'DelegateSet') {
    return tx.Permissions.length > 0
  }
  if (tx.TransactionType === 'TrustSet') {
    return Number(tx.LimitAmount.value) === 0 ? false : undefined
  }
  return false
}

/**
 * Whether a numeric flag is set. Flags given as an object are not set by the
 * SDK's verticals, so they read as unset.
 *
 * @param flags - The transaction's `Flags`.
 * @param flag - The flag bit.
 * @returns `true` when set.
 */
function hasFlag(flags: unknown, flag: number): boolean {
  // eslint-disable-next-line no-bitwise -- Flags are a bitmask.
  return typeof flags === 'number' && (flags & flag) !== 0
}
