import type { SponsorshipSummary } from '../domain/index.js'

import type { ResolvedSponsor } from './resolve.js'
import { SPF_SPONSOR_FEE, SPF_SPONSOR_RESERVE } from './rules.js'

/**
 * Summarize how a sponsored write is paid for, for its result.
 *
 * @param sponsored - How the write is authorized.
 * @param sponsored.sponsor - The sponsor's address.
 * @param sponsored.flags - The transaction's `SponsorFlags`.
 * @param sponsored.cosigned - Whether the sponsor signs it.
 * @returns The summary.
 */
export function sponsorshipSummary(sponsored: {
  sponsor: string
  flags: number | undefined
  cosigned: boolean
}): SponsorshipSummary {
  const flags = sponsored.flags ?? 0
  return {
    sponsor: sponsored.sponsor,
    // eslint-disable-next-line no-bitwise -- SponsorFlags is a bitmask.
    feePaid: (flags & SPF_SPONSOR_FEE) !== 0,
    // eslint-disable-next-line no-bitwise -- SponsorFlags is a bitmask.
    reserveCovered: (flags & SPF_SPONSOR_RESERVE) !== 0,
    source: sponsored.cosigned ? 'cosigned' : 'pool',
  }
}

/**
 * The summary of a write the pipeline resolved a sponsor for.
 *
 * @param sponsored - How the write is authorized, if it is sponsored.
 * @returns The summary, or `undefined` for an unsponsored write.
 */
export function summarizeResolved(
  sponsored: ResolvedSponsor | undefined,
): SponsorshipSummary | undefined {
  if (sponsored === undefined) {
    return undefined
  }
  return sponsorshipSummary({
    sponsor: sponsored.sponsor,
    flags: sponsored.transaction.SponsorFlags,
    cosigned: sponsored.cosigner !== undefined,
  })
}
