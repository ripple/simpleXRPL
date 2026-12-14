import { MPTokenAuthorizeFlags, MPTokenIssuanceSetFlags } from 'xrpl'
import type { MPTokenAuthorize, MPTokenIssuanceSet } from 'xrpl'

import type { Party, SubmissionResult } from '../domain/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import { partyRefsOf, resolveOptionalParty } from '../pipeline/party.js'

import type { TokenWriteOptions } from './token.types.js'

/** The issuance, and the specific holder when the write is about one. */
interface HolderTarget {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string

  /** A specific holder, as an address or a custodian reference. */
  readonly holder?: Party
}

/** Inputs for {@link submitTokenAuthorize}. */
export interface TokenAuthorizeRequest {
  /** The issuance, and the holder to (de)authorize; self when omitted. */
  readonly params: HolderTarget

  /** Whether to set the unauthorize flag. */
  readonly unauthorize: boolean

  /** Source account and fee override. */
  readonly options?: TokenWriteOptions
}

/**
 * Build and submit an `MPTokenAuthorize`.
 *
 * @param host - The client the pipeline runs against.
 * @param request - The issuance, optional holder, direction and options.
 * @returns The submission result.
 */
export async function submitTokenAuthorize(
  host: SubmissionHost,
  request: TokenAuthorizeRequest,
): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
  const { params, unauthorize, options } = request
  const account = host.resolveAccount(options?.from)
  const holder = await resolveOptionalParty(account, params.holder, 'holder')
  const tx: MPTokenAuthorize = {
    TransactionType: 'MPTokenAuthorize',
    Account: account.address,
    MPTokenIssuanceID: params.mptIssuanceId,
  }
  if (holder !== undefined) {
    tx.Holder = holder.address
  }
  if (unauthorize) {
    tx.Flags = MPTokenAuthorizeFlags.tfMPTUnauthorize
  }
  const result = await submitTransaction(host, {
    transaction: tx,
    account,
    fee: options?.fee,
    sponsor: options?.sponsor,
    dryRun: options?.dryRun,
    idempotencyKey: options?.idempotencyKey,
    partyRefs: partyRefsOf({ Holder: holder }),
  })
  return withIntent(result, { mptIssuanceId: params.mptIssuanceId })
}

/** Inputs for {@link submitTokenLock}. */
export interface TokenLockRequest {
  /** The issuance, and the holder to (un)lock; the whole issuance when omitted. */
  readonly params: HolderTarget

  /** `true` locks, `false` unlocks. */
  readonly lock: boolean

  /** Source account and fee override. */
  readonly options?: TokenWriteOptions
}

/**
 * Build and submit an `MPTokenIssuanceSet` lock/unlock.
 *
 * @param host - The client the pipeline runs against.
 * @param request - The issuance, optional holder, direction and options.
 * @returns The submission result, echoing the lock state.
 */
export async function submitTokenLock(
  host: SubmissionHost,
  request: TokenLockRequest,
): Promise<SubmissionResult<{ mptIssuanceId: string; locked: boolean }>> {
  const { params, lock, options } = request
  const account = host.resolveAccount(options?.from)
  const holder = await resolveOptionalParty(account, params.holder, 'holder')
  const tx: MPTokenIssuanceSet = {
    TransactionType: 'MPTokenIssuanceSet',
    Account: account.address,
    MPTokenIssuanceID: params.mptIssuanceId,
    Flags: lock
      ? MPTokenIssuanceSetFlags.tfMPTLock
      : MPTokenIssuanceSetFlags.tfMPTUnlock,
  }
  if (holder !== undefined) {
    tx.Holder = holder.address
  }
  const result = await submitTransaction(host, {
    transaction: tx,
    account,
    fee: options?.fee,
    sponsor: options?.sponsor,
    dryRun: options?.dryRun,
    idempotencyKey: options?.idempotencyKey,
    partyRefs: partyRefsOf({ Holder: holder }),
  })
  return withIntent(result, {
    mptIssuanceId: params.mptIssuanceId,
    locked: lock,
  })
}
