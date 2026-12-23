import type {
  Batch,
  BatchSigner,
  ConfidentialBatchOperation,
  SponsorSignature,
  Transaction,
  TxResponse,
} from 'xrpl'

import type { LedgerPort } from '../ports/ledger.js'

import type { SignerCapabilities } from './capabilities.js'

/**
 * The signing backend a custodian adapts.
 */
export type CustodianKind =
  'local' | 'ripple-custody' | 'palisade-custody' | 'external'

/**
 * A custodian's opaque native identifier for an account: a string for
 * account-id custodians, a vault/wallet pair for vault-based custodians, and
 * absent for local wallets. Read only by the owning custodian.
 */
export type CustodianRef =
  string | { readonly vaultId: string; readonly walletId: string }

/**
 * A minimal reference to an account: its r-address plus the owning custodian's
 * native identifier, if any.
 */
export interface AccountRef {
  /** The XRPL r-address — the canonical key the core and verticals use. */
  readonly address: string

  /** The owning custodian's native id, opaque to everything but that custodian. */
  readonly custodianRef?: CustodianRef
}

/**
 * A discovered account, keyed by r-address, with a back-reference to the
 * custodian that owns and signs for it.
 */
export interface Account extends AccountRef {
  /** Custodian-side alias, when the backend exposes one. */
  readonly alias?: string

  /**
   * The custodian-specific ledger id backing this address, when the backend
   * needs one disambiguated (e.g. Ripple Custody's multi-ledger Vault
   * accounts, which carry no ledger default of their own).
   */
  readonly ledgerId?: string

  /**
   * The XRPL network this account record is scoped to, as the `network_id` a
   * node reports via `server_info` (Mainnet 0, Testnet 1, Devnet 2). The client
   * uses it to pick, among several records for one r-address, the one matching
   * the network it is connected to. `undefined` for network-agnostic holders
   * (a local wallet key works on any network) and for backends that expose no
   * network id.
   */
  readonly networkId?: number

  /**
   * The account's XRPL public key (hex), when the custodian exposes it. Used to
   * populate `SigningPubKey` on transactions signed by a backend that returns
   * only the signature (e.g. Palisade's raw sign-only path).
   */
  readonly publicKey?: string

  /** The custodian that discovered and signs for this account. */
  readonly signer: Custodian

  /** Optional, advisory-only metadata. */
  readonly metadata?: {
    readonly kind?: CustodianKind
    readonly tags?: readonly string[]
  }
}

/**
 * Caller-facing way to choose the source account for an operation: a bare
 * address, an explicit address, a custodian's own account id (Ripple Custody's
 * `accountId`), or a signer (optionally narrowed to one of its accounts).
 */
export type AccountSelector =
  | string
  | { readonly address: string }
  | { readonly accountId: string }
  | { readonly signer: Custodian; readonly account?: string }

/**
 * The account a read looks at: an XRPL r-address, or the custodian's own
 * account id (a Ripple Custody `accountId`) of one of the client's accounts.
 */
export type ReadAccount = string | { readonly accountId: string }

/**
 * A custodian's own reference to the other party of a write, used in place of
 * an XRPL address: one of its accounts (`accountId`) or one of its address-book
 * endpoints (`endpointId`). Only Ripple Custody has these today.
 */
export type PartyRef =
  { readonly accountId: string } | { readonly endpointId: string }

/**
 * The other party of a write (a recipient, a holder, an account to
 * authorize): an XRPL r-address, or a {@link PartyRef} the source account's
 * custodian resolves to one.
 *
 * A reference is looked up when the write is called, so the transaction is
 * always built and validated with the address. Where the custodian's own
 * operation can name the account or endpoint, it is sent the reference, and
 * its policies and records see that and not a bare address.
 */
export type Party = string | PartyRef

/** What a custodian resolved a {@link PartyRef} to. */
export interface ResolvedParty {
  /** The XRPL r-address the reference stands for. */
  readonly address: string

