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

/**
 * The transactors that create a ledger entry the submitting account owns, and
 * so are reserve-sponsored unless the caller says otherwise. The rest of
 * {@link RESERVE_SPONSORABLE} accept the flag but create nothing for the
 * caller, and setting it there would still draw on (or need the signature
 * for) the sponsor's reserve allowance.
 */
const CREATES_OWNED_ENTRY: ReadonlySet<TransactorType> = new Set([
  'CheckCreate',
  'CredentialAccept',
  'CredentialCreate',
  'DelegateSet',
  'DepositPreauth',
  'EscrowCreate',
  'MPTokenAuthorize',
  'MPTokenIssuanceCreate',
  'PaymentChannelCreate',
  'SignerListSet',
  'TrustSet',
])

/**
 * Whether the reserve flag is on when the caller does not say.
 *
 * @param transactor - The transaction type.
 * @returns `true` when the transactor creates an entry the caller owns.
 */
export function reserveByDefault(transactor: TransactorType): boolean {
  return CREATES_OWNED_ENTRY.has(transactor)
}
