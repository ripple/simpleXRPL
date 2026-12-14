import type { LedgerEntry, Transaction } from 'xrpl'

import type { SubmissionHost } from '../pipeline/host.js'
import { ledgerEntryNode } from '../reads/read-helpers.js'

import { createsOwnedEntry } from './rules.js'

/** `RippleState` flags: that side of the line holds a reserve. */
const LSF_LOW_RESERVE = 0x00010000
const LSF_HIGH_RESERVE = 0x00020000

/**
 * Whether a write is reserve-sponsored when the caller does not say: when it
 * creates an entry the account owns. For a `TrustSet` that sets a limit, that
 * is when the account's side of the line holds no reserve yet.
 *
 * @param host - The client.
 * @param address - The account making the write.
 * @param transaction - The write.
 * @returns `true` when it creates an entry the account owns.
 */
export async function reserveByDefault(
  host: SubmissionHost,
  address: string,
  transaction: Transaction,
): Promise<boolean> {
  const creates = createsOwnedEntry(transaction)
  if (creates !== undefined || transaction.TransactionType !== 'TrustSet') {
    return creates ?? false
  }
  const { issuer, currency } = transaction.LimitAmount
  const line = await ledgerEntryNode<LedgerEntry.RippleState>(host, {
    ripple_state: { accounts: [address, issuer], currency },
  })
  if (line === undefined) {
    return true
  }
  const own =
    line.LowLimit.issuer === address ? LSF_LOW_RESERVE : LSF_HIGH_RESERVE
  // eslint-disable-next-line no-bitwise -- Ledger flags are a bitmask.
  return (line.Flags & own) === 0
}