  /**
   * The destination tag the reference carries, if any (a Ripple Custody
   * endpoint can have one). Custody does not add it to a payment itself, so
   * the SDK does.
   */
  readonly destinationTag?: number
}

/** The transaction fields a {@link PartyRef} can stand in for. */
export type PartyField =
  'Destination' | 'Holder' | 'Authorize' | 'Unauthorize' | 'Owner'

/**
 * A {@link PartyRef} together with the address it was resolved to. The two
 * travel as a pair so that whoever sends the reference on can check it still
 * belongs to the address in the transaction.
 */
export interface BoundPartyRef {
  /** The reference the caller passed. */
  readonly ref: PartyRef

  /** The XRPL r-address it was resolved to, as the transaction carries it. */
  readonly address: string
}

/**
 * The references a transaction's addresses were resolved from, by the field
 * each one filled. The transaction itself carries only the addresses; a
 * custodian that can name the account or endpoint in its own operation reads
 * the reference from here, and refuses one whose address is not the
 * transaction's.
 */
export type PartyRefs = Readonly<Partial<Record<PartyField, BoundPartyRef>>>

/**
 * A signed transaction ready to submit to xrpld.
 */
export interface SignedEnvelope {
  /** The signed transaction blob (hex). */
  readonly txBlob: string

  /** The transaction hash, when the backend returns it. */
  readonly hash?: string
}

/**
 * A normalized, optional fee intent. The public surface never takes raw drops;
 * each path translates this to its backend's fee model.
 */
export interface FeeIntent {
  /** Priority tier; backends that cannot honor it auto-price and warn. */
  readonly priority?: 'low' | 'medium' | 'high'

  /** The maximum fee cap, in drops — the common contract across all paths. */
  readonly maxFeeDrops?: string
}

/**
 * Per-submission context threaded through the pipeline to the custodian.
 */
export interface SubmissionContext {
  /** The resolved source account the transaction acts on. */
  readonly account: Account

  /** The shared ledger connection the custodian submits through. */
  readonly ledger: LedgerPort

  /** Optional fee override; falls back to the custodian's configured default. */
  readonly fee?: FeeIntent

  /** Pre-flight the write through the backend's dry-run, where supported. */
  readonly dryRun?: boolean

  /** Return a handle instead of blocking until the transaction is terminal. */
  readonly async?: boolean

  /**
   * Stable, client-generated id that lets a retry resolve to the same
   * submission rather than duplicating it. De-duplication is enforced by the
   * backend and its coverage varies — see
   * {@link SubmissionResultFields.idempotencyKey}.
   */
  readonly idempotencyKey?: string

  /** Human-readable approval metadata stamped on custody intents. */
  readonly customProperties?: Record<string, unknown>

  /** How long to wait before handing control back to the caller. */
  readonly timeoutMs?: number

  /**
   * Per-call override for auto-releasing quarantined transfers a token movement
   * produces (Ripple Custody only). Falls back to the custodian's configured
   * default when omitted; a backend without the feature ignores it.
   */
  readonly autoReleaseQuarantine?: boolean

  /**
   * The custodian references the transaction's addresses were resolved from
   * (see {@link PartyRefs}). Resolved by this account's own custodian; a
   * backend with no such references never receives any.
   */
  readonly partyRefs?: PartyRefs

  /**
   * The sponsor's account, when a sponsored write needs its co-signature (no
   * budget covers it). The account's signer signs first; the sponsor's
   * signer then adds `SponsorSignature`. Set only for local and external
   * signers, which sign the SDK's transaction themselves.
   */
  readonly sponsorCosigner?: Account
}

/**
 * Custodian-native transaction result, refined to the generated wire schema in
 * the Custody adapter work; opaque to the core today.
 */
export type CustodyTransactionResult = unknown

/**
 * Palisade-native transaction result, refined to the generated wire schema in
 * the Palisade adapter work; opaque to the core today.
 */
export type PalisadeTransactionResult = unknown

/**
 * Fields shared by every {@link SubmissionResult} variant.
 */
export interface SubmissionResultFields<T> {
  /** Vertical-specific output (e.g. a minted token id). */
  readonly intent: T

