import type {
  Account,
  BoundPartyRef,
  Party,
  PartyField,
  PartyRef,
  PartyRefs,
} from '../domain/index.js'
import { IntentValidationError, SignerCapabilityError } from '../errors.js'

/** The highest destination tag the ledger accepts (an unsigned 32-bit one). */
const MAX_DESTINATION_TAG = 0xffffffff

/** Every transaction field a reference can stand in for. */
const PARTY_FIELDS: readonly PartyField[] = [
  'Destination',
  'Holder',
  'Authorize',
  'Unauthorize',
  'Owner',
]

/** A {@link Party} once it is known as an address. */
export interface PartyResolution {
  /** The XRPL r-address. */
  readonly address: string

  /** The destination tag the reference carries, if it has one. */
  readonly destinationTag?: number

  /** The reference the address came from; `undefined` for a plain address. */
  readonly ref?: PartyRef
}

/**
 * Read a custodian reference out of what a caller passed, as exactly one id.
 *
 * @param party - The value passed where a {@link Party} is expected.
 * @param label - The parameter's name, for the error.
 * @returns The reference, reduced to its one id.
 * @throws {@link IntentValidationError} if it is not one non-empty id.
 */
function toPartyRef(party: unknown, label: string): PartyRef {
  // A caller without type checking can pass anything here.
  const fields = typeof party === 'object' && party !== null ? party : {}
  const accountId: unknown = Reflect.get(fields, 'accountId')
  const endpointId: unknown = Reflect.get(fields, 'endpointId')
  const given = [accountId, endpointId].filter((id) => id !== undefined)
  const id = given.length === 1 ? given[0] : undefined
  if (typeof id !== 'string' || id === '') {
    throw new IntentValidationError(
      `\`${label}\` takes an XRPL address, { accountId } or { endpointId }.`,
    )
  }
  return accountId === undefined ? { endpointId: id } : { accountId: id }
}

/**
 * Turn the other party of a write into an XRPL address. A plain address is
 * returned as is; a custodian reference is looked up through the custodian of
 * the account making the write, the only one that can know it.
 *
 * @param account - The resolved source account of the write.
 * @param party - An r-address, `{ accountId }` or `{ endpointId }`.
 * @param label - The parameter's name, for error messages.
 * @returns The address, with the reference and its destination tag if any.
 * @throws {@link IntentValidationError} if the value is neither an address nor
 * one reference.
 * @throws {@link SignerCapabilityError} if the account's custodian has no such
 * references.
 */
export async function resolveParty(
  account: Account,
  party: Party,
  label: string,
): Promise<PartyResolution> {
  if (typeof party === 'string') {
    return { address: party }
  }
  const ref = toPartyRef(party, label)
  const { signer } = account
  if (signer.resolveParty === undefined) {
    throw new SignerCapabilityError(
      `\`${label}\` was given as a custodian reference, which only a Ripple ` +
        `Custody account can resolve; ${account.address} is held by a ` +
        `${signer.kind} signer. Pass an XRPL address.`,
    )
  }
  const resolved = await signer.resolveParty(ref, account)
  return {
    address: resolved.address,
    destinationTag: resolved.destinationTag,
    ref,
  }
}

/**
 * Like {@link resolveParty}, for a parameter that may be left out.
 *
 * @param account - The resolved source account of the write.
 * @param party - The party, or `undefined`.
 * @param label - The parameter's name, for error messages.
 * @returns The resolution, or `undefined` when no party was given.
 */
export async function resolveOptionalParty(
  account: Account,
  party: Party | undefined,
  label: string,
): Promise<PartyResolution | undefined> {
  return party === undefined ? undefined : resolveParty(account, party, label)
}

/**
 * Settle a payment's destination tag: the caller's own, or the one the
 * resolved destination carries. A Ripple Custody endpoint can hold a tag that
 * Custody does not add to the payment itself, so it is applied here.
 *
 * @param destination - The resolved destination.
 * @param explicit - The tag the caller passed, if any.
 * @returns The tag to put on the payment, or `undefined` for none.
 * @throws {@link IntentValidationError} if the caller's tag is not a valid
 * one, or contradicts the destination's own.
 */
export function settleDestinationTag(
  destination: PartyResolution,
  explicit: number | undefined,
): number | undefined {
  if (explicit === undefined) {
    return destination.destinationTag
  }
  if (
    !Number.isInteger(explicit) ||
    explicit < 0 ||
    explicit > MAX_DESTINATION_TAG
  ) {
    throw new IntentValidationError(
      '`destinationTag` must be an integer from 0 to 4294967295.',
    )
  }
  if (
    destination.destinationTag !== undefined &&
    destination.destinationTag !== explicit
  ) {
    throw new IntentValidationError(
      `\`destinationTag\` ${explicit} contradicts the destination's own tag ` +
        `(${destination.destinationTag}). Leave it out to use the ` +
        "destination's, or pay the address directly.",
    )
  }
  return explicit
}

/**
 * Collect the references behind a transaction's resolved addresses, by field.
 *
 * @param entries - Each field with what it was resolved from.
 * @returns The references, or `undefined` when every party was a plain address.
 */
export function partyRefsOf(
  entries: Partial<Record<PartyField, PartyResolution | undefined>>,
): PartyRefs | undefined {
  const refs: Partial<Record<PartyField, BoundPartyRef>> = {}
  for (const field of PARTY_FIELDS) {
    const resolution = entries[field]
    if (resolution?.ref !== undefined) {
      refs[field] = { ref: resolution.ref, address: resolution.address }
    }
  }
  return Object.keys(refs).length === 0 ? undefined : refs
}
