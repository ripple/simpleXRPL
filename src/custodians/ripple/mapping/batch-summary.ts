import type { Batch } from 'xrpl'

import type { components } from '../../../generated/custody.js'

import { executionModeOf } from './batch.js'
import { buildCustomProperties } from './custom-properties.js'

/** Summary fields that only repeat what an operation's own line starts with. */
const SUMMARY_PREFIX_FIELDS: ReadonlySet<string> = new Set([
  'transactionType',
  'account',
])

/**
 * Describe the inner transactions of a Batch one per property, with the fields
 * an approver needs to tell them apart (destination, amount, holder and so on).
 *
 * @param batch - The outer Batch.
 * @param account - Only this account's operations, when given.
 * @returns `operation1`, `operation2`, … numbered by position in the Batch.
 */
export function describeOperations(
  batch: Batch,
  account?: string,
): components['schemas']['Core_StringsMap'] {
  const entries: Array<[string, string]> = []
  batch.RawTransactions.forEach((raw, index) => {
    const inner = raw.RawTransaction
    if (account !== undefined && inner.Account !== account) {
      return
    }
    const details = Object.entries(buildCustomProperties(inner))
      .filter(([name]) => !SUMMARY_PREFIX_FIELDS.has(name))
      .map(([name, value]) => `${name} ${value}`)
    entries.push([
      `operation${index + 1}`,
      [`${inner.TransactionType} from ${inner.Account}`, ...details].join(', '),
    ])
  })
  return Object.fromEntries(entries)
}

/**
 * Summarize a Batch for the people approving it. Free-form text Custody shows
 * but never validates.
 *
 * @param batch - The outer Batch.
 * @returns A small string-valued summary.
 */
export function batchCustomProperties(
  batch: Batch,
): components['schemas']['Core_StringsMap'] {
  return {
    transactionType: 'Batch',
    account: batch.Account,
    executionMode: executionModeOf(batch),
    operations: batch.RawTransactions.map(
      (raw) =>
        `${raw.RawTransaction.TransactionType} (${raw.RawTransaction.Account})`,
    ).join(', '),
    ...describeOperations(batch),
  }
}