  /** Custodian intent id, when the path produced one. */
  readonly intentId?: string

  /** XRPL transaction hash once the transaction is on-ledger. */
  readonly txHash?: string

  /**
   * The stable, client-generated id (a UUIDv7) this submission carried.
   * Re-submitting with the same id lets a retry resolve to the same submission
   * rather than creating a duplicate; pass it back as an operation's
   * `idempotencyKey` to retry safely.
   *
   * How completely the key de-duplicates depends on the backend:
   * - **Local (`xrpld`):** no custodian de-duplication layer. A re-submit with
   *   the same key builds a distinct transaction — safety rests on the
   *   operation being idempotent and on `LastLedgerSequence` bounding it, so
   *   wait for a transaction to reach a terminal on-ledger state before
   *   retrying.
   * - **Ripple Custody:** de-duplicated at the intent layer for every
   *   operation. A re-submit with a used key resolves to the existing intent
   *   transparently (the SDK absorbs the custodian's conflict response).
   * - **Palisade:** de-duplicated only on the payment path (`xrp.transfer`,
   *   `iou.transfer`) — the sole operation whose wire schema carries the key.
   *   Other operations (account settings, trust lines, offers) are NOT
   *   de-duplicated custodian-side, so re-submitting one can apply it twice;
   *   retry those only once the prior attempt is known to be provably dead.
   */
  readonly idempotencyKey?: string

  /**
   * Release intents auto-proposed for transfers this transaction produced that
   * compliance quarantined (Ripple Custody, when auto-release is enabled). Each
   * is a governed intent still subject to the account's approval policy — the
   * ids let the caller track them to execution. Absent/empty when the feature
   * is off, the transactor moves no tokens, or nothing was quarantined.
   */
  readonly quarantineReleaseIntentIds?: readonly string[]

  /**
   * Who paid for a sponsored write and how it was authorized; absent when the
   * write named no sponsor. It states what the submitted transaction asked
   * for (its `Sponsor` and `SponsorFlags`), which the ledger applies in full
   * or not at all: a write that lands successfully drew exactly this.
   */
  readonly sponsorship?: SponsorshipSummary
}

/** How a sponsored write was paid for (see {@link SubmissionResultFields.sponsorship}). */
export interface SponsorshipSummary {
  /** The sponsor's address. */
  readonly sponsor: string

  /** Whether the sponsor paid the transaction fee. */
  readonly feePaid: boolean

  /** Whether the sponsor holds the reserve of the entry the write created. */
  readonly reserveCovered: boolean

  /**
   * How the sponsor authorized it: `'pool'` drew on a budget it funded with
   * `sponsorship.create`, `'cosigned'` carried the sponsor's own signature.
   * A budget's limits govern a co-signed write too.
   */
  readonly source: 'pool' | 'cosigned'
}

/**
 * The discriminated-union result every write resolves to, tagged by `source`
 * with the backend-specific response preserved verbatim.
 */
export type SubmissionResult<T = unknown> =
  | (SubmissionResultFields<T> & {
      readonly source: 'xrpld'
      readonly response: TxResponse
    })
  | (SubmissionResultFields<T> & {
      readonly source: 'custody'
      readonly response: CustodyTransactionResult
    })
  | (SubmissionResultFields<T> & {
      readonly source: 'palisade'
      readonly response: PalisadeTransactionResult
    })

/**
 * Handle returned by an async submission, used to poll or wait for a terminal
 * state without holding the original request open.
 */
export interface SubmissionHandle {
  /** The custodian kind that owns the underlying intent or transaction. */
  readonly kind: CustodianKind

  /** Custodian-native id (intent id), or the XRPL transaction hash for local. */
  readonly id: string

  /** The custodian that produced this handle. */
  readonly custodian: Custodian

  /** A non-blocking snapshot of the current state. */
  readonly poll: () => Promise<SubmissionResult>

  /** Block until terminal state or the timeout (defaults to the custodian's). */
  readonly wait: (timeoutMs?: number) => Promise<SubmissionResult>

