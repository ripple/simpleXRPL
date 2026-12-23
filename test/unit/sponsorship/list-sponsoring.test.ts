import { RippledError } from 'xrpl'

import { SimpleXRPLError } from '../../../src/index.js'
import type { LedgerRequest } from '../../../src/index.js'

import { sponsorshipClient } from './sponsorship-fixture.js'

const ACCEPTED = 0x00010000

describe('Account.listSponsoring', () => {
  it('pages through every marker and names the owner of each sponsored entry', async () => {
    const requests: LedgerRequest[] = []
    const { client, wallets } = await sponsorshipClient({
      handler(request) {
        if (request.command !== 'account_sponsoring') {
          return undefined
        }
        requests.push(request)
        const sponsor = wallets[0].classicAddress
        if (request.marker === undefined) {
          // An empty first page with a marker is not the end.
          return { result: { sponsored_objects: [], marker: 'm1' } }
        }
        return {
          result: {
            sponsored_objects: [
              {
                LedgerEntryType: 'AccountRoot',
                index: 'A1',
                Account: 'rSponsoredAccount',
                Sponsor: sponsor,
              },
              {
                LedgerEntryType: 'MPToken',
                index: 'B2',
                Account: 'rHolder',
                Sponsor: sponsor,
              },
              {
                LedgerEntryType: 'MPTokenIssuance',
                index: 'C3',
                Issuer: 'rIssuer',
                Sponsor: sponsor,
              },
              {
                // Not accepted yet: the issuer owns it.
                LedgerEntryType: 'Credential',
                index: 'D4',
                Issuer: 'rCredIssuer',
                Subject: 'rCredSubject',
                Flags: 0,
                Sponsor: sponsor,
              },
              {
                // Accepted: the holder owns it.
                LedgerEntryType: 'Credential',
                index: 'E5',
                Issuer: 'rCredIssuer',
                Subject: 'rCredSubject',
                Flags: ACCEPTED,
                Sponsor: sponsor,
              },
              {
                // Both sides sponsored by this account: one entry per side.
                LedgerEntryType: 'RippleState',
                index: 'F6',
                LowLimit: { issuer: 'rLow' },
                HighLimit: { issuer: 'rHigh' },
                LowSponsor: sponsor,
                HighSponsor: sponsor,
              },
              {
                // Only the high side is this account's.
                LedgerEntryType: 'RippleState',
                index: 'G7',
                LowLimit: { issuer: 'rLow2' },
                HighLimit: { issuer: 'rHigh2' },
                LowSponsor: 'rSomeoneElse',
                HighSponsor: sponsor,
              },
              {
                // A signer list does not name its owner.
                LedgerEntryType: 'SignerList',
                index: 'H8',
                Sponsor: sponsor,
              },
              {
                // A budget names its owner `Owner`: the sponsor itself.
                LedgerEntryType: 'Sponsorship',
                index: 'I9',
                Owner: sponsor,
                Sponsee: 'rSponsee',
              },
            ],
          },
        }
      },
    })
    const { data } = await client.account.listSponsoring({
      type: 'state',
      deletionBlockersOnly: true,
    })
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({
      account: wallets[0].classicAddress,
      ledger_index: 'validated',
      type: 'state',
      deletion_blockers_only: true,
    })
    expect(requests[1].marker).toBe('m1')
    expect(
      data.map(({ type, index, owner }) => ({ type, index, owner })),
    ).toStrictEqual([
      { type: 'AccountRoot', index: 'A1', owner: 'rSponsoredAccount' },
      { type: 'MPToken', index: 'B2', owner: 'rHolder' },
      { type: 'MPTokenIssuance', index: 'C3', owner: 'rIssuer' },
      { type: 'Credential', index: 'D4', owner: 'rCredIssuer' },
      { type: 'Credential', index: 'E5', owner: 'rCredSubject' },
      { type: 'RippleState', index: 'F6', owner: 'rLow' },
      { type: 'RippleState', index: 'F6', owner: 'rHigh' },
      { type: 'RippleState', index: 'G7', owner: 'rHigh2' },
      { type: 'SignerList', index: 'H8', owner: null },
      { type: 'Sponsorship', index: 'I9', owner: wallets[0].classicAddress },
    ])
    expect(data[0].entry.Account).toBe('rSponsoredAccount')
  })

  it('reads any account, with no filters unless asked', async () => {
    const requests: LedgerRequest[] = []
    const { client } = await sponsorshipClient({
      handler(request) {
        requests.push(request)
        return { result: { sponsored_objects: [] } }
      },
    })
    const { data } = await client.account.listSponsoring({
      account: 'rAnySponsor',
    })
    expect(data).toStrictEqual([])
    expect(requests[0].account).toBe('rAnySponsor')
    expect(requests[0].type).toBeUndefined()
    expect(requests[0].deletion_blockers_only).toBeUndefined()
  })

  it('says no server serves the method yet when the connected one does not', async () => {
    const { client } = await sponsorshipClient({
      handler() {
        throw new RippledError('Unknown method.', {
          error: 'unknownCmd',
          error_code: 32,
        })
      },
    })
    const listing = client.account.listSponsoring()
    await expect(listing).rejects.toBeInstanceOf(SimpleXRPLError)
    await expect(listing).rejects.toThrow(
      /needs a server that serves the proposed `account_sponsoring` method/u,
    )
  })

  it('passes any other server error through', async () => {
    const { client } = await sponsorshipClient({
      handler() {
        throw new RippledError('Account not found.', { error: 'actNotFound' })
      },
    })
    await expect(client.account.listSponsoring()).rejects.toBeInstanceOf(
      RippledError,
    )
  })
})
