import { RippledError } from 'xrpl'
import type { AccountSponsoringRequest, AccountSponsoringResponse } from 'xrpl'

import { SimpleXRPLError } from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { readAccountAddress } from '../reads/read-helpers.js'

import type {
  AccountListSponsoringParams,
  AccountListSponsoringResult,
  SponsoringEntry,
} from './account.types.js'

/** `lsfAccepted` on a `Credential`: the holder owns it from then on. */
const LSF_ACCEPTED = 0x00010000

type Entry = Readonly<Record<string, unknown>>

/**
 * List the entries and accounts whose reserve an account holds. This uses the
 * proposed `account_sponsoring` method, which no server serves yet; it is
 * expected on Clio, since xrpld keeps no index from a sponsor to what it
 * sponsors.
 *
 * @param host - The client the read runs against.
 * @param params - The sponsor (default: the primary signer's account) and
 * filters.
 * @returns Each entry's type, index, and owner, with the entry itself. A trust
 * line whose two sides the account both sponsors appears once per side.
 * @throws {@link SimpleXRPLError} if the server does not serve
 * `account_sponsoring`.
 */
export async function listSponsoringEntries(
  host: SubmissionHost,
  params?: AccountListSponsoringParams,
): Promise<AccountListSponsoringResult> {
  const sponsor = readAccountAddress(host, params?.account)
  const entries: Entry[] = []
  let marker: unknown
  do {
    // eslint-disable-next-line no-await-in-loop -- Each page needs the previous page's marker.
    const page = await requestPage(host, {
      command: 'account_sponsoring',
      account: sponsor,
      ledger_index: 'validated',
      type: params?.type,
      deletion_blockers_only: params?.deletionBlockersOnly,
      ...(marker === undefined ? {} : { marker }),
    })
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- raw ledger entries, read field by field
    entries.push(...(page.sponsored_objects as unknown as Entry[]))
    ;({ marker } = page)
  } while (marker !== undefined)
  return {
    data: entries.flatMap((entry) =>
      ownersOf(entry, sponsor).map((owner): SponsoringEntry => ({
        type: String(entry.LedgerEntryType),
        index: String(entry.index),
        owner,
        entry,
      })),
    ),
  }
}

/**
 * Request one page, turning a server without the method into a clear error.
 *
 * @param host - The client the read runs against.
 * @param request - The request.
 * @returns The page.
 * @throws {@link SimpleXRPLError} if the server does not serve the method.
 */
async function requestPage(
  host: SubmissionHost,
  request: AccountSponsoringRequest,
): Promise<AccountSponsoringResponse['result']> {
  try {
    const response = await host.ledger.request<AccountSponsoringResponse>({
      ...request,
    })
    return response.result
  } catch (error) {
    if (isUnknownCommand(error)) {
      throw new SimpleXRPLError(
        '`account.listSponsoring` needs a server that serves the proposed ' +
          '`account_sponsoring` method, and the connected server does not. ' +
          'No server is known to serve it yet; `account.retrieve` gives the ' +
          'count of what an account sponsors.',
        { cause: error },
      )
    }
    throw error
  }
}

/**
 * Whether the server rejected the request as a method it does not have.
 *
 * @param error - The error the request threw.
 * @returns `true` for `unknownCmd`.
 */
function isUnknownCommand(error: unknown): boolean {
  if (!(error instanceof RippledError)) {
    return false
  }
  const { data } = error
  return (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    data.error === 'unknownCmd'
  )
}

/**
 * The owners of the sides of an entry the sponsor holds the reserve of: one
 * for most entries, one per sponsored side of a trust line.
 *
 * @param entry - The ledger entry.
 * @param sponsor - The sponsor.
 * @returns The owners, `null` for an entry that does not name its owner.
 */
function ownersOf(entry: Entry, sponsor: string): Array<string | null> {
  switch (entry.LedgerEntryType) {
    case 'RippleState':
      return trustLineOwners(entry, sponsor)
    case 'Credential':
      return [
        // eslint-disable-next-line no-bitwise -- test a ledger flag bit.
        (Number(entry.Flags ?? 0) & LSF_ACCEPTED) === 0
          ? stringField(entry, 'Issuer')
          : stringField(entry, 'Subject'),
      ]
    case 'MPTokenIssuance':
      return [stringField(entry, 'Issuer')]
    default:
      // Most entries name their owner `Account`; a few, a budget among them,
      // name it `Owner`.
      return [stringField(entry, 'Account') ?? stringField(entry, 'Owner')]
  }
}

/**
 * The accounts of the trust line sides the sponsor holds the reserve of.
 *
 * @param entry - The `RippleState` entry.
 * @param sponsor - The sponsor.
 * @returns The low side's account, the high side's, or both.
 */
function trustLineOwners(entry: Entry, sponsor: string): Array<string | null> {
  const sides: Array<[string, string]> = [
    ['LowSponsor', 'LowLimit'],
    ['HighSponsor', 'HighLimit'],
  ]
  return sides
    .filter(([sponsorField]) => entry[sponsorField] === sponsor)
    .map(([, limitField]) => {
      const limit = entry[limitField]
      return typeof limit === 'object' && limit !== null && 'issuer' in limit
        ? String(limit.issuer)
        : null
    })
}

/**
 * A string field of an entry.
 *
 * @param entry - The ledger entry.
 * @param field - The field.
 * @returns The value, or `null` when absent.
 */
function stringField(entry: Entry, field: string): string | null {
  const value = entry[field]
  return typeof value === 'string' ? value : null
}