  /** Cancel the pending intent where the backend supports it. */
  readonly cancel?: () => Promise<void>

  /**
   * How a sponsored write is paid for; absent when it named no sponsor. The
   * results `poll` and `wait` return carry it too.
   */
  readonly sponsorship?: SponsorshipSummary
}

/**
 * A request for one account's co-signature on a multi-account Batch.
 */
export interface BatchSignRequest {
  /**
   * The outer Batch, fully autofilled: its sequence, flags and inner
   * transactions are final, since the co-signature covers all of them.
   */
  readonly batch: Batch

  /** The inner-transaction account this signature is given on behalf of. */
  readonly account: Account
}

/**
 * A request for a sponsor's co-signature on a transaction its sponsee has
 * already signed.
 */
export interface SponsorSignRequest {
  /** The sponsee-signed transaction, naming the sponsor in `Sponsor`. */
  readonly transaction: Transaction

  /** The sponsor's account, held by the custodian asked to sign. */
  readonly account: Account
}

/**
 * A request to submit a whole Batch through a backend that builds and submits
 * the Batch transaction itself (see {@link Custodian.submitBatch}).
 */
export interface BatchSubmitRequest {
  /**
   * The outer Batch as the caller described it: the submitting account, the
   * mode flag and the inner transactions in order. It is not autofilled, so
   * the backend decides how sequence numbers and the fee are assigned.
   */
  readonly batch: Batch

  /**
   * The accounts, other than the submitter, that must co-sign the Batch.
   * Empty when every inner transaction belongs to the submitter.
   */
  readonly cosigners: readonly Account[]

  /** The submission context; `context.account` is the submitting account. */
  readonly context: SubmissionContext

  /**
   * The Batch's operations in order, given only when some of them are
   * confidential token operations the backend builds itself, with a key it
   * holds. Each entry is one of `batch`'s inner transactions or such an
   * operation; `batch` then holds just the inner transactions, in the same
   * relative order, and is not the whole Batch.
   */
  readonly operations?: readonly BatchRequestOperation[]

  /**
   * The custodian references each operation's addresses were resolved from,
   * index-aligned with the Batch's operations (`operations` when given, else
   * `batch`'s inner transactions). An entry is `undefined` when that
   * operation used none, or when its references belong to a different
   * custodian than the one submitting.
   */
  readonly partyRefs?: ReadonlyArray<PartyRefs | undefined>
}

/**
 * Drop the confidential keypair from each kind of operation.
 *
 * @typeParam T - The operations, with their keypairs.
 */
type WithoutKeypair<T> = T extends unknown
  ? Omit<T, 'holderKeypair' | 'senderKeypair' | 'issuerKeypair'>
  : never

/**
 * A confidential token operation, described without the key that proves it:
 * what to do, as which account, on which token. Whoever holds the account's
 * confidential key turns it into a transaction: this process for a key bound
 * on the client, the backend for a key it keeps itself.
 */
export type ConfidentialOperation = WithoutKeypair<ConfidentialBatchOperation>

/**
 * A confidential token operation left for a backend to build inside a Batch,
 * because the backend holds the confidential key of the account it acts as.
 */
export interface SignerBuiltOperation {
  /** The operation; `signerBuilt.account` is the account it acts as. */
  readonly signerBuilt: ConfidentialOperation

  /**
   * A ticket of that account for the transaction to use in place of a
   * sequence number, when the caller supplied one. A backend that needs a
   * ticket and is given none creates one.
   */
  readonly ticketSequence?: number
}

/**
 * One operation of a Batch a backend builds itself: an inner transaction, or
 * a confidential token operation of an account whose key the backend holds.
 */
export type BatchRequestOperation =
  Batch['RawTransactions'][number]['RawTransaction'] | SignerBuiltOperation

/** Where a confidential operation is about to go. */
export interface ConfidentialPlacement {
  /** Whether it is queued for a Batch instead of submitted on its own. */
  readonly inBatch: boolean
}

