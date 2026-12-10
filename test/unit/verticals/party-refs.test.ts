import { Wallet } from 'xrpl'
import type {
  Clawback,
  CredentialCreate,
  DepositPreauth,
  Payment,
  PermissionedDomainSet,
  SetRegularKey,
  SubmitResponse,
  Transaction,
  TrustSet,
  TxResponse,
} from 'xrpl'

import { NATIVE_XRPL_TRANSACTORS } from '../../../src/custodians/ripple/mapping/xrpl-operations.js'
import {
  AccountNotFoundError,
  IntentValidationError,
  LocalSigner,
  SignerCapabilityError,
  SimpleXRPL,
  SimpleXRPLError,
  mpt,
} from '../../../src/index.js'
import type {
  Account,
  Custodian,
  LedgerPort,
  LedgerRequest,
  PartyRef,
  ResolvedParty,
  SimpleXRPLClient,
  SubmissionContext,
  SubmissionResult,
} from '../../../src/index.js'
import { readAccountAddress } from '../../../src/reads/read-helpers.js'

const MPT_ID = '00000001ABCDEF0123456789ABCDEF0123456789ABCDEF01'
const SOURCE = Wallet.generate().classicAddress
const SECOND = Wallet.generate().classicAddress
const ENDPOINT_ADDRESS = Wallet.generate().classicAddress
const TAGGED_ADDRESS = Wallet.generate().classicAddress
const ACCOUNT_ADDRESS = Wallet.generate().classicAddress

const ENDPOINT: PartyRef = { endpointId: 'endpoint-1' }
const TAGGED: PartyRef = { endpointId: 'endpoint-tagged' }
const ACCOUNT: PartyRef = { accountId: 'account-9' }
const ZERO_TAGGED: PartyRef = { endpointId: 'endpoint-zero' }

/** What each reference resolves to, keyed by its id. */
const DIRECTORY: Record<string, ResolvedParty> = {
  'endpoint-1': { address: ENDPOINT_ADDRESS },
  'endpoint-tagged': { address: TAGGED_ADDRESS, destinationTag: 4242 },
  'endpoint-zero': { address: TAGGED_ADDRESS, destinationTag: 0 },
  'account-9': { address: ACCOUNT_ADDRESS },
}

/** One submission the stand-in custodian received. */
interface Submission {
  readonly tx: Transaction
  readonly ctx: SubmissionContext
}

/** A client over a stand-in for Ripple Custody, and what that received. */
interface Fixture {
  readonly client: SimpleXRPLClient
  readonly submissions: Submission[]
  readonly lookups: Array<{ ref: PartyRef; account: Account }>
}

/**
 * A ledger that autofills, and reports every account as having clawback and
 * require-auth enabled so the IOU pre-checks pass.
 *
 * @returns The ledger.
 */
function ledgerStub(): LedgerPort {
  return {
    autofill: async (tx: Transaction): Promise<Transaction> => ({
      ...tx,
      Sequence: 1,
      Fee: '12',
      LastLedgerSequence: 100,
    }),
    submit: async (): Promise<SubmitResponse> =>
      ({ result: {} }) as unknown as SubmitResponse,
    submitAndWait: async (): Promise<TxResponse> =>
      ({ result: { hash: 'HASH' } }) as unknown as TxResponse,
    async request<T>(req: LedgerRequest): Promise<T> {
      if (req.command === 'account_info') {
        return {
          result: { account_data: { Flags: 0x80040000 } },
        } as unknown as T
      }
      return {} as T
    },
  }
}

/**
 * Build a client whose only signer stands in for Ripple Custody: it holds two
 * accounts, resolves references from {@link DIRECTORY}, and records every
 * submission it is handed in place of sending it.
 *
 * @returns The client and the recordings.
 */
async function custodyClient(): Promise<Fixture> {
  const submissions: Submission[] = []
  const lookups: Array<{ ref: PartyRef; account: Account }> = []
  const signer: Custodian = {
    kind: 'ripple-custody',
    primary: { address: SOURCE },
    listAccounts: async () => [
      { address: SOURCE, custodianRef: 'account-source', signer },
      { address: SECOND, custodianRef: 'account-second', signer },
    ],
    capabilities: () => ({
      nativeOps: NATIVE_XRPL_TRANSACTORS,
      allowRaw: true,
    }),
    async sign() {
      throw new Error('not implemented')
    },
    async submitAndWait(tx, ctx): Promise<SubmissionResult> {
      submissions.push({ tx, ctx })
      return {
        source: 'custody',
        response: {},
        intent: undefined,
        intentId: 'intent-1',
        txHash: 'HASH',
      }
    },
    async submitAsync() {
      throw new Error('not implemented')
    },
    async resolveParty(ref, account): Promise<ResolvedParty> {
      lookups.push({ ref, account })
      const id = 'accountId' in ref ? ref.accountId : ref.endpointId
      if (!(id in DIRECTORY)) {
        throw new IntentValidationError(`no ${id}`)
      }
      return DIRECTORY[id]
    },
  }
  const client = await SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [signer],
    ledger: ledgerStub(),
  })
  return { client, submissions, lookups }
}

