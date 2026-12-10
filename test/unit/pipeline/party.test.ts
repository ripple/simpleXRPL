import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type {
  Account,
  Custodian,
  Party,
  PartyRef,
  ResolvedParty,
} from '../../../src/index.js'
import {
  partyRefsOf,
  resolveOptionalParty,
  resolveParty,
  settleDestinationTag,
} from '../../../src/pipeline/party.js'

const NOT_IMPLEMENTED = async (): Promise<never> => {
  throw new Error('not implemented')
}

/**
 * An account whose signer resolves references from a fixed table.
 *
 * @param table - What each reference resolves to, keyed by its id.
 * @returns The account, and the lookups its signer received.
 */
function resolvingAccount(table: Record<string, ResolvedParty>): {
  account: Account
  lookups: Array<{ ref: PartyRef; account: Account }>
} {
  const lookups: Array<{ ref: PartyRef; account: Account }> = []
  const signer: Custodian = {
    kind: 'ripple-custody',
    primary: { address: 'rSource' },
    listAccounts: async () => [],
    capabilities: () => ({ nativeOps: new Set(), allowRaw: false }),
    sign: NOT_IMPLEMENTED,
    submitAndWait: NOT_IMPLEMENTED,
    submitAsync: NOT_IMPLEMENTED,
    async resolveParty(ref, account): Promise<ResolvedParty> {
      lookups.push({ ref, account })
      return table['accountId' in ref ? ref.accountId : ref.endpointId]
    },
  }
  return { account: { address: 'rSource', signer }, lookups }
}

/** An account held by a signer with no references of its own. */
const LOCAL_ACCOUNT = {
  address: 'rLocal',
  signer: { kind: 'local' },
} as unknown as Account

describe('resolveParty', () => {
  it('returns a plain address as is, without asking the signer', async () => {
    const { account, lookups } = resolvingAccount({})

    await expect(resolveParty(account, 'rDest', 'to')).resolves.toStrictEqual({
      address: 'rDest',
    })
    expect(lookups).toHaveLength(0)
  })

  it('resolves an endpoint through the source account’s signer', async () => {
    const { account, lookups } = resolvingAccount({
      'endpoint-1': { address: 'rEndpoint', destinationTag: 7 },
    })

    const resolved = await resolveParty(
      account,
      { endpointId: 'endpoint-1' },
      'to',
    )

    expect(resolved).toStrictEqual({
      address: 'rEndpoint',
      destinationTag: 7,
      ref: { endpointId: 'endpoint-1' },
    })
    expect(lookups).toStrictEqual([
      { ref: { endpointId: 'endpoint-1' }, account },
    ])
  })

  it('resolves an account id', async () => {
    const { account } = resolvingAccount({
      'account-1': { address: 'rAccount' },
    })

    await expect(
      resolveParty(account, { accountId: 'account-1' }, 'holder'),
    ).resolves.toStrictEqual({
      address: 'rAccount',
      destinationTag: undefined,
      ref: { accountId: 'account-1' },
    })
  })

  it('refuses a reference on a signer that has none', async () => {
    const attempt = resolveParty(LOCAL_ACCOUNT, { endpointId: 'e' }, 'to')

    await expect(attempt).rejects.toBeInstanceOf(SignerCapabilityError)
    await expect(attempt).rejects.toThrow(/`to`.*local signer/u)
  })

  it.each([
    ['both ids', { accountId: 'a', endpointId: 'e' }],
    ['no id', {}],
    ['an empty id', { endpointId: '' }],
    ['a non-string id', { accountId: 5 }],
    ['null', null],
    ['a number', 12],
  ])('rejects %s', async (_name, party) => {
    const { account, lookups } = resolvingAccount({})

    await expect(
      resolveParty(account, party as unknown as Party, 'holder'),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(lookups).toHaveLength(0)
  })
})

describe('resolveOptionalParty', () => {
  it('passes an omitted party through', async () => {
    const { account } = resolvingAccount({})

    await expect(
      resolveOptionalParty(account, undefined, 'holder'),
    ).resolves.toBeUndefined()
  })

  it('resolves a given party', async () => {
    const { account } = resolvingAccount({})

    await expect(
      resolveOptionalParty(account, 'rHolder', 'holder'),
    ).resolves.toStrictEqual({ address: 'rHolder' })
  })
})

describe('settleDestinationTag', () => {
  it('uses the caller’s tag for a plain address', () => {
    expect(settleDestinationTag({ address: 'rDest' }, 42)).toBe(42)
  })

  it('leaves a plain address untagged when none is given', () => {
    expect(
      settleDestinationTag({ address: 'rDest' }, undefined),
    ).toBeUndefined()
  })

  it('applies the destination’s own tag when the caller gives none', () => {
    expect(
      settleDestinationTag(
        { address: 'rDest', destinationTag: 4242 },
        undefined,
      ),
    ).toBe(4242)
  })

  it('accepts a caller tag that matches the destination’s', () => {
    expect(
      settleDestinationTag({ address: 'rDest', destinationTag: 4242 }, 4242),
    ).toBe(4242)
  })

  it('refuses a caller tag that contradicts the destination’s', () => {
    expect(() =>
      settleDestinationTag({ address: 'rDest', destinationTag: 4242 }, 77),
    ).toThrow(IntentValidationError)
  })

  it.each([-1, 1.5, 4294967296, Number.NaN])('refuses %p as a tag', (tag) => {
    expect(() => settleDestinationTag({ address: 'rDest' }, tag)).toThrow(
      IntentValidationError,
    )
  })

  it('accepts the bounds of the tag range', () => {
    expect(settleDestinationTag({ address: 'rDest' }, 0)).toBe(0)
    expect(settleDestinationTag({ address: 'rDest' }, 4294967295)).toBe(
      4294967295,
    )
  })
})

describe('partyRefsOf', () => {
  it('keeps the reference behind each resolved field', () => {
    expect(
      partyRefsOf({
        Destination: { address: 'rDest', ref: { endpointId: 'e' } },
        Holder: { address: 'rHolder', ref: { accountId: 'a' } },
      }),
    ).toStrictEqual({
      Destination: { ref: { endpointId: 'e' }, address: 'rDest' },
      Holder: { ref: { accountId: 'a' }, address: 'rHolder' },
    })
  })

  it('is undefined when every party was a plain address or omitted', () => {
    expect(
      partyRefsOf({ Destination: { address: 'rDest' }, Holder: undefined }),
    ).toBeUndefined()
  })
})