/**
 * A request to carry out one confidential token operation through a backend
 * that holds the account's confidential key (see
 * {@link Custodian.submitConfidential}).
 */
export interface ConfidentialSubmitRequest {
  /** The operation; `operation.account` is the submitting account. */
  readonly operation: ConfidentialOperation

  /** The submission context; `context.account` is the submitting account. */
  readonly context: SubmissionContext

  /**
   * The sponsor paying the operation's fee from a budget, when the caller
   * named one: its address and the transaction's `SponsorFlags`. The backend
   * builds the transaction, so it adds the sponsor fields itself.
   */
  readonly sponsorship?: { readonly sponsor: string; readonly flags: number }
}

/** What a backend reports back for a confidential operation it carried out. */
export interface ConfidentialSubmission {
  /** The transport result of the validated transaction. */
  readonly result: SubmissionResult

  /**
   * The transaction the backend built, as the ledger recorded it. It carries
   * what only the key holder could work out, such as a clawback's amount.
   */
  readonly transaction?: Transaction
}

/**
 * A request for the amounts of a confidential balance, to a backend that
 * holds the account's confidential key (see
 * {@link Custodian.readConfidentialBalance}).
 */
export interface ConfidentialBalanceRequest {
  /** The holder: one of the backend's own accounts. */
  readonly account: Account

  /** The MPT issuance id of the token. */
  readonly mptIssuanceID: string
}

/**
 * What a backend reports of a confidential balance it holds the key to, in
 * the token's base units. An amount it cannot report is left out.
 */
export interface ConfidentialBalanceAmounts {
  /** The spendable balance. */
  readonly spending?: bigint

  /** Funds received and not yet merged. */
  readonly inbox?: bigint
}

/**
 * A signing backend. Each implementation (local, Ripple Custody, Palisade)
 * adapts the canonical xrpl transaction to one backend's API and submission
 * flow, and is the unit of configuration on a client.
 */
export interface Custodian {
  /** Which backend this custodian adapts. */
  readonly kind: CustodianKind

  /**
   * The backend tenant this custodian is bound to — a Custody domain id, a
   * Palisade org/client identity, etc. Two signers with the same `kind` and
   * the same `tenantId` point at the same backend tenant, which the client
   * rejects at init. `undefined` for backends with no tenant notion
   * (e.g. a local wallet holder), so multiple of those may coexist freely.
   */
  readonly tenantId?: string

  /** The custodian's primary account; it owns this account. */
  readonly primary: AccountRef

  /** The full account list, discovered at construction. */
  readonly listAccounts: () => Promise<Account[]>

  /** What this custodian can sign, consulted at dispatch time. */
  readonly capabilities: () => SignerCapabilities

  /** Produce a signed envelope for a transaction (raw-signing paths). */
  readonly sign: (
    tx: Transaction,
    ctx: SubmissionContext,
  ) => Promise<SignedEnvelope>

  /**
   * Submit and block until the transaction reaches a terminal state. The
   * custodian returns the transport result; the vertical attaches the typed
   * `intent` output.
   */
  readonly submitAndWait: (
    tx: Transaction,
    ctx: SubmissionContext,
  ) => Promise<SubmissionResult>

  /** Submit and return a handle once the backend has accepted the intent. */
  readonly submitAsync: (
    tx: Transaction,
    ctx: SubmissionContext,
  ) => Promise<SubmissionHandle>

  /**
   * Co-sign a multi-account Batch on behalf of one of this custodian's
   * accounts: the account has an inner transaction in a Batch that another
   * account submits. Absent on backends that cannot co-sign a Batch.
   */
  readonly signBatch?: (request: BatchSignRequest) => Promise<BatchSigner>

  /**
   * Co-sign a sponsored transaction as its sponsor, for one of this
   * custodian's accounts. Absent on backends that cannot: a sponsee's write
   * then needs a budget the sponsor funded instead.
   */
  readonly signAsSponsor?: (
    request: SponsorSignRequest,
  ) => Promise<SponsorSignature>