describe('transfers to a Custody reference', () => {
  it('pays an endpoint: builds with its address, hands the custodian the reference', async () => {
    const { client, submissions, lookups } = await custodyClient()

    const result = await client.xrp.transfer({ to: ENDPOINT, amount: '1' })

    expect(submissions).toHaveLength(1)
    const tx = submissions[0].tx as Payment
    expect(tx.Destination).toBe(ENDPOINT_ADDRESS)
    expect(tx.DestinationTag).toBeUndefined()
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Destination: { ref: ENDPOINT, address: ENDPOINT_ADDRESS },
    })
    expect(result.intent).toStrictEqual({ to: ENDPOINT_ADDRESS, amount: '1' })
    expect(lookups).toHaveLength(1)
    expect(lookups[0].ref).toStrictEqual(ENDPOINT)
    expect(lookups[0].account.address).toBe(SOURCE)
  })

  it('applies an endpoint’s own destination tag', async () => {
    const { client, submissions } = await custodyClient()

    await client.xrp.transfer({ to: TAGGED, amount: '1' })

    const tx = submissions[0].tx as Payment
    expect(tx.Destination).toBe(TAGGED_ADDRESS)
    expect(tx.DestinationTag).toBe(4242)
  })

  it('applies an endpoint tag of 0, which is a tag like any other', async () => {
    const { client, submissions } = await custodyClient()

    await client.xrp.transfer({ to: ZERO_TAGGED, amount: '1' })
    await client.token.transfer({
      to: ZERO_TAGGED,
      amount: { value: '1', asset: mpt(MPT_ID) },
    })
    await client.iou.transfer({ to: ZERO_TAGGED, ticker: 'USD', amount: '1' })

    expect(submissions).toHaveLength(3)
    for (const { tx } of submissions) {
      expect((tx as Payment).DestinationTag).toBe(0)
    }
    await expect(
      client.xrp.transfer({ to: ZERO_TAGGED, amount: '1', destinationTag: 1 }),
    ).rejects.toBeInstanceOf(IntentValidationError)
  })

  it('refuses a destination tag that contradicts the endpoint’s', async () => {
    const { client, submissions } = await custodyClient()

    await expect(
      client.xrp.transfer({ to: TAGGED, amount: '1', destinationTag: 77 }),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(submissions).toHaveLength(0)
  })

  it('puts a caller’s destination tag on a payment to a plain address', async () => {
    const { client, submissions } = await custodyClient()

    await client.xrp.transfer({
      to: ACCOUNT_ADDRESS,
      amount: '1',
      destinationTag: 9,
    })

    const tx = submissions[0].tx as Payment
    expect(tx.DestinationTag).toBe(9)
    expect(submissions[0].ctx.partyRefs).toBeUndefined()
  })

  it('pays an MPT to a Custody account', async () => {
    const { client, submissions } = await custodyClient()

    const result = await client.token.transfer({
      to: ACCOUNT,
      amount: { value: '5', asset: mpt(MPT_ID) },
    })

    const tx = submissions[0].tx as Payment
    expect(tx.Destination).toBe(ACCOUNT_ADDRESS)
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Destination: { ref: ACCOUNT, address: ACCOUNT_ADDRESS },
    })
    expect(result.intent).toStrictEqual({ to: ACCOUNT_ADDRESS, amount: '5' })
  })

  it('pays an MPT to a tagged endpoint with a matching explicit tag', async () => {
    const { client, submissions } = await custodyClient()

    await client.token.transfer({
      to: TAGGED,
      amount: { value: '5', asset: mpt(MPT_ID) },
      destinationTag: 4242,
    })

    expect((submissions[0].tx as Payment).DestinationTag).toBe(4242)
  })

  it('pays an issued currency to an endpoint', async () => {
    const { client, submissions } = await custodyClient()

    const result = await client.iou.transfer({
      ticker: 'USD',
      to: TAGGED,
      amount: '2.5',
    })

    const tx = submissions[0].tx as Payment
    expect(tx.Destination).toBe(TAGGED_ADDRESS)
    expect(tx.DestinationTag).toBe(4242)
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Destination: { ref: TAGGED, address: TAGGED_ADDRESS },
    })
    expect(result.intent).toStrictEqual({ to: TAGGED_ADDRESS, amount: '2.5' })
  })

  it('reports a reference the custodian does not know', async () => {
    const { client, submissions } = await custodyClient()

    await expect(
      client.xrp.transfer({ to: { endpointId: 'missing' }, amount: '1' }),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(submissions).toHaveLength(0)
  })
})

