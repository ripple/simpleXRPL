import type { AccountObjectType } from 'xrpl'

import type {
  AccountSelector,
  FeeIntent,
  Party,
  ReadAccount,
} from '../domain/index.js'
import type { SponsorableOptions } from '../sponsorship/types.js'

/**
 * The locally-generated credentials returned by `Account.create`. Nothing is
 * written to the ledger; `seed` is the only way to control the account and must
 * be stored securely.
 */
export interface AccountCredentials {
  /** The classic r-address. */
  readonly address: string
  /** The public key (hex). */
  readonly publicKey: string
  /** The private key (hex) — sensitive. */
  readonly privateKey: string
  /** The account seed (secret) — sensitive. */
  readonly seed: string
}

/** Parameters for `Account.createConfidentialKey`. */
export interface CreateConfidentialKeyParams {
  /**
   * The account the new key is for.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** Parameters for `Account.bindConfidentialKey`. */
export interface BindConfidentialKeyParams {
  /** The confidential key's seed, as returned by `createConfidentialKey`. */
  readonly seed: string
  /**
   * The account the key belongs to.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** The outcome of `Account.bindConfidentialKey`. */
export interface BoundConfidentialKey {
  /** The account the key is bound to. */
  readonly account: string
  /** The key's public half (33 bytes, hex), as registered on the ledger. */
  readonly publicKey: string
}

/** Parameters for `Account.fund` (testnet/devnet faucet funding). */
export interface AccountFundParams {
  /** The r-address to fund (typically from `Account.create`). */
  readonly destination: string
}

/** Parameters for `Account.activate` (operator-funded activation). */
export interface AccountActivateParams {
  /** The r-address to activate (typically from `Account.create`). */
  readonly destination: string
  /**
   * XRP to send.
   *
   * @defaultValue The network's base reserve plus a small buffer (so the new
   *   account can afford its own follow-up `defaultRipple` transaction); 1
   *   drop when `sponsored`.
   */
  readonly amount?: string
  /**
   * Create the account on the operator's reserve: the operator keeps the base
   * reserve (it stays locked on the operator's balance) instead of sending
   * it, and is recorded as the account's sponsor. The destination must not
   * exist yet.
   *
   * @defaultValue `false`
   */
  readonly sponsored?: boolean
  /**
   * Enable rippling on the new account (an `AccountSet` it submits). On a
   * sponsored account the operator pays that transaction's fee by co-signing
   * it (a new account has no budget yet), which needs both the operator and
   * the new account on local or external signers.
   *
   * @defaultValue `true`, or `false` when `sponsored`
   */
  readonly defaultRipple?: boolean
}

/** Per-call options shared by the account operations. */
export interface AccountWriteOptions extends SponsorableOptions {
  /** Source account; defaults to the primary signer's primary account. */
  readonly from?: AccountSelector

  /** Fee override. */
  readonly fee?: FeeIntent

  /**
   * A prior submission's `idempotencyKey` (from its result) so a retry resolves
   * to the same submission instead of duplicating it. How completely this
   * de-duplicates is set by the backend — see the note on the result's
   * `idempotencyKey`. Auto-generated when omitted.
   */
  readonly idempotencyKey?: string
  /**
   * Pre-flight the write through Ripple Custody's dry-run before submitting
   * it; a failed pre-flight throws `DryRunFailedError` and nothing is
   * submitted. Overrides the custodian's `defaultDryRun`. Ripple Custody
   * accounts only: other signers reject `dryRun: true`.
   */
  readonly dryRun?: boolean
}

/** Per-call options for `Account.activate`. */
export interface AccountActivateOptions extends AccountWriteOptions {
  /**
   * After the funding payment confirms, propose releasing it if Ripple Custody
   * quarantined it (as it can when the activated account is custodied too);
   * the release intent ids come back on the result as
   * `quarantineReleaseIntentIds`. Proposes only — each release still runs the
   * account's approval policy. Overrides the custodian's
   * `defaultAutoReleaseQuarantine`. Ripple Custody accounts only: other
   * signers ignore it.
   */
  readonly autoReleaseQuarantine?: boolean
}

/**
 * Parameters for `Account.set`. Each flag is a named boolean (`true` enables,
 * `false` disables); combine with the non-flag fields freely. At least one
 * parameter must be provided.
 *
 * A single `AccountSet` can enable at most one flag and disable at most one, so
 * toggling more than one flag in the same direction is rejected — call
 * `set()` once per such change.
 *
 * Any field left unset is **left unchanged** on the account — omitting a flag
 * neither enables nor disables it; the SDK applies no defaults here.
 */
export interface AccountSetParams {
  // Irreversible flags.
  /** Permanently give up the ability to freeze trust lines. */
  readonly noFreeze?: boolean
  /** Permanently allow this issuer to claw back issued tokens. */
  readonly clawbackEnabled?: boolean
  /** Permanently allow trust-line locking. */
  readonly trustLineLocking?: boolean
  /** Permanently disable the master key pair. */
  readonly disableMaster?: boolean

  // Operational flags.
  /** Require holders to be authorized before they can hold issued tokens. */
  readonly requireAuth?: boolean
  /** Require a destination tag on incoming payments. */
  readonly requireDest?: boolean
  /** Enable rippling on trust lines by default. */
  readonly defaultRipple?: boolean
  /** Freeze all trust lines issued by this account. */
  readonly globalFreeze?: boolean
  /** Disallow incoming XRP payments (advisory). */
  readonly disallowXRP?: boolean

