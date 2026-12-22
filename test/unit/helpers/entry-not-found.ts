import { RippledError } from 'xrpl'

/**
 * The error a server answers a `ledger_entry` request with when the entry
 * does not exist.
 *
 * @returns The error.
 */
export function entryNotFound(): RippledError {
  return new RippledError('Entry not found.', { error: 'entryNotFound' })
}
