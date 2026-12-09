import type { Client, Transaction } from 'xrpl'

import type { SubmissionHost } from '../pipeline/index.js'
import type { LedgerPort, LedgerRequest } from '../ports/index.js'
import { ledgerEntryNode } from '../reads/read-helpers.js'

/** `lsfMPTLocked`, on an `MPTokenIssuance` or a holder's `MPToken`. */
export const LSF_MPT_LOCKED = 0x0001
/** `lsfMPTCanLock` on an `MPTokenIssuance`. */
export const LSF_MPT_CAN_LOCK = 0x0002
/** `lsfMPTCanClawback` on an `MPTokenIssuance`. */
export const LSF_MPT_CAN_CLAWBACK = 0x0040
/** `lsfMPTCanHoldConfidentialBalance` on an `MPTokenIssuance`. */
export const LSF_MPT_CAN_HOLD_CONFIDENTIAL_BALANCE = 0x0080

/** The `MPTokenIssuance` fields the confidential operations read. */
export interface IssuanceNode {
  readonly Issuer: string
  readonly Flags: number
  readonly AssetScale?: number
  readonly TransferFee?: number
  readonly IssuerEncryptionKey?: string
  readonly AuditorEncryptionKey?: string
  /** Omitted by the ledger when zero. */
  readonly ConfidentialOutstandingAmount?: string
}

/** The `MPToken` (holder record) fields the confidential operations read. */
export interface HoldingNode {
  readonly Flags: number
  readonly HolderEncryptionKey?: string
  readonly ConfidentialBalanceSpending?: string
  readonly ConfidentialBalanceInbox?: string
  readonly ConfidentialBalanceVersion?: number
  readonly IssuerEncryptedBalance?: string
  readonly AuditorEncryptedBalance?: string
}

/**
 * Whether a ledger flag bit is set.
 *
 * @param flags - The raw `Flags` bitmask.
 * @param bit - The bit to test.
 * @returns `true` if set.
 */
export function hasLedgerFlag(flags: number, bit: number): boolean {
  // eslint-disable-next-line no-bitwise -- test a ledger flag bit.
  return (flags & bit) !== 0
}

/** Which ledger a read targets. */
export interface LedgerPin {
  /**
   * The ledger to read. Reads that must agree with each other pass the same
   * index; without one, a read uses the latest validated ledger.
   */
  readonly ledgerIndex?: number
}

/**
 * The `ledger_index` parameter for a pinned read; empty when unpinned, which
 * leaves the default (the latest validated ledger) in place.
 *
 * @param pin - The ledger to read, if pinned.
 * @returns The request parameters to merge in.
 */
function ledgerIndexOf(pin?: LedgerPin): Readonly<Record<string, unknown>> {
  return pin?.ledgerIndex === undefined ? {} : { ledger_index: pin.ledgerIndex }
}

/**
 * Read an MPT issuance.
 *
 * @param host - The client the read runs against.
 * @param mptIssuanceId - The MPT issuance id.
 * @param pin - The ledger to read (default: the latest validated one).
 * @returns The issuance, or `undefined` if it does not exist.
 */
export async function readIssuance(
  host: SubmissionHost,
  mptIssuanceId: string,
  pin?: LedgerPin,
): Promise<IssuanceNode | undefined> {
  return ledgerEntryNode<IssuanceNode>(host, {
    mpt_issuance: mptIssuanceId,
    ...ledgerIndexOf(pin),
  })
}

/** Which holding to read. */
export interface HoldingQuery extends LedgerPin {
  /** The MPT issuance id. */
  readonly mptIssuanceId: string
  /** The holder's r-address. */
  readonly account: string
}

/**
 * Read an account's holding of an MPT.
 *
 * @param host - The client the read runs against.
 * @param query - The issuance, the holder and the ledger to read.
 * @returns The holding, or `undefined` if the account does not hold the token.
 */
export async function readHolding(
  host: SubmissionHost,
  query: HoldingQuery,
): Promise<HoldingNode | undefined> {
  return ledgerEntryNode<HoldingNode>(host, {
    mptoken: { mpt_issuance_id: query.mptIssuanceId, account: query.account },
    ...ledgerIndexOf(query),
  })
}

/** A `ledger` response, as far as the validated ledger's index. */
interface LedgerIndexResponse {
  readonly result: { readonly ledger_index: number }
}

/**
 * The index of the latest validated ledger.
 *
 * @param ledger - The ledger connection.
 * @returns The ledger index.
 */
export async function validatedLedgerIndex(
  ledger: LedgerPort,
): Promise<number> {
  const response = await ledger.request<LedgerIndexResponse>({
    command: 'ledger',
    ledger_index: 'validated',
  })
  return response.result.ledger_index
}

/**
 * Present a {@link LedgerPort} as the `xrpl` client the confidential
 * transaction builders take. The builders read the ledger through `request`
 * and `getLedgerIndex`, and the Batch builder also autofills the Batch it
 * assembles, so those three methods are provided; the SDK's own ledger
 * connection (or a test's in-memory one) serves them all.
 *
 * @param ledger - The ledger connection to read through.
 * @returns A client the builders can use.
 */
export function builderClient(ledger: LedgerPort): Client {
  const reader = {
    request: async (request: LedgerRequest): Promise<unknown> =>
      ledger.request(request),
    getLedgerIndex: async (): Promise<number> => validatedLedgerIndex(ledger),
    autofill: async (
      transaction: Transaction,
      signersCount?: number,
    ): Promise<Transaction> => ledger.autofill(transaction, signersCount),
  }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the builders use only the three methods above
  return reader as unknown as Client
}
