import type { Amount } from '../amount/index.js'
import type { ReadAccount } from '../domain/index.js'

/** Parameters for {@link Token.enableConfidential}. */
export interface TokenEnableConfidentialParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /**
   * The issuer's confidential public key (33 bytes, hex). Every holder's
   * balance is mirrored under it, and `Token.confidentialClawback` needs the
   * matching secret. It cannot be replaced once registered.
   *
   * @defaultValue The confidential key bound to the issuer account on this client.
   */
  readonly issuerEncryptionKey?: string
  /**
   * An auditor's confidential public key (33 bytes, hex). Balances are also
   * mirrored under it so the auditor can read them. It can only be registered
   * together with the issuer's key, never added afterwards.
   *
   * @defaultValue No auditor.
   */
  readonly auditorEncryptionKey?: string
}

/** Output attached to a {@link Token.enableConfidential} result. */
export interface TokenEnableConfidentialIntent {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** The issuer public key that was registered. */
  readonly issuerEncryptionKey: string
  /** The auditor public key that was registered, if any. */
  readonly auditorEncryptionKey?: string
}

/** Parameters for {@link Token.convertToConfidential}. */
export interface TokenConvertToConfidentialParams {
  /**
   * The MPT amount to move from the public balance into the confidential one.
   * A value of `'0'` moves nothing and only registers the account's
   * confidential key, which is what lets it receive confidential transfers.
   */
  readonly amount: Amount
}

/** Output attached to a {@link Token.convertToConfidential} result. */
export interface TokenConvertToConfidentialIntent {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** The amount converted, in display units. */
  readonly amount: string
  /** Whether this call registered the account's confidential key. */
  readonly keyRegistered: boolean
  /**
   * The hash of the transaction that registered the key, when that took one
   * of its own ahead of the conversion. Present only for an account whose
   * signer holds the key, as Ripple Custody does, on its first conversion.
   */
  readonly keyRegistrationTxHash?: string
}

/** Parameters for {@link Token.mergeInbox}. */
export interface TokenMergeInboxParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
}

/** Parameters for {@link Token.confidentialTransfer}. */
export interface TokenConfidentialTransferParams {
  /** Destination r-address. It must already have a confidential balance. */
  readonly to: string
  /** The MPT amount to send; it is hidden on the ledger. */
  readonly amount: Amount
  /** Destination tag, when the destination requires one. */
  readonly destinationTag?: number
  /**
   * Fold received funds into the spendable balance first, in a separate
   * transaction, when the account's inbox holds any. Only the spendable
   * balance can be sent.
   *
   * Not available inside a Batch, where nothing is merged automatically:
   * queue `token.mergeInbox` ahead of this operation instead.
   *
   * @defaultValue `true`
   */
  readonly mergeFirst?: boolean
  /**
   * A ticket of the sending account for the transfer to use in place of a
   * sequence number. Only for a transfer queued in a Batch from an account
   * whose signer holds its confidential key (a Ripple Custody account): the
   * proof is bound to a ticket there, and one is created for the transfer
   * when none is given. Pass one to reuse tickets the account already has.
   */
  readonly ticketSequence?: number
}

/** Output attached to a {@link Token.confidentialTransfer} result. */
export interface TokenConfidentialTransferIntent {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** Destination r-address. */
  readonly to: string
  /** The amount sent, in display units. */
  readonly amount: string
  /** The inbox merge that ran first, when one was needed. */
  readonly mergeTxHash?: string
}

/** Parameters for {@link Token.convertToPublic}. */
export interface TokenConvertToPublicParams {
  /** The MPT amount to move back into the public balance. */
  readonly amount: Amount
  /**
   * Fold received funds into the spendable balance first, in a separate
   * transaction, when the account's inbox holds any. Only the spendable
   * balance can be converted back.
   *
   * Not available inside a Batch, where nothing is merged automatically:
   * queue `token.mergeInbox` ahead of this operation instead.
   *
   * @defaultValue `true`
   */
  readonly mergeFirst?: boolean
}

/** Output attached to a {@link Token.convertToPublic} result. */
export interface TokenConvertToPublicIntent {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** The amount converted back, in display units. */
  readonly amount: string
  /** The inbox merge that ran first, when one was needed. */
  readonly mergeTxHash?: string
}

/** Parameters for {@link Token.confidentialClawback}. */
export interface TokenConfidentialClawbackParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** The holder whose whole confidential balance is burned. */
  readonly holder: string
  /**
   * Lock the holder first, in a separate transaction, so the balance cannot
   * change between reading it and clawing it back. The holder stays locked
   * afterwards; release it with `Token.unlock`.
   *
   * Not available inside a Batch, where nothing is locked automatically:
   * queue `token.lock` ahead of this operation instead.
   *
   * @defaultValue `true` when the issuance can be locked, else `false`.
   */
  readonly lockHolderFirst?: boolean
}

/** Output attached to a {@link Token.confidentialClawback} result. */
export interface TokenConfidentialClawbackIntent {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** The holder whose confidential balance was burned. */
  readonly holder: string
  /** The amount burned, in base units. */
  readonly amount: string
  /** The lock that ran first, when the holder was not already locked. */
  readonly lockTxHash?: string
}

/** Parameters for {@link Token.retrieveConfidentialBalance}. */
export interface TokenConfidentialBalanceParams {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /**
   * The holder to read.
   *
   * @defaultValue The primary signer's account.
   */
  readonly holder?: ReadAccount
}

/** A holding's confidential balance fields as stored: ciphertexts, in hex. */
export interface ConfidentialBalanceCiphertexts {
  /** The spendable balance, under the holder's key. */
  readonly spending?: string
  /** Funds received and not yet merged, under the holder's key. */
  readonly inbox?: string
  /** Spendable plus inbox, under the issuer's key. */
  readonly issuerEncryptedBalance?: string
  /** Spendable plus inbox, under the auditor's key. */
  readonly auditorEncryptedBalance?: string
}

/** Whose key a confidential balance was decrypted with. */
export type ConfidentialBalanceViewer = 'holder' | 'issuer' | 'auditor'

/** A holding's confidential balance. Amounts are in base units. */
export interface TokenConfidentialBalanceData {
  /** The spendable balance. Known to the holder only. */
  readonly spending?: string
  /** Funds received and not yet merged. Known to the holder only. */
  readonly inbox?: string
  /**
   * Spendable plus inbox. `undefined` when this client holds none of the
   * keys the balance is encrypted under, or the holder's signer reported
   * only one of the two.
   */
  readonly total?: string
  /** How many times the spendable balance has changed. */
  readonly version: number
  /** Whose key decrypted the balance, or `undefined` if none could. */
  readonly decryptedAs?: ConfidentialBalanceViewer
  /** The holder's registered confidential public key, once it has one. */
  readonly holderEncryptionKey?: string
  /** The ciphertexts as stored, for decrypting somewhere else. */
  readonly raw: ConfidentialBalanceCiphertexts
}

/** Result of {@link Token.retrieveConfidentialBalance}. */
export interface TokenConfidentialBalanceResult {
  /** The queried MPT issuance id. */
  readonly tokenID: string
  /** The holder that was read. */
  readonly holder: string
  /** The balance, or `undefined` if the account does not hold the token. */
  readonly data: TokenConfidentialBalanceData | undefined
}