describe('holders named by a Custody reference', () => {
  it('claws an MPT back from a referenced holder', async () => {
    const { client, submissions } = await custodyClient()

    const result = await client.token.clawback({
      holder: ACCOUNT,
      amount: { value: '3', asset: mpt(MPT_ID) },
    })

    expect((submissions[0].tx as Clawback).Holder).toBe(ACCOUNT_ADDRESS)
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Holder: { ref: ACCOUNT, address: ACCOUNT_ADDRESS },
    })
    expect(result.intent).toStrictEqual({
      holder: ACCOUNT_ADDRESS,
      amount: '3',
    })
  })

  it.each([
    ['grantHolder', 'MPTokenAuthorize'],
    ['revokeHolder', 'MPTokenAuthorize'],
    ['lock', 'MPTokenIssuanceSet'],
    ['unlock', 'MPTokenIssuanceSet'],
  ] as const)('token.%s names the holder', async (method, transactor) => {
    const { client, submissions } = await custodyClient()

    await client.token[method]({ mptIssuanceId: MPT_ID, holder: ENDPOINT })

    expect(submissions[0].tx).toMatchObject({
      TransactionType: transactor,
      Holder: ENDPOINT_ADDRESS,
    })
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Holder: { ref: ENDPOINT, address: ENDPOINT_ADDRESS },
    })
  })

  it('leaves the whole-issuance lock without a holder or reference', async () => {
    const { client, submissions } = await custodyClient()

    await client.token.lock({ mptIssuanceId: MPT_ID })

    expect(Reflect.get(submissions[0].tx, 'Holder')).toBeUndefined()
    expect(submissions[0].ctx.partyRefs).toBeUndefined()
  })

  it('claws an issued currency back from a referenced holder', async () => {
    const { client, submissions } = await custodyClient()

    const result = await client.iou.clawback({
      ticker: 'USD',
      holder: ACCOUNT,
      amount: '4',
    })

    const tx = submissions[0].tx as Clawback
    expect(tx.Amount).toMatchObject({ issuer: ACCOUNT_ADDRESS, value: '4' })
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Holder: { ref: ACCOUNT, address: ACCOUNT_ADDRESS },
    })
    expect(result.intent).toStrictEqual({
      holder: ACCOUNT_ADDRESS,
      amount: '4',
    })
  })

  it('resolves a trust-line holder to its address, with nothing to hand on', async () => {
    const { client, submissions } = await custodyClient()

    const result = await client.iou.authorize({
      ticker: 'USD',
      holder: ENDPOINT,
    })

    const tx = submissions[0].tx as TrustSet
    expect(tx.LimitAmount.issuer).toBe(ENDPOINT_ADDRESS)
    expect(submissions[0].ctx.partyRefs).toBeUndefined()
    expect(result.intent).toStrictEqual({ holder: ENDPOINT_ADDRESS })
  })

  it('resolves the holder once for both freeze steps', async () => {
    const { client, submissions, lookups } = await custodyClient()

    const result = await client.iou.lock({ ticker: 'USD', holder: ACCOUNT })

    expect(lookups).toHaveLength(1)
    expect(submissions).toHaveLength(2)
    for (const { tx } of submissions) {
      expect((tx as TrustSet).LimitAmount.issuer).toBe(ACCOUNT_ADDRESS)
    }
    expect(result.intent).toStrictEqual({ holder: ACCOUNT_ADDRESS })
  })
})

