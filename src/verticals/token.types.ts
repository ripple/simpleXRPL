import type { MPTokenMetadata } from 'xrpl'

import type { Amount } from '../amount/index.js'
import type {
  AccountSelector,
  FeeIntent,
  Party,
  ReadAccount,
} from '../domain/index.js'
import type { SponsorableOptions } from '../sponsorship/types.js'

import type { ConfidentialBalanceCiphertexts } from './token.confidential.types.js'

/** Per-call options shared by the token operations. */
export interface TokenWriteOptions extends SponsorableOptions {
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

/**
 * Per-call options for the confidential token operations. They take no
 * `sponsor`: a sponsored confidential operation is not supported yet.
 */
export type TokenConfidentialWriteOptions = Omit<TokenWriteOptions, 'sponsor'>

/** Per-call options for {@link Token.transfer}. */
export interface TokenTransferOptions extends TokenWriteOptions {
  /**
   * After the transfer confirms, propose releasing any of its transfers that
   * Ripple Custody quarantined; the release intent ids come back on the
   * result as `quarantineReleaseIntentIds`. Proposes only — each release
   * still runs the account's approval policy. Overrides the custodian's
   * `defaultAutoReleaseQuarantine`. Ripple Custody accounts only: other
   * signers ignore it.
   */
  readonly autoReleaseQuarantine?: boolean
}

/**
 * Capability flags for an MPT issuance. Every flag is optional; any flag left
 * unset takes the SDK default below (a fully capable, transferable token).
 * These capabilities are **permanent** once the issuance is created.
 */
export interface TokenIssueFlags {
  /**
   * The issuer can lock the token (globally or per-holder).
   *
   * @defaultValue `true`
   */
  readonly canLock?: boolean
  /**
   * Holders must be authorized before they can hold the token (allow-listing).
   *
   * @defaultValue `false`
   */
  readonly requireAuth?: boolean
  /**
   * The token can be used in escrows.
   *
   * @defaultValue `true`
   */
  readonly canEscrow?: boolean
  /**
   * The token can be traded on the DEX.
   *
   * @defaultValue `true`
   */
  readonly canTrade?: boolean
  /**
   * The token can be transferred between holders.
   *
   * @defaultValue `true`
   */
  readonly canTransfer?: boolean
  /**
   * The issuer can claw back the token.
   *
   * @defaultValue `true`
   */
  readonly canClawback?: boolean
}

/** Parameters for `Token.issue`. */
export interface TokenIssueParams {
  /**
   * Decimal places between display value and base units.
   *
   * @defaultValue `2`
   */
  readonly assetScale?: number
  /**
   * Maximum issuable amount, in base units.
   *
   * @defaultValue Uncapped — the protocol maximum (no `MaximumAmount` is set).
   */
  readonly maximumAmount?: string
  /**
   * Transfer fee on secondary sales, as a percentage (0.5 = 0.5%, range 0–50).
   *
   * @defaultValue `0` — no transfer fee.
   */
  readonly transferFee?: number
  /**
   * Token metadata (required): a structured object (encoded per the XLS-89
   * standard) or a raw string (UTF-8 hex-encoded as-is). Either way it is
   * validated against XLS-89; non-adherence is rejected. There is no default —
   * the SDK never substitutes placeholder metadata.
   *
   * @see {@link https://github.com/XRPLF/XRPL-Standards/tree/master/XLS-0089-multi-purpose-token-metadata-schema | XLS-89: Multi-Purpose Token Metadata Schema}
   */
  readonly metadata: MPTokenMetadata | string
  /**
   * Capability flags. Any flag omitted (or the whole object omitted) takes the
   * per-flag SDK default; see {@link TokenIssueFlags}.
   *
   * @defaultValue `{ canLock: true, requireAuth: false, canEscrow: true, canTrade: true, canTransfer: true, canClawback: true }`
   */
  readonly flags?: TokenIssueFlags
  /**
   * Let holders keep confidential balances of this token: amounts they hold
   * and send are encrypted on the ledger. This is the issuer's permission;
   * each holder opts in with `Token.convertToConfidential`. The issuer itself
   * cannot hold a confidential balance of its own token. Cannot be combined
   * with a `transferFee`. For accounts signed locally, by an external
   * (KMS/HSM) signer, or by Ripple Custody.
   *
   * When `true`, `issue` submits a second transaction that registers the
   * encryption keys below.
   *
   * @defaultValue `false`
   */
  readonly allowConfidentialBalance?: boolean
  /**
   * The issuer's confidential public key (33 bytes, hex), for a token with
   * `allowConfidentialBalance`. Every holder's balance is mirrored under it,
   * and `Token.confidentialClawback` needs the matching secret. It cannot be
   * replaced once registered.
   *
   * @defaultValue The issuer account's confidential key: the one bound on
   * this client, or the one Ripple Custody holds for the account.
   */
  readonly issuerEncryptionKey?: string
  /**
   * An auditor's confidential public key (33 bytes, hex), for a token with
   * `allowConfidentialBalance`. Balances are also mirrored under it so the
   * auditor can read them. It cannot be added after issuance.
   *
   * @defaultValue No auditor.
   */
  readonly auditorEncryptionKey?: string
}

/** Parameters for `Token.authorize` / `Token.unauthorize` (calling account). */
export interface TokenAuthorizeParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
}

/** Parameters for `Token.grantHolder` / `Token.revokeHolder` (issuer-side). */
export interface TokenHolderParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /**
   * The holder to grant or revoke: an r-address, or a Ripple Custody account
   * or endpoint by id (`{ accountId }` / `{ endpointId }`).
   */
  readonly holder: Party
}

