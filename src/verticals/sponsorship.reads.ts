import type { LedgerEntry } from 'xrpl'

import type { SubmissionHost } from '../pipeline/index.js'
import { dropsToXrpString, readAccountAddress } from '../reads/read-helpers.js'
import { readBudget } from '../sponsorship/resolve.js'
import {
  LSF_REQUIRE_SIGN_FOR_FEE,
  LSF_REQUIRE_SIGN_FOR_RESERVE,
} from '../sponsorship/rules.js'
import type {
  SponsorshipData,
  SponsorshipListParams,
  SponsorshipListResult,
  SponsorshipRetrieveParams,
  SponsorshipRetrieveResult,
} from '../sponsorship/types.js'

/** The `account_objects` fields {@link listSponsorships} reads. */
interface SponsorshipObjectsResponse {
  readonly result: {
    readonly account_objects: readonly LedgerEntry.Sponsorship[]
    readonly marker?: unknown
  }
}

/**
 * Shape a `Sponsorship` ledger entry.
 *
 * @param entry - The entry.
 * @returns The budget, in SDK terms.
 */
export function shapeSponsorship(
  entry: LedgerEntry.Sponsorship,
): SponsorshipData {
  const maxFee = entry.MaxFee ?? '0'
  return {
    sponsorshipID: entry.index,
    sponsor: entry.Owner,
    sponsee: entry.Sponsee,
    feeBudget:
      entry.FeeAmount === undefined ? null : dropsToXrpString(entry.FeeAmount),
    maxFeeDrops: maxFee === '0' ? null : maxFee,
    reserveCount: entry.RemainingOwnerCount ?? 0,
    // eslint-disable-next-line no-bitwise -- Ledger flags are a bitmask.
    requireSignForFee: (entry.Flags & LSF_REQUIRE_SIGN_FOR_FEE) !== 0,
    // eslint-disable-next-line no-bitwise -- Ledger flags are a bitmask.
    requireSignForReserve: (entry.Flags & LSF_REQUIRE_SIGN_FOR_RESERVE) !== 0,
  }
}

/**
 * Read the budget between a sponsor and a sponsee. No signer required.
 *
 * @param host - The client the read runs against.
 * @param params - The sponsee, and the sponsor (default: the primary).
 * @returns The budget, or `undefined` data when there is none.
 */
export async function retrieveSponsorship(
  host: SubmissionHost,
  params: SponsorshipRetrieveParams,
): Promise<SponsorshipRetrieveResult> {
  const sponsor = readAccountAddress(host, params.sponsor)
  const entry = await readBudget(host, sponsor, params.sponsee)
  return entry === undefined
    ? { sponsorshipID: undefined, data: undefined }
    : { sponsorshipID: entry.index, data: shapeSponsorship(entry) }
}

/**
 * List the budgets an account is on one side of. No signer required.
 *
 * A budget sits in both accounts' owner directories, so one request serves
 * both sides; `role` keeps those where the account is on that side.
 *
 * @param host - The client the read runs against.
 * @param params - The account (default: the primary) and side (default:
 * sponsor).
 * @returns The budgets and their ledger indexes.
 */
export async function listSponsorships(
  host: SubmissionHost,
  params?: SponsorshipListParams,
): Promise<SponsorshipListResult> {
  const address = readAccountAddress(host, params?.account)
  const role = params?.role ?? 'sponsor'
  const entries: LedgerEntry.Sponsorship[] = []
  let marker: unknown
  do {
    // eslint-disable-next-line no-await-in-loop -- Each page needs the previous page's marker.
    const response = await host.ledger.request<SponsorshipObjectsResponse>({
      command: 'account_objects',
      account: address,
      type: 'sponsorship',
      ledger_index: 'validated',
      ...(marker === undefined ? {} : { marker }),
    })
    entries.push(...response.result.account_objects)
    ;({ marker } = response.result)
  } while (marker !== undefined)
  const side = role === 'sponsor' ? 'Owner' : 'Sponsee'
  const data = entries
    .filter((entry) => entry[side] === address)
    .map(shapeSponsorship)
  return { sponsorships: data.map((budget) => budget.sponsorshipID), data }
}