  // Non-flag settings.
  /** Transfer fee for issued currencies, as a percentage (0.5 = 0.5%, 0–100). */
  readonly transferRate?: number
  /** Tick size for offers (3–15, or 0 to disable). */
  readonly tickSize?: number
  /** The account domain (plain string; hex-encoded on the ledger). */
  readonly domain?: string
}

/** Parameters for `Account.setRegularKey`. */
export interface SetRegularKeyParams {
  /**
   * The regular key to set, as an r-address or a Ripple Custody account or
   * endpoint by id (`{ accountId }` / `{ endpointId }`); omit to remove the
   * current key. An endpoint that carries a destination tag is refused: the
   * tag marks an address many parties share.
   */
  readonly regularKey?: Party
}

/** Parameters for `Account.depositPreauth`. */
export interface DepositPreauthParams {
  /**
   * The account to preauthorize for deposits: an r-address, or a Ripple
   * Custody account or endpoint by id (`{ accountId }` / `{ endpointId }`).
   */
  readonly authorize?: Party
  /** The account to remove preauthorization from, given the same way. */
  readonly unauthorize?: Party
}

/** Parameters for {@link AccountVertical.retrieve}. */
export interface AccountRetrieveParams {
  /**
   * The account to read.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** A shaped account snapshot (from `account_info`). */
export interface AccountData {
  /** The account's r-address. */
  readonly address: string
  /** The XRP balance (converted from drops). */
  readonly xrpBalance: string
  /** The account sequence number. */
  readonly sequence: number
  /** The number of owned ledger objects (drives the reserve). */
  readonly ownerCount: number
  /** Account flags as booleans, as reported by `account_flags`. */
  readonly flags: Readonly<Record<string, boolean>>
  /** The account holding this account's base reserve, or `null` when it holds its own. */
  readonly sponsor: string | null
  /** How many of the account's entries another account holds the reserve for. */
  readonly sponsoredOwnerCount: number
  /** How many other accounts' entries this account holds the reserve for. */
  readonly sponsoringOwnerCount: number
  /** How many accounts this account holds the base reserve for. */
  readonly sponsoringAccountCount: number
  /**
   * The XRP the account must keep, and what it is for, with sponsorship
   * counted in. Absent when the server reports no reserve amounts.
   */
  readonly reserve?: AccountReserve
}

/**
 * The XRP an account must keep (XRP strings). Sponsorship moves reserve from
 * the sponsee to the sponsor: a sponsored account's base reserve is its
 * sponsor's, and so is the reserve of each sponsored entry.
 */
export interface AccountReserve {
  /** The account's own base reserve; `'0'` when a sponsor holds it. */
  readonly base: string
  /** The reserve for the entries it owns less those sponsored, plus those it sponsors. */
  readonly owner: string
  /** The base reserves of the accounts it sponsors. */
  readonly sponsoring: string
  /** The sum of the three. */
  readonly total: string
}

/** Parameters for {@link AccountVertical.listSponsored}. */
export interface AccountListSponsoredParams {
  /**
   * The account whose sponsored entries to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** One ledger entry an account owns whose reserve another account holds. */
export interface SponsoredEntry {
  /** The entry's type (`RippleState`, `MPToken`, `Credential`...). */
  readonly type: string
  /** The entry's ledger index (usable as `objectID`). */
  readonly index: string
  /** The account holding its reserve. */
  readonly sponsor: string
  /** The entry as the ledger returns it. */
  readonly entry: Readonly<Record<string, unknown>>
}

/** Result of {@link AccountVertical.listSponsored}. */
export interface AccountListSponsoredResult {
  /** The sponsored entries. */
  readonly data: SponsoredEntry[]
}

/** Parameters for {@link AccountVertical.listSponsoring}. */
export interface AccountListSponsoringParams {
  /**
   * The sponsor whose sponsored entries to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
  /**
   * Only entries of this type, named as `account_objects` names them
   * (`'mptoken'`, `'state'`, `'credential'`...).
   */
  readonly type?: AccountObjectType
  /**
   * Only the entries that stop a sponsored owner from deleting its account.
   *
   * @defaultValue `false`
   */
  readonly deletionBlockersOnly?: boolean
}

/** One ledger entry, or account, whose reserve an account holds. */
export interface SponsoringEntry {
  /** The entry's type (`AccountRoot`, `RippleState`, `MPToken`...). */
  readonly type: string
  /** The entry's ledger index. */
  readonly index: string
  /**
   * The account that owns the entry, or the sponsored account itself for an
   * `AccountRoot`. `null` when the entry does not name its owner (a
   * `SignerList`).
   */
  readonly owner: string | null
  /** The entry as the ledger returns it. */
  readonly entry: Readonly<Record<string, unknown>>
}

/** Result of {@link AccountVertical.listSponsoring}. */
export interface AccountListSponsoringResult {
  /** The entries and accounts the account sponsors. */
  readonly data: SponsoringEntry[]
}

/** Result of {@link AccountVertical.retrieve}. */
export interface AccountRetrieveResult {
  /** The point-in-time account snapshot. */
  readonly data: AccountData
}

/** Parameters for {@link AccountVertical.listOffers}. */
export interface AccountListOffersParams {
  /**
   * The account whose offers to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}