describe('other account fields named by a Custody reference', () => {
  it('names the account a deposit preauthorization is for', async () => {
    const { client, submissions } = await custodyClient()

    await client.account.depositPreauth({ authorize: ENDPOINT })
    await client.account.depositPreauth({ unauthorize: ACCOUNT })

    expect((submissions[0].tx as DepositPreauth).Authorize).toBe(
      ENDPOINT_ADDRESS,
    )
    expect(submissions[0].ctx.partyRefs).toStrictEqual({
      Authorize: { ref: ENDPOINT, address: ENDPOINT_ADDRESS },
    })
    expect((submissions[1].tx as DepositPreauth).Unauthorize).toBe(
      ACCOUNT_ADDRESS,
    )
    expect(submissions[1].ctx.partyRefs).toStrictEqual({
      Unauthorize: { ref: ACCOUNT, address: ACCOUNT_ADDRESS },
    })
  })

  it('resolves a regular key to its address', async () => {
    const { client, submissions } = await custodyClient()

    await client.account.setRegularKey({ regularKey: ACCOUNT })

    expect((submissions[0].tx as SetRegularKey).RegularKey).toBe(
      ACCOUNT_ADDRESS,
    )
    expect(submissions[0].ctx.partyRefs).toBeUndefined()
  })

  it.each([
    ['a tag', TAGGED],
    ['a tag of 0', ZERO_TAGGED],
  ])(
    'refuses an endpoint with %s as a regular key',
    async (_name, endpoint) => {
      // A tagged endpoint is a shared address: its key holder is someone else.
      const { client, submissions } = await custodyClient()

      await expect(
        client.account.setRegularKey({ regularKey: endpoint }),
      ).rejects.toThrow(/marks a shared address/u)
      expect(submissions).toHaveLength(0)
    },
  )

  it('takes an endpoint without a tag as a regular key', async () => {
    const { client, submissions } = await custodyClient()

    await client.account.setRegularKey({ regularKey: ENDPOINT })

    expect((submissions[0].tx as SetRegularKey).RegularKey).toBe(
      ENDPOINT_ADDRESS,
    )
  })

  it('still removes the regular key when none is given', async () => {
    const { client, submissions } = await custodyClient()

    await client.account.setRegularKey()

    expect(Reflect.get(submissions[0].tx, 'RegularKey')).toBeUndefined()
  })

  it('resolves the parties of a credential', async () => {
    const { client, submissions } = await custodyClient()

    const issued = await client.credential.issue({
      destination: ACCOUNT,
      credType: 'KYC',
    })
    const accepted = await client.credential.accept({
      issuer: ENDPOINT,
      credType: 'KYC',
    })
    await client.credential.delete({ holder: ACCOUNT, credType: 'KYC' })
    await client.credential.delete({ issuer: ENDPOINT, credType: 'KYC' })

    expect((submissions[0].tx as CredentialCreate).Subject).toBe(
      ACCOUNT_ADDRESS,
    )
    expect(issued.intent.destination).toBe(ACCOUNT_ADDRESS)
    expect(submissions[1].tx).toMatchObject({ Issuer: ENDPOINT_ADDRESS })
    expect(accepted.intent.issuer).toBe(ENDPOINT_ADDRESS)
    expect(submissions[2].tx).toMatchObject({ Subject: ACCOUNT_ADDRESS })
    expect(submissions[3].tx).toMatchObject({ Issuer: ENDPOINT_ADDRESS })
    for (const { ctx } of submissions) {
      expect(ctx.partyRefs).toBeUndefined()
    }
  })

  it('resolves the issuers a permissioned domain accepts', async () => {
    const { client, submissions } = await custodyClient()

    await client.domain
      .create({
        credList: [
          { issuer: ACCOUNT, credType: 'KYC' },
          { issuer: ENDPOINT_ADDRESS, credType: 'AML' },
        ],
      })
      // The stand-in custodian returns no metadata to read a domain id from.
      .catch(() => undefined)

    const tx = submissions[0].tx as PermissionedDomainSet
    expect(
      tx.AcceptedCredentials.map((entry) => entry.Credential.Issuer),
    ).toStrictEqual([ACCOUNT_ADDRESS, ENDPOINT_ADDRESS])
  })
})

