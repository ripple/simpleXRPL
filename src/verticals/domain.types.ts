import type {
  AccountSelector,
  FeeIntent,
  Party,
  ReadAccount,
} from '../domain/index.js'
import type { SponsorableOptions } from '../sponsorship/types.js'

/** Per-call options shared by the domain operations. */
export interface DomainWriteOptions extends SponsorableOptions {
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

/** A credential accepted by a permissioned domain. */
export interface AcceptedCredential {
  /** The issuer r-address. */
  readonly issuer: string
  /** The credential type (plain string; hex-encoded on the ledger). */
  readonly credType: string
}

/**
 * A credential for a permissioned domain to accept, as a write takes it. The
 * issuer may be named by a Ripple Custody id; a read always reports the
 * address (see {@link AcceptedCredential}).
 */
export interface AcceptedCredentialInput {
  /**
   * The issuer: an r-address, or a Ripple Custody account or endpoint by id
   * (`{ accountId }` / `{ endpointId }`).
   */
  readonly issuer: Party
  /** The credential type (plain string; hex-encoded on the ledger). */
  readonly credType: string
}

/** Parameters for `Domain.create` (a new permissioned domain). */
export interface DomainCreateParams {
  /** The credentials the domain accepts (at least one). */
  readonly credList: readonly AcceptedCredentialInput[]
}

/** Parameters for `Domain.setCredentials` (update an existing domain). */
export interface DomainSetCredentialsParams {
  /** The domain to update. */
  readonly domain: string
  /** The credentials the domain accepts (at least one). */
  readonly credList: readonly AcceptedCredentialInput[]
}

/** Parameters for `Domain.delete`. */
export interface DomainDeleteParams {
  /** The domain to delete. */
  readonly domain: string
}

/** Output attached to a `Domain` write result. */
export interface DomainIntent {
  /** The domain id (supplied for an update, or discovered for a new domain). */
  readonly domainID: string
}

/** A shaped permissioned domain (from `ledger_entry` / `account_objects`). */
export interface DomainData {
  /** The domain's on-chain id. */
  readonly domainID: string
  /** The owning account's r-address. */
  readonly owner: string
  /** The credentials the domain accepts (credential types decoded from hex). */
  readonly credList: readonly AcceptedCredential[]
}

/** Parameters for {@link Domain.retrieve}. */
export interface DomainRetrieveParams {
  /** The domain id to fetch. */
  readonly domainID: string
}

/** Result of {@link Domain.retrieve}. */
export interface DomainRetrieveResult {
  /** The queried domain id. */
  readonly domainID: string
  /** The domain snapshot, or `undefined` if no such domain exists. */
  readonly data: DomainData | undefined
}

/** Parameters for {@link Domain.list}. */
export interface DomainListParams {
  /**
   * The owner whose domains to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** Result of {@link Domain.list}: `domains[i]` corresponds to `data[i]`. */
export interface DomainListResult {
  /** The domain id of each owned domain. */
  readonly domains: readonly string[]
  /** The shaped domains. */
  readonly data: readonly DomainData[]
}
