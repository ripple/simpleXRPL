import { isValidClassicAddress } from 'xrpl'

import type { Account, PartyRef, ResolvedParty } from '../../../domain/index.js'
import { CustodyApiError, IntentValidationError } from '../../../errors.js'
import type { CustodyApi } from '../api.js'

/** HTTP status for an entity that does not exist. */
const HTTP_NOT_FOUND = 404

/** HTTP status for an id Custody cannot read as one (an alias, say). */
const HTTP_BAD_REQUEST = 400

/** The highest destination tag the ledger accepts (an unsigned 32-bit one). */
const MAX_DESTINATION_TAG = 0xffffffff

/**
 * Read the destination tag an endpoint carries.
 *
 * @param endpointId - The endpoint, for the error.
 * @param tag - The tag as Custody returned it.
 * @returns The tag, or `undefined` if the endpoint has none.
 * @throws {@link IntentValidationError} if the tag is not one the ledger
 * accepts.
 */
function endpointTag(endpointId: string, tag: unknown): number | undefined {
  if (tag === undefined || tag === null) {
    return undefined
  }
  if (
    typeof tag !== 'number' ||
    !Number.isInteger(tag) ||
    tag < 0 ||
    tag > MAX_DESTINATION_TAG
  ) {
    throw new IntentValidationError(
      `Ripple Custody endpoint ${endpointId} carries a destination tag the ` +
        'ledger does not accept. Pay the address directly.',
    )
  }
  return tag
}

/**
 * Run a lookup by id, turning Custody's "no such entity" and "not an id" into
 * an error that names what was looked up. Any other failure is passed on
 * unchanged.
 *
 * @param what - What is being looked up, for the error.
 * @param lookup - The lookup.
 * @returns The lookup's result.
 * @throws {@link IntentValidationError} if Custody has no such entity, or the
 * id is not one Custody accepts (its ids are UUIDs, not aliases).
 */
async function orNotFound<T>(
  what: string,
  lookup: () => Promise<T>,
): Promise<T> {
  try {
    return await lookup()
  } catch (error) {
    if (!(error instanceof CustodyApiError)) {
      throw error
    }
    if (error.status === HTTP_NOT_FOUND) {
      throw new IntentValidationError(
        `Ripple Custody has no ${what} in this domain.`,
        { cause: error },
      )
    }
    if (error.status === HTTP_BAD_REQUEST) {
      throw new IntentValidationError(
        `Ripple Custody does not accept ${what} as an id: ids are UUIDs, ` +
          'not aliases or addresses.',
        { cause: error },
      )
    }
    throw error
  }
}

/** Where a party reference is looked up. */
export interface PartyLookup {
  /** The Custody API of the domain. */
  readonly api: CustodyApi

  /** The domain the writing account and the reference are in. */
  readonly domainId: string

  /** The account making the write. */
  readonly account: Account
}

/**
 * Find the XRPL address of a Custody account on the ledger a write goes to.
 *
 * @param lookup - The API, the domain and the writing account.
 * @param accountId - The Custody account id.
 * @returns The account's address.
 * @throws {@link IntentValidationError} if the id is not one Custody accepts,
 * the account does not exist, or it has no address or several on that ledger.
 */
async function accountAddress(
  lookup: PartyLookup,
  accountId: string,
): Promise<string> {
  const { api, domainId } = lookup
  const { ledgerId } = lookup.account
  const what = `account ${accountId}`
  const addresses = new Set<string>()
  await orNotFound(what, async () => {
    for await (const { data } of api.paginate('getAddresses', {
      path: { domainId, accountId },
    })) {
      const onLedger =
        ledgerId === undefined
          ? isValidClassicAddress(data.address)
          : data.ledgerId === ledgerId
      if (data.scope === 'External' && onLedger) {
        addresses.add(data.address)
      }
    }
  })
  if (addresses.size === 0) {
    throw new IntentValidationError(
      `Ripple Custody ${what} has no address on ` +
        `${ledgerId ?? 'an XRPL ledger'}.`,
    )
  }
  if (addresses.size > 1) {
    throw new IntentValidationError(
      `Ripple Custody ${what} has several addresses on ` +
        `${ledgerId ?? 'XRPL ledgers, and the sending account names none'}. ` +
        'Pass the address itself.',
    )
  }
  return Array.from(addresses)[0]
}

/**
 * Look up one of Custody's own references to another party, for a write the
 * given account makes: the address the reference stands for on that account's
 * ledger, and an endpoint's destination tag.
 *
 * @param lookup - The API, the domain and the account making the write.
 * @param ref - The account or endpoint reference.
 * @returns The address, and the destination tag an endpoint carries.
 * @throws {@link IntentValidationError} if the id is not one Custody accepts,
 * the reference does not exist in this domain, it is not on the writing
 * account's ledger, or an endpoint's tag is not one the ledger accepts.
 */
export async function resolveCustodyParty(
  lookup: PartyLookup,
  ref: PartyRef,
): Promise<ResolvedParty> {
  if ('accountId' in ref) {
    return { address: await accountAddress(lookup, ref.accountId) }
  }
  const { api, domainId, account } = lookup
  const { endpointId } = ref
  const { data } = await orNotFound(`endpoint ${endpointId}`, async () =>
    api.call('getEndpoint', { path: { domainId, endpointId } }),
  )
  if (account.ledgerId !== undefined && data.ledgerId !== account.ledgerId) {
    throw new IntentValidationError(
      `Ripple Custody endpoint ${endpointId} is on ledger ${data.ledgerId}, ` +
        `but ${account.address} is on ${account.ledgerId}.`,
    )
  }
  return {
    address: data.address,
    destinationTag:
      data.parameters?.type === 'XRPL'
        ? endpointTag(endpointId, data.parameters.destinationTag)
        : undefined,
  }
}
