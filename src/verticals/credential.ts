import type { CredentialAccept, CredentialCreate, CredentialDelete } from 'xrpl'

import type { SubmissionResult } from '../domain/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import { resolveOptionalParty, resolveParty } from '../pipeline/party.js'

import { listCredentials, retrieveCredential } from './credential.reads.js'
import type {
  CredentialAcceptParams,
  CredentialDeleteParams,
  CredentialIssueParams,
  CredentialListParams,
  CredentialListResult,
  CredentialRetrieveParams,
  CredentialRetrieveResult,
  CredentialWriteOptions,
} from './credential.types.js'
import { toHex } from './hex.js'

/**
 * The Credential vertical: issue, accept, and delete on-ledger credentials.
 */
export class Credential {
  private readonly host: SubmissionHost

  /**
   * Construct the Credential vertical.
   *
   * @param host - The client the pipeline runs against.
   */
  public constructor(host: SubmissionHost) {
    this.host = host
  }

  /**
   * Retrieve a single credential by type and issuer (point-in-time). No signer
   * required; pass `account` (the holder) or default to the primary.
   *
   * @param params - The credential type, issuer, and optional holder account.
   * @returns The identifiers and snapshot (or `undefined` data if absent).
   */
  public async retrieve(
    params: CredentialRetrieveParams,
  ): Promise<CredentialRetrieveResult> {
    return retrieveCredential(this.host, params)
  }

  /**
   * List credentials an account holds or issued. No signer required.
   *
   * @param params - The role and account (default: the primary signer's).
   * @returns The credential identifiers and shaped credentials, index-aligned.
   */
  public async list(
    params?: CredentialListParams,
  ): Promise<CredentialListResult> {
    return listCredentials(this.host, params)
  }

  /**
   * Issue a credential to a destination account.
   *
   * @param params - Destination, credential type, and optional expiration/URI.
   * @param options - Source account (the issuer) and fee override.
   * @returns The result, echoing the destination and credential type.
   * @throws {@link SignerCapabilityError} if `destination` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   */
  public async issue(
    params: CredentialIssueParams,
    options?: CredentialWriteOptions,
  ): Promise<SubmissionResult<{ destination: string; credType: string }>> {
    const account = this.host.resolveAccount(options?.from)
    // Credential transactions take addresses only, on every signer: a
    // custodian reference is resolved here and not sent on.
    const destination = await resolveParty(
      account,
      params.destination,
      'destination',
    )
    const tx: CredentialCreate = {
      TransactionType: 'CredentialCreate',
      Account: account.address,
      Subject: destination.address,
      CredentialType: toHex(params.credType),
    }
    if (params.expiration !== undefined) {
      tx.Expiration = params.expiration
    }
    if (params.URI !== undefined) {
      tx.URI = toHex(params.URI)
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, {
      destination: destination.address,
      credType: params.credType,
    })
  }

  /**
   * Accept a credential issued to the source account.
   *
   * @param params - Credential type and issuer.
   * @param options - Source account (the holder) and fee override.
   * @returns The result, echoing the issuer and credential type.
   * @throws {@link SignerCapabilityError} if `issuer` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   */
  public async accept(
    params: CredentialAcceptParams,
    options?: CredentialWriteOptions,
  ): Promise<SubmissionResult<{ issuer: string; credType: string }>> {
    const account = this.host.resolveAccount(options?.from)
    const issuer = await resolveParty(account, params.issuer, 'issuer')
    const tx: CredentialAccept = {
      TransactionType: 'CredentialAccept',
      Account: account.address,
      Issuer: issuer.address,
      CredentialType: toHex(params.credType),
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, {
      issuer: issuer.address,
      credType: params.credType,
    })
  }

  /**
   * Delete a credential (as either its issuer or its holder).
   *
   * @param params - Credential type, plus the counterparty (holder or issuer).
   * @param options - Source account and fee override.
   * @returns The result, echoing the credential type.
   * @throws {@link SignerCapabilityError} if `holder` or `issuer` is a Ripple
   * Custody reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   */
  public async delete(
    params: CredentialDeleteParams,
    options?: CredentialWriteOptions,
  ): Promise<SubmissionResult<{ credType: string }>> {
    const account = this.host.resolveAccount(options?.from)
    const tx: CredentialDelete = {
      TransactionType: 'CredentialDelete',
      Account: account.address,
      CredentialType: toHex(params.credType),
    }
    const holder = await resolveOptionalParty(account, params.holder, 'holder')
    const issuer = await resolveOptionalParty(account, params.issuer, 'issuer')
    if (holder !== undefined) {
      tx.Subject = holder.address
    }
    if (issuer !== undefined) {
      tx.Issuer = issuer.address
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, { credType: params.credType })
  }
}