describe('a Custody reference on another signer', () => {
  it('is refused by a local signer, before anything is built', async () => {
    const wallet = Wallet.generate()
    const ledger = ledgerStub()
    const autofill = jest.spyOn(ledger, 'autofill')
    const client = await SimpleXRPL.init({
      xrpldUrl: 'wss://x.invalid',
      signers: [LocalSigner.fromSeed(wallet.seed as string)],
      ledger,
    })

    await expect(
      client.xrp.transfer({ to: ENDPOINT, amount: '1' }),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    await expect(
      client.token.grantHolder({ mptIssuanceId: MPT_ID, holder: ACCOUNT }),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    expect(autofill).not.toHaveBeenCalled()
  })

  it('still takes a destination tag on a local payment', async () => {
    const wallet = Wallet.generate()
    const ledger = ledgerStub()
    const autofill = jest.spyOn(ledger, 'autofill')
    const client = await SimpleXRPL.init({
      xrpldUrl: 'wss://x.invalid',
      signers: [LocalSigner.fromSeed(wallet.seed as string)],
      ledger,
    })

    await client.xrp.transfer({
      to: ACCOUNT_ADDRESS,
      amount: '1',
      destinationTag: 12,
    })

    expect(autofill.mock.calls[0][0]).toMatchObject({ DestinationTag: 12 })
  })
})

describe('the source account by its Custody account id', () => {
  it('sends from the account with that id', async () => {
    const { client, submissions } = await custodyClient()

    await client.xrp.transfer(
      { to: ACCOUNT_ADDRESS, amount: '1' },
      { from: { accountId: 'account-second' } },
    )

    expect(submissions[0].tx.Account).toBe(SECOND)
    expect(submissions[0].ctx.account.address).toBe(SECOND)
  })

  it('resolves a reference through the account the write is from', async () => {
    const { client, lookups } = await custodyClient()

    await client.xrp.transfer(
      { to: ENDPOINT, amount: '1' },
      { from: { accountId: 'account-second' } },
    )

    expect(lookups[0].account.address).toBe(SECOND)
  })

  it.each([
    ['undefined', undefined],
    ['empty', ''],
    ['not a string', 7],
  ])('refuses an account id that is %s', async (_name, accountId) => {
    // An account no custodian holds has no custodian id either: a missing id
    // (an unset variable, say) must not select it.
    const wallet = Wallet.generate()
    const client = await SimpleXRPL.init({
      xrpldUrl: 'wss://x.invalid',
      signers: [LocalSigner.fromSeed(wallet.seed as string)],
      ledger: ledgerStub(),
    })
    const selector = { accountId } as unknown as { accountId: string }

    expect(() => client.resolveAccount(selector)).toThrow(IntentValidationError)
    expect(() => readAccountAddress(client, selector)).toThrow(
      IntentValidationError,
    )
  })

  it('refuses an account id given together with an address', async () => {
    const { client } = await custodyClient()
    const selector = {
      address: SOURCE,
      accountId: 'account-second',
    } as unknown as { accountId: string }

    expect(() => client.resolveAccount(selector)).toThrow(/not both/u)
  })

  it('reports an account id the client does not hold', async () => {
    const { client } = await custodyClient()

    await expect(
      client.xrp.transfer(
        { to: ACCOUNT_ADDRESS, amount: '1' },
        { from: { accountId: 'account-9' } },
      ),
    ).rejects.toBeInstanceOf(AccountNotFoundError)
  })

  it('refuses an account id that covers several addresses', async () => {
    const third = Wallet.generate().classicAddress
    const signer: Custodian = {
      kind: 'ripple-custody',
      primary: { address: SOURCE },
      listAccounts: async () => [
        { address: SOURCE, custodianRef: 'shared', signer },
        { address: third, custodianRef: 'shared', signer },
      ],
      capabilities: () => ({ nativeOps: new Set(), allowRaw: false }),
      async sign() {
        throw new Error('not implemented')
      },
      async submitAndWait() {
        throw new Error('not implemented')
      },
      async submitAsync() {
        throw new Error('not implemented')
      },
    }
    const client = await SimpleXRPL.init({
      xrpldUrl: 'wss://x.invalid',
      signers: [signer],
      ledger: ledgerStub(),
    })

    expect(() => client.resolveAccount({ accountId: 'shared' })).toThrow(
      SimpleXRPLError,
    )
    expect(() => client.resolveAccount({ accountId: 'shared' })).toThrow(
      /covers several addresses/u,
    )
  })

  it('reads the account with that id', async () => {
    const { client } = await custodyClient()

    expect(readAccountAddress(client, { accountId: 'account-second' })).toBe(
      SECOND,
    )
    expect(readAccountAddress(client, SECOND)).toBe(SECOND)
    expect(readAccountAddress(client)).toBe(SOURCE)
    expect(() => readAccountAddress(client, { accountId: 'unknown' })).toThrow(
      AccountNotFoundError,
    )
  })
})
