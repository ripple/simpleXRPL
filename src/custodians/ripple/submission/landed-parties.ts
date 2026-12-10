import type { Transaction, TxResponse } from 'xrpl'

import type { PartyRefs } from '../../../domain/index.js'
import { PartyMismatchError } from '../../../errors.js'

/** Inputs for {@link assertLandedParties}. */
export interface LandedPartiesOptions {
  /** The transaction as it was handed to Custody. */
  readonly tx: Transaction

  /** The validated transaction, as the ledger returned it. */
  readonly landed: TxResponse

  /** The references the transaction's addresses were resolved from. */
  readonly partyRefs: PartyRefs | undefined

  /** The validated transaction's hash, for the error. */
  readonly txHash: string
}

/**
 * The transaction fields of a `tx` response. They sit under `tx_json` in the
 * current API version and beside the metadata in the earlier one.
 *
 * @param response - The ledger's response.
 * @returns The object holding the transaction's fields.
 */
function fieldsOf(response: TxResponse): object {
  const { result } = response
  const nested: unknown = Reflect.get(result, 'tx_json')
  return typeof nested === 'object' && nested !== null ? nested : result
}

/**
 * Read the address a transaction carries for one party.
 *
 * @param fields - The transaction's fields.
 * @param field - The party's field name.
 * @returns The address, or `undefined` if the transaction names none.
 */
function partyOf(fields: object, field: string): string | undefined {
  const direct: unknown = Reflect.get(fields, field)
  if (typeof direct === 'string') {
    return direct
  }
  // A trust-line Clawback names the holder as the issuer of its amount.
  const amount: unknown = Reflect.get(fields, 'Amount')
  if (field !== 'Holder' || typeof amount !== 'object' || amount === null) {
    return undefined
  }
  const issuer: unknown = Reflect.get(amount, 'issuer')
  return typeof issuer === 'string' ? issuer : undefined
}

/**
 * Describe a field's value for an error.
 *
 * @param value - The value read from a transaction.
 * @returns The value as text; `unset` when the field is absent.
 */
function shown(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : 'unset'
}

/**
 * The error for a transaction that landed on another party than resolved.
 *
 * @param difference - What differs: the field, and both values.
 * @param txHash - The hash of the transaction on the ledger.
 * @returns The error.
 */
function mismatch(difference: string, txHash: string): PartyMismatchError {
  return new PartyMismatchError(
    `The transaction on the ledger (${txHash}) is not the one this write ` +
      `described: ${difference}. The Ripple Custody account or endpoint ` +
      'changed after the write was called, or the idempotency key was used ' +
      'before for a different party. Do not submit it again.',
  )
}

/**
 * Check that a transaction Custody built from a reference landed on the party
 * the SDK resolved that reference to. Custody resolves the reference again when
 * it builds the transaction, so this is the one point where a change in
 * between, or an idempotency key that resolved to an earlier transaction, can
 * be seen. A payment's destination tag is checked with its destination.
 *
 * Does nothing for a transaction that used no reference.
 *
 * @param options - The transaction as sent, as landed, and its references.
 * @throws {@link PartyMismatchError} if a referenced party, or the tag of a
 * referenced destination, differs on the ledger.
 */
export function assertLandedParties(options: LandedPartiesOptions): void {
  const { tx, partyRefs, txHash } = options
  if (partyRefs === undefined) {
    return
  }
  const landed = fieldsOf(options.landed)
  for (const [field, bound] of Object.entries(partyRefs)) {
    const party = partyOf(landed, field)
    if (party !== bound.address) {
      throw mismatch(
        `its ${field} is ${shown(party)}, not ${bound.address}`,
        txHash,
      )
    }
  }
  if (partyRefs.Destination === undefined) {
    return
  }
  const tag: unknown = Reflect.get(landed, 'DestinationTag')
  const sent: unknown = Reflect.get(tx, 'DestinationTag')
  if (tag !== sent) {
    throw mismatch(
      `its DestinationTag is ${shown(tag)}, not ${shown(sent)}`,
      txHash,
    )
  }
}
