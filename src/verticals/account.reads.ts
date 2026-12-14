import BigNumber from 'bignumber.js'

import type { SubmissionHost } from '../pipeline/index.js'
import { dropsToXrpString, readAccountAddress } from '../reads/read-helpers.js'

import type {
  AccountListSponsoredParams,
  AccountListSponsoredResult,
  AccountReserve,
  AccountRetrieveParams,
  AccountRetrieveResult,
  SponsoredEntry,
} from './account.types.js'

/** The `account_info` fields this read shapes. */
interface AccountInfoResponse {
  readonly result: {
    readonly account_data: {
      readonly Account: string
      readonly Balance: string
      readonly Sequence: number
      readonly OwnerCount: number
      readonly Sponsor?: string
      readonly SponsoredOwnerCount?: number
      readonly SponsoringOwnerCount?: number
      readonly SponsoringAccountCount?: number
    }
    readonly account_flags?: Readonly<Record<string, boolean>>
  }
}

/** The `server_info` reserve amounts, in XRP. */
interface ReserveInfoResponse {
  readonly result?: {
    readonly info?: {
      readonly validated_ledger?: {
        readonly reserve_base_xrp?: number
        readonly reserve_inc_xrp?: number
      }
    }
  }
}

/** The `account_objects` fields {@link listSponsoredEntries} reads. */
interface AccountObjectsResponse {
  readonly result: {
    readonly account_objects: ReadonlyArray<Record<string, unknown>>
    readonly marker?: unknown
  }
}

/**
 * Fetch and shape an account's on-chain state (balance, sequence, reserve
 * driver, flags, sponsorship counts, and the reserve it must keep). No signer
 * required.
 *
 * @param host - The client the read runs against.
 * @param params - The account to read (default: the primary signer's account).
 * @returns The shaped account snapshot.
 */
export async function retrieveAccount(
  host: SubmissionHost,
  params?: AccountRetrieveParams,
): Promise<AccountRetrieveResult> {
  const address = readAccountAddress(host, params?.account)
  const [response, reserves] = await Promise.all([
    host.ledger.request<AccountInfoResponse>({
      command: 'account_info',
      account: address,
      ledger_index: 'validated',
    }),
    host.ledger.request<ReserveInfoResponse>({ command: 'server_info' }),
  ])
  const data = response.result.account_data
  const counts = {
    sponsor: data.Sponsor ?? null,
    ownerCount: data.OwnerCount,
    sponsoredOwnerCount: data.SponsoredOwnerCount ?? 0,
    sponsoringOwnerCount: data.SponsoringOwnerCount ?? 0,
    sponsoringAccountCount: data.SponsoringAccountCount ?? 0,
  }
  return {
    data: {
      address: data.Account,
      xrpBalance: dropsToXrpString(data.Balance),
      sequence: data.Sequence,
      flags: response.result.account_flags ?? {},
      ...counts,
      reserve: accountReserve(counts, reserves),
    },
  }
}

/**
 * Work out the reserve an account must keep, with sponsorship counted in:
 * no base reserve when a sponsor holds it; one owner reserve for each entry
 * it owns, less those sponsored, plus each it sponsors; and one base reserve
 * for each account it sponsors.
 *
 * @param counts - The account's sponsor and counts.
 * @param counts.sponsor - The account's sponsor, if any.
 * @param counts.ownerCount - The entries it owns.
 * @param counts.sponsoredOwnerCount - Those another account holds the reserve for.
 * @param counts.sponsoringOwnerCount - Other accounts' entries it holds the reserve for.
 * @param counts.sponsoringAccountCount - The accounts it holds the base reserve for.
 * @param reserves - The `server_info` response.
 * @returns The reserve, or `undefined` when the server reports no amounts.
 */
function accountReserve(
  counts: {
    sponsor: string | null
    ownerCount: number
    sponsoredOwnerCount: number
    sponsoringOwnerCount: number
    sponsoringAccountCount: number
  },
  reserves: ReserveInfoResponse,
): AccountReserve | undefined {
  const ledger = reserves.result?.info?.validated_ledger
  if (
    ledger?.reserve_base_xrp === undefined ||
    ledger.reserve_inc_xrp === undefined
  ) {
    return undefined
  }
  const accountXrp = new BigNumber(ledger.reserve_base_xrp)
  const entryXrp = new BigNumber(ledger.reserve_inc_xrp)
  const base = counts.sponsor === null ? accountXrp : new BigNumber(0)
  const owner = entryXrp.times(
    counts.ownerCount +
      counts.sponsoringOwnerCount -
      counts.sponsoredOwnerCount,
  )
  const sponsoring = accountXrp.times(counts.sponsoringAccountCount)
  return {
    base: base.toString(),
    owner: owner.toString(),
    sponsoring: sponsoring.toString(),
    total: base.plus(owner).plus(sponsoring).toString(),
  }
}

/**
 * List the ledger entries an account owns whose reserve another account
 * holds. No signer required.
 *
 * `account_objects` bounds the entries it scans, not those it returns, so a
 * short page does not mean the end: this reads until no marker comes back.
 * A trust line is listed only when this account's side is sponsored.
 *
 * @param host - The client the read runs against.
 * @param params - The account (default: the primary signer's account).
 * @returns The sponsored entries.
 */
export async function listSponsoredEntries(
  host: SubmissionHost,
  params?: AccountListSponsoredParams,
): Promise<AccountListSponsoredResult> {
  const address = readAccountAddress(host, params?.account)
  const objects: Array<Record<string, unknown>> = []
  let marker: unknown
  do {
    // eslint-disable-next-line no-await-in-loop -- Each page needs the previous page's marker.
    const response = await host.ledger.request<AccountObjectsResponse>({
      command: 'account_objects',
      account: address,
      ledger_index: 'validated',
      sponsored: true,
      ...(marker === undefined ? {} : { marker }),
    })
    objects.push(...response.result.account_objects)
    ;({ marker } = response.result)
  } while (marker !== undefined)
  const data = objects.flatMap((entry): SponsoredEntry[] => {
    const sponsor = sponsorOfOwnSide(entry, address)
    return sponsor === undefined
      ? []
      : [
          {
            type: String(entry.LedgerEntryType),
            index: String(entry.index),
            sponsor,
            entry,
          },
        ]
  })
  return { data }
}

/**
 * The account holding the reserve of an entry, for the side `address` owns.
 * A trust line has a sponsor for each side; any other entry has one.
 *
 * @param entry - The ledger entry.
 * @param address - The account whose side counts.
 * @returns The sponsor, or `undefined` when that side is not sponsored.
 */
export function sponsorOfOwnSide(
  entry: Readonly<Record<string, unknown>>,
  address: string,
): string | undefined {
  if (entry.LedgerEntryType !== 'RippleState') {
    return typeof entry.Sponsor === 'string' ? entry.Sponsor : undefined
  }
  const lowIssuer: unknown = Reflect.get(Object(entry.LowLimit), 'issuer')
  const sponsor = lowIssuer === address ? entry.LowSponsor : entry.HighSponsor
  return typeof sponsor === 'string' ? sponsor : undefined
}