  /**
   * Submit a whole Batch and block until the outer transaction is validated.
   * Present on backends that build the Batch transaction themselves instead of
   * signing one the SDK assembled; they collect the co-signatures they need
   * from `cosigners` through each one's {@link Custodian.signBatch}. The result
   * carries the outer transaction's hash; the inner results are read from the
   * ledger afterwards.
   */
  readonly submitBatch?: (
    request: BatchSubmitRequest,
  ) => Promise<SubmissionResult>

  /**
   * Carry out a confidential token operation and block until its transaction
   * is validated. Present on backends that hold their accounts' confidential
   * keys and build the proofs themselves; for the others the SDK builds the
   * transaction with a key bound on the client and submits it like any other.
   */
  readonly submitConfidential?: (
    request: ConfidentialSubmitRequest,
  ) => Promise<ConfidentialSubmission>

  /**
   * Refuse a confidential operation this backend cannot carry out, without
   * sending anything. An operation that runs another transaction ahead of its
   * own (a merge, a lock) is checked with this first, so that transaction is
   * not spent on an operation that was never going to be accepted. An
   * operation queued for a Batch is checked against what the backend can
   * carry inside one. Present together with
   * {@link Custodian.submitConfidential}.
   */
  readonly checkConfidential?: (
    operation: ConfidentialOperation,
    placement?: ConfidentialPlacement,
  ) => void

  /**
   * The public half of the confidential key this backend holds for one of its
   * accounts (33 bytes, uppercase hex), or `undefined` when it holds none
   * yet. Present together with {@link Custodian.submitConfidential}.
   */
  readonly confidentialPublicKey?: (
    account: Account,
  ) => Promise<string | undefined>

  /**
   * Have this backend create a confidential key for one of its accounts, and
   * return its public half. An account that already has one keeps it. Present
   * together with {@link Custodian.submitConfidential}.
   */
  readonly provisionConfidentialKey?: (account: Account) => Promise<string>

  /**
   * The amounts of a confidential balance one of this backend's accounts
   * holds, decrypted with the key the backend keeps for it. Present on
   * backends that hold confidential keys and can report what a balance
   * decrypts to; without it, such an account's amounts stay encrypted.
   */
  readonly readConfidentialBalance?: (
    request: ConfidentialBalanceRequest,
  ) => Promise<ConfidentialBalanceAmounts>

  /**
   * Look up one of this custodian's own references to another party (see
   * {@link PartyRef}) for a write that `account` makes. Absent on backends
   * that have no such references; a write naming one is then refused.
   */
  readonly resolveParty?: (
    ref: PartyRef,
    account: Account,
  ) => Promise<ResolvedParty>
}

/**
 * A custodian that can resume observation of a governance intent it previously
 * created, addressed by the intent id. Only backends with a resumable intent
 * lifecycle implement this — currently Ripple Custody. Palisade hands back a
 * live handle at submission but exposes no by-id resume, and a local wallet has
 * no intents to observe. The client's intent inspector uses it to poll or await
 * an intent whose original submission has already returned.
 */
export interface IntentObserver {
  /** Which backend owns the intents this observer resumes. */
  readonly kind: CustodianKind

  /**
   * Build a handle over an intent this custodian previously created.
   *
   * @param intentId - The client-generated intent id returned at submission.
   * @returns A handle to poll or wait on the existing intent's outcome.
   */
  readonly observeIntent: (intentId: string) => SubmissionHandle
}

/**
 * The on-chain outcome of a custodian-submitted transaction, available once
 * the ledger has confirmed it. Returned by {@link OnChainObserver.awaitOnChain}
 * and surfaced via `client.intent.awaitOnChain`.
 */
export interface OnChainResult {
  /** The XRPL transaction hash. */
  readonly txHash: string
  /**
   * The Custody transaction's own id (a UUID), distinct from the intent id.
   * Keys transfer/compliance lookups (e.g. quarantine detection). Present for
   * the Ripple Custody path; absent otherwise.
   */
  readonly transactionId?: string
  /** Present when the transaction created an MPT issuance. */
  readonly mptIssuanceId?: string
}