/** Parameters for `Token.lock` / `Token.unlock`. */
export interface TokenLockParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /**
   * A specific holder to (un)lock, as an r-address or a Ripple Custody
   * account or endpoint by id; omit to affect the whole issuance.
   */
  readonly holder?: Party
}

/** Parameters for `Token.destroy`. */
export interface TokenDestroyParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
}

/** Parameters for `Token.transfer`. */
export interface TokenTransferParams {
  /**
   * The recipient: an r-address, or a Ripple Custody account or endpoint by
   * id (`{ accountId }` / `{ endpointId }`), which only a Ripple Custody
   * source account can resolve.
   */
  readonly to: Party
  /** The MPT amount to send (its asset must be an MPT). */
  readonly amount: Amount
  /**
   * Destination tag for the payment. A Ripple Custody endpoint's own tag is
   * applied when this is left out; a different value here is refused.
   */
  readonly destinationTag?: number
}

/** Parameters for `Token.clawback`. */
export interface TokenClawbackParams {
  /**
   * The holder whose balance is reclaimed to the issuer: an r-address, or a
   * Ripple Custody account or endpoint by id.
   */
  readonly holder: Party
  /** The MPT amount to claw back (its asset must be an MPT). */
  readonly amount: Amount
}

/** Output attached to a `Token.issue` result. */
export interface TokenIssueIntent {
  /** The id of the newly created MPT issuance. */
  readonly mptIssuanceId: string
  /**
   * The transaction that registered the encryption keys, for a token issued
   * with `allowConfidentialBalance`. The result's own `txHash` is the
   * transaction that created the issuance.
   */
  readonly confidentialKeysTxHash?: string
}

/** An MPT issuance's capability flags, decoded to booleans. */
export interface TokenFlags {
  /** The issuer can lock the token. */
  readonly canLock: boolean
  /** Holders must be authorized before holding. */
  readonly requireAuth: boolean
  /** The token can be used in escrows. */
  readonly canEscrow: boolean
  /** The token can be traded on the DEX. */
  readonly canTrade: boolean
  /** The token can be transferred between holders. */
  readonly canTransfer: boolean
  /** The issuer can claw back the token. */
  readonly canClawback: boolean
}

/** A shaped MPT issuance (from `ledger_entry`). */
export interface TokenData {
  /** The MPT issuance id. */
  readonly tokenID: string
  /** The issuer r-address. */
  readonly issuer: string
  /** Decimal places between display value and base units. */
  readonly assetScale: number
  /** Maximum issuable amount (base units), if capped. */
  readonly maximumAmount?: string
  /** Amount currently in circulation (base units). */
  readonly outstandingAmount: string
  /** Secondary-transfer fee, as a percentage. */
  readonly transferFee: number
  /** Capability flags. */
  readonly flags: TokenFlags
  /** Decoded XLS-89 metadata, if present and well-formed. */
  readonly metadata?: MPTokenMetadata
  /** Whether holders may keep confidential balances of this token. */
  readonly canHoldConfidentialBalance: boolean
  /** Amount currently held in confidential balances (base units). */
  readonly confidentialOutstandingAmount: string
  /** The issuer's confidential public key (hex), once registered. */
  readonly issuerEncryptionKey?: string
  /** The auditor's confidential public key (hex), if one is registered. */
  readonly auditorEncryptionKey?: string
  /**
   * The account holding the issuance's reserve, or `null` when the issuer
   * carries its own.
   */
  readonly sponsor: string | null
}

/** Parameters for {@link Token.retrieve}. */
export interface TokenRetrieveParams {
  /** The MPT issuance id to fetch. */
  readonly mptIssuanceId: string
}

/** Result of {@link Token.retrieve}. */
export interface TokenRetrieveResult {
  /** The queried MPT issuance id. */
  readonly tokenID: string
  /** The issuance snapshot, or `undefined` if no such issuance exists. */
  readonly data: TokenData | undefined
}

/** An entry in {@link Token.list}: a full issuance (issuer) or a holding. */
export interface TokenListEntry {
  /** The MPT issuance id. */
  readonly tokenID: string
  /**
   * The account's public balance (present for `role: 'holder'`). A
   * confidential balance is not included; read it with
   * `Token.retrieveConfidentialBalance`.
   */
  readonly balance?: string
  /**
   * The account holding the reserve of the account's `MPToken`, or `null`
   * when the account carries its own (present for `role: 'holder'`; an
   * issuance's sponsor is on `issuance`).
   */
  readonly sponsor?: string | null
  /**
   * Whether the account has a confidential balance of this token set up
   * (present for `role: 'holder'`). The amount is not decrypted here.
   */
  readonly hasConfidentialBalance?: boolean
  /** The account's registered confidential public key (hex), once it has one. */
  readonly holderEncryptionKey?: string
  /** How many times the account's spendable confidential balance has changed. */
  readonly confidentialBalanceVersion?: number
  /** The confidential balance ciphertexts as stored, once it has any. */
  readonly raw?: ConfidentialBalanceCiphertexts
  /** The full issuance snapshot (present for `role: 'issuer'`). */
  readonly issuance?: TokenData
}

/** Parameters for {@link Token.list}. */
export interface TokenListParams {
  /**
   * List tokens the account `holder`s or `issuer`d.
   *
   * @defaultValue `'holder'`
   */
  readonly role?: 'holder' | 'issuer'
  /**
   * The account to query; defaults to the primary signer's account.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** Result of {@link Token.list}: `tokens[i]` corresponds to `data[i]`. */
export interface TokenListResult {
  /** The MPT issuance id of each token. */
  readonly tokens: readonly string[]
  /** The shaped entries. */
  readonly data: readonly TokenListEntry[]
}
