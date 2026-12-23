import {
  MPTokenIssuanceSetFlags,
  Wallet,
  deriveConfidentialKeypair,
} from 'xrpl'
import type { Transaction } from 'xrpl'

import {
  ConfidentialKeyError,
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type {
  Account,
  ConfidentialBalanceAmounts,
  ConfidentialBalanceRequest,
  ConfidentialSubmission,
  ConfidentialSubmitRequest,
  Custodian,
  SubmissionContext,
  SubmissionResult,
} from '../../../src/index.js'
import { failureOf } from '../batch/batch-fixture.js'

import {
  confidentialWorld,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type {
  ConfidentialWorld,
  IssuanceState,
} from './confidential-fixture.js'

// The key the signer holds for its account, as the ledger shows it.
const SIGNER_KEY = deriveConfidentialKeypair().publicKey
const OTHER_KEY = deriveConfidentialKeypair().publicKey
const HASH = /^[0-9A-F]{64}$/u

/** A signer that keeps its account's confidential key, as Ripple Custody does. */
interface KeyHoldingSigner extends Custodian {
  readonly address: string

  /** The key it holds; `undefined` until one is provisioned. */
  key: string | undefined

  /** Every confidential operation it was handed, in order. */
  readonly confidential: ConfidentialSubmitRequest[]

  /** Every other transaction it was handed, in order. */
  readonly plain: Array<{ tx: Transaction; ctx: SubmissionContext }>

  /** How many keys it was asked to provision. */
  provisioned: number

  /** What the ledger records for the next confidential operation. */
  landed?: Partial<Transaction>

  /** Thrown for every operation the signer is asked whether it can carry. */
  refusal?: Error
}

/**
 * Build a signer that holds its account's confidential key and builds the
 * confidential transactions itself.
 *
 * @param key - The key it starts with, if any.
 * @returns The signer.
 */
function keyHoldingSigner(key?: string): KeyHoldingSigner {
  const address = Wallet.generate().classicAddress
  let count = 0
  const nextHash = (): string => {
    count += 1
    return `${count}`.padStart(64, 'A')
  }
  const notImplemented = async (): Promise<never> => {
    throw new Error('not implemented in tests')
  }
  const signer: KeyHoldingSigner = {
    kind: 'ripple-custody',
    address,
    key,
    confidential: [],
    plain: [],
    provisioned: 0,
    primary: { address },
    capabilities: () => ({ nativeOps: new Set(), allowRaw: true }),
    listAccounts: async (): Promise<Account[]> => [
      { address, custodianRef: 'acc-1', ledgerId: 'xrpl-1', signer },
    ],
    sign: notImplemented,
    submitAsync: notImplemented,
    async submitAndWait(tx, ctx): Promise<SubmissionResult> {
      signer.plain.push({ tx, ctx })
      return {
        source: 'custody',
        response: {},
        intent: undefined,
        intentId: `intent-${signer.plain.length}`,
        txHash: nextHash(),
      }
    },
    async submitConfidential(request): Promise<ConfidentialSubmission> {
      signer.confidential.push(request)
      return {
        result: {
          source: 'custody',
          response: {},
          intent: undefined,
          intentId: `intent-${signer.confidential.length}`,
          txHash: nextHash(),
        },
        transaction: signer.landed as Transaction | undefined,
      }
    },
    checkConfidential(): void {
      if (signer.refusal !== undefined) {
        throw signer.refusal
      }
    },
    confidentialPublicKey: async () => signer.key,
    async provisionConfidentialKey(): Promise<string> {
      signer.provisioned += 1
      signer.key ??= SIGNER_KEY
      return signer.key
    },
  }
  return signer
}

/** A world with a fourth account whose signer holds its confidential key. */
interface CustodialWorld extends ConfidentialWorld {
  readonly signer: KeyHoldingSigner
  readonly custodial: string
}

/**
 * Build a world whose extra account holds the token, with its confidential
 * key held by the signer.
 *
 * @param key - The key the signer holds; pass `null` for none yet.
 * @returns The world.
 */
async function custodialWorld(
  key: string | null = SIGNER_KEY,
): Promise<CustodialWorld> {
  const signer = keyHoldingSigner(key ?? undefined)
  const world = await confidentialWorld({ extraSigners: [signer] })
  world.ledger.holdings.set(signer.address, {
    MPTokenIssuanceID: world.mptIssuanceId,
    Flags: 0,
    MPTAmount: '100000',
  })
  return { ...world, signer, custodial: signer.address }
}

/**
 * Give the custodial holder a confidential balance. The amounts do not
 * matter: this client cannot read them.
 *
 * @param world - The world.
 * @param options - Overrides.
 * @param options.inbox - Whether the ledger has an inbox value (default yes).
 * @param options.publicKey - The registered key (default the signer's).
 */
async function setCustodialBalance(
  world: CustodialWorld,
  options: { inbox?: boolean; publicKey?: string } = {},
): Promise<void> {
  await setConfidentialBalance(world, world.custodial, {
    spending: BigInt(500),
    inbox: BigInt(200),
    publicKey: options.publicKey ?? SIGNER_KEY,
  })
  if (options.inbox === false) {
    const holding = world.ledger.holdings.get(world.custodial)
    delete holding?.ConfidentialBalanceInbox
  }
}

/**
 * Make the signer's account the token's issuer, with its key registered.
 *
 * @param world - The world.
 */
function makeCustodialIssuer(world: CustodialWorld): void {
  const issuance = world.ledger.issuance as IssuanceState
  issuance.Issuer = world.custodial
  issuance.IssuerEncryptionKey = SIGNER_KEY
  world.ledger.holdings.delete(world.custodial)
}

describe('confidential writes for an account whose signer holds the key', () => {
  it('hands a conversion to the signer, with no key and no proof', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)

    const result = await world.client.token.convertToConfidential(
      { amount: world.amount('5') },
      { from: world.custodial, idempotencyKey: 'key-1' },
    )

    expect(world.signer.confidential).toHaveLength(1)
    const [{ operation, context }] = world.signer.confidential
    expect(operation).toStrictEqual({
      operation: 'convert',
      account: world.custodial,
      amount: BigInt(500),
      mptIssuanceID: world.mptIssuanceId,
    })
    expect(context.account.address).toBe(world.custodial)
    expect(context.idempotencyKey).toBe('key-1')
    expect(result).toMatchObject({
      source: 'custody',
      intentId: 'intent-1',
      idempotencyKey: 'key-1',
      intent: { mptIssuanceId: world.mptIssuanceId, keyRegistered: false },
    })
    expect(result.intent.keyRegistrationTxHash).toBeUndefined()
    expect(result.txHash).toMatch(HASH)
    // Nothing was built or signed in this process.
    expect(world.ledger.submitted).toHaveLength(0)
  })

  // Such a signer registers the key with a conversion of nothing, and sends
  // a first conversion of an amount without the key, which the ledger rejects.
  it('registers the key with a conversion of nothing ahead of a first conversion', async () => {
    const world = await custodialWorld()

    const result = await world.client.token.convertToConfidential(
      { amount: world.amount('5') },
      { from: world.custodial, idempotencyKey: 'key-1' },
    )

    const [register, convert] = world.signer.confidential
    expect(world.signer.confidential).toHaveLength(2)
    expect(register.operation).toMatchObject({
      operation: 'convert',
      amount: BigInt(0),
    })
    // The idempotency key names the conversion, not the registration.
    expect(register.context.idempotencyKey).not.toBe('key-1')
    expect(convert.operation).toMatchObject({
      operation: 'convert',
      amount: BigInt(500),
    })
    expect(convert.context.idempotencyKey).toBe('key-1')
    expect(result.intent.keyRegistered).toBe(true)
    expect(result.intent.keyRegistrationTxHash).toMatch(HASH)
  })

  it('registers the key in a first conversion of nothing itself', async () => {
    const world = await custodialWorld()
    world.signer.landed = {
      TransactionType: 'ConfidentialMPTConvert',
      HolderEncryptionKey: SIGNER_KEY,
    }

    const result = await world.client.token.convertToConfidential(
      { amount: world.amount('0') },
      { from: world.custodial },
    )

    expect(world.signer.confidential).toHaveLength(1)
    expect(result.intent.keyRegistered).toBe(true)
    expect(result.intent.keyRegistrationTxHash).toBeUndefined()
  })

  it('passes fee and dry-run on for the signer to honour', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)

    await world.client.token.convertToConfidential(
      { amount: world.amount('5') },
      { from: world.custodial, dryRun: true, fee: { maxFeeDrops: '5000' } },
    )

    expect(world.signer.confidential[0].context).toMatchObject({
      dryRun: true,
      fee: { maxFeeDrops: '5000' },
    })
    expect(world.signer.confidential[0].context.idempotencyKey).toEqual(
      expect.any(String),
    )
  })

  it('refuses when the signer holds no key yet, naming how to get one', async () => {
    const world = await custodialWorld(null)

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('5') },
        { from: world.custodial },
      ),
    ).rejects.toThrow(/account\.createConfidentialKey/u)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('ignores a key bound on the client for such an account', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    // Bound before the signer was known to hold the key, e.g. at init.
    world.client.confidentialKeys.bind(
      world.custodial,
      world.keys.alice.seed as string,
    )

    await world.client.token.convertToConfidential(
      { amount: world.amount('5') },
      { from: world.custodial },
    )

    expect(world.signer.confidential).toHaveLength(1)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses a balance registered under a key the signer does not hold', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world, { publicKey: OTHER_KEY })

    const error = await failureOf(
      world.client.token.convertToPublic(
        { amount: world.amount('1') },
        { from: world.custodial },
      ),
    )

    expect(error).toBeInstanceOf(ConfidentialKeyError)
    expect((error as Error).message).toMatch(/outside the account's signer/u)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('merges before a transfer whenever the ledger has an inbox value', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    await setConfidentialBalance(world, world.bob, {
      spending: BigInt(0),
      inbox: BigInt(0),
    })

    const result = await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('3') },
      { from: world.custodial, idempotencyKey: 'key-2' },
    )

    const [merge, send] = world.signer.confidential
    expect(merge.operation).toStrictEqual({
      operation: 'mergeInbox',
      account: world.custodial,
      mptIssuanceID: world.mptIssuanceId,
    })
    // The idempotency key names the transfer, not the merge ahead of it.
    expect(merge.context.idempotencyKey).not.toBe('key-2')
    expect(send.operation).toStrictEqual({
      operation: 'send',
      account: world.custodial,
      destination: world.bob,
      amount: BigInt(300),
      mptIssuanceID: world.mptIssuanceId,
      destinationTag: undefined,
    })
    expect(send.context.idempotencyKey).toBe('key-2')
    expect(result.intent.mergeTxHash).toMatch(HASH)
  })

  it('does not merge when told not to, or when the ledger has no inbox', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    await setConfidentialBalance(world, world.bob, {
      spending: BigInt(0),
      inbox: BigInt(0),
    })

    const result = await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('3'), mergeFirst: false },
      { from: world.custodial },
    )
    expect(
      world.signer.confidential.map((sent) => sent.operation.operation),
    ).toStrictEqual(['send'])
    expect(result.intent.mergeTxHash).toBeUndefined()

    await setCustodialBalance(world, { inbox: false })
    await world.client.token.convertToPublic(
      { amount: world.amount('1') },
      { from: world.custodial },
    )
    expect(
      world.signer.confidential.map((sent) => sent.operation.operation),
    ).toStrictEqual(['send', 'convertBack'])
  })

  it('converts back to public through the signer', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world, { inbox: false })

    const result = await world.client.token.convertToPublic(
      { amount: world.amount('2.5') },
      { from: world.custodial },
    )

    expect(world.signer.confidential[0].operation).toStrictEqual({
      operation: 'convertBack',
      account: world.custodial,
      amount: BigInt(250),
      mptIssuanceID: world.mptIssuanceId,
    })
    expect(result.intent).toMatchObject({ amount: '2.5' })
  })

  it('locks the holder, then claws back, reading the amount off the ledger', async () => {
    const world = await custodialWorld()
    makeCustodialIssuer(world)
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(700),
      inbox: BigInt(0),
    })
    world.signer.landed = {
      TransactionType: 'ConfidentialMPTClawback',
      MPTAmount: '700',
    }

    const result = await world.client.token.confidentialClawback(
      { mptIssuanceId: world.mptIssuanceId, holder: world.alice },
      { from: world.custodial },
    )

    expect(world.signer.plain).toHaveLength(1)
    expect(world.signer.plain[0].tx).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      Holder: world.alice,
      Flags: MPTokenIssuanceSetFlags.tfMPTLock,
    })
    expect(world.signer.confidential[0].operation).toStrictEqual({
      operation: 'clawback',
      account: world.custodial,
      holder: world.alice,
      mptIssuanceID: world.mptIssuanceId,
    })
    expect(result.intent).toMatchObject({ holder: world.alice, amount: '700' })
    expect(result.intent.lockTxHash).toMatch(HASH)
  })

  // A refusal the signer can give without looking at the ledger must not
  // cost a merge first: the merge is a governed transaction of its own.
  it('asks the signer before merging, so a refusal costs no merge', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    await setConfidentialBalance(world, world.bob, {
      spending: BigInt(0),
      inbox: BigInt(0),
    })
    world.signer.refusal = new SignerCapabilityError('no destination tags')

    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('3'), destinationTag: 7 },
        { from: world.custodial },
      ),
    ).rejects.toThrow(world.signer.refusal)
    await expect(
      world.client.token.convertToPublic(
        { amount: world.amount('1') },
        { from: world.custodial },
      ),
    ).rejects.toThrow(world.signer.refusal)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('asks the signer before locking the holder for a clawback', async () => {
    const world = await custodialWorld()
    makeCustodialIssuer(world)
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(700),
      inbox: BigInt(0),
    })
    world.signer.refusal = new SignerCapabilityError('not on this release')

    await expect(
      world.client.token.confidentialClawback(
        { mptIssuanceId: world.mptIssuanceId, holder: world.alice },
        { from: world.custodial },
      ),
    ).rejects.toThrow(world.signer.refusal)
    expect(world.signer.plain).toHaveLength(0)
    expect(world.signer.confidential).toHaveLength(0)
  })

  // Without the key the one empty balance this client can see is a token
  // with nothing confidential outstanding at all.
  it('does not lock a holder when the token has no confidential balance outstanding', async () => {
    const world = await custodialWorld()
    makeCustodialIssuer(world)
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(0),
      inbox: BigInt(0),
    })

    await expect(
      world.client.token.confidentialClawback(
        { mptIssuanceId: world.mptIssuanceId, holder: world.alice },
        { from: world.custodial },
      ),
    ).rejects.toThrow(/no confidential balance/u)
    expect(world.signer.plain).toHaveLength(0)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('still checks the ledger before handing anything to the signer', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)

    // Bob holds the token but has no confidential balance to receive into.
    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1') },
        { from: world.custodial },
      ),
    ).rejects.toThrow(IntentValidationError)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('refuses such an operation inside a Batch', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox(
            { mptIssuanceId: world.mptIssuanceId },
            { from: world.custodial },
          ),
          op.xrp.transfer(
            { to: world.bob, amount: '1' },
            { from: world.alice },
          ),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/cannot go in a Batch/u)
    expect(world.signer.confidential).toHaveLength(0)
    expect(world.ledger.submitted).toHaveLength(0)
  })
})

describe('confidential keys for an account whose signer holds them', () => {
  it('has the signer create the key, and returns no seed', async () => {
    const world = await custodialWorld(null)

    const created = await world.client.account.createConfidentialKey({
      account: world.custodial,
    })

    expect(created).toStrictEqual({
      account: world.custodial,
      publicKey: SIGNER_KEY,
    })
    expect(world.signer.provisioned).toBe(1)
    expect(
      world.client.confidentialKeys.publicKey(world.custodial),
    ).toBeUndefined()
  })

  it('says so when the signer offers no way to create its key', async () => {
    const world = await custodialWorld(null)
    Reflect.deleteProperty(world.signer, 'provisionConfidentialKey')

    await expect(
      world.client.account.createConfidentialKey({ account: world.custodial }),
    ).rejects.toThrow(SignerCapabilityError)
    expect(
      world.client.confidentialKeys.publicKey(world.custodial),
    ).toBeUndefined()
  })

  it('refuses to bind a key from outside', async () => {
    const world = await custodialWorld()

    expect(() =>
      world.client.account.bindConfidentialKey({
        account: world.custodial,
        seed: world.keys.alice.seed as string,
      }),
    ).toThrow(ConfidentialKeyError)
  })
})

describe('issuing a confidential token from an account whose signer holds the key', () => {
  it('registers the key the signer holds as the issuer key', async () => {
    const world = await custodialWorld()
    makeCustodialIssuer(world)
    const issuance = world.ledger.issuance as IssuanceState
    delete issuance.IssuerEncryptionKey

    const result = await world.client.token.enableConfidential(
      { mptIssuanceId: world.mptIssuanceId, auditorEncryptionKey: OTHER_KEY },
      { from: world.custodial },
    )

    expect(world.signer.plain[0].tx).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      Account: world.custodial,
      IssuerEncryptionKey: SIGNER_KEY,
      AuditorEncryptionKey: OTHER_KEY,
    })
    expect(result.intent).toMatchObject({ issuerEncryptionKey: SIGNER_KEY })
  })

  it('refuses a different issuer key, which the signer could not claw back with', async () => {
    const world = await custodialWorld()
    makeCustodialIssuer(world)
    delete (world.ledger.issuance as IssuanceState).IssuerEncryptionKey

    await expect(
      world.client.token.enableConfidential(
        { mptIssuanceId: world.mptIssuanceId, issuerEncryptionKey: OTHER_KEY },
        { from: world.custodial },
      ),
    ).rejects.toThrow(/Leave `issuerEncryptionKey` out/u)
    expect(world.signer.plain).toHaveLength(0)
  })

  it('refuses to issue before the signer holds a key, creating nothing', async () => {
    const world = await custodialWorld(null)

    await expect(
      world.client.token.issue(
        {
          metadata: {
            ticker: 'CONF',
            name: 'Confidential',
            icon: 'https://example.com/icon.png',
            asset_class: 'other',
            issuer_name: 'Example',
          },
          allowConfidentialBalance: true,
        },
        { from: world.custodial },
      ),
    ).rejects.toThrow(ConfidentialKeyError)
    expect(world.signer.plain).toHaveLength(0)
  })
})

describe('reading the confidential balance of an account whose signer holds the key', () => {
  it('returns the ciphertexts, and only the amounts a key bound here can read', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)

    const balance = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.custodial,
    })

    expect(balance.data).toMatchObject({ holderEncryptionKey: SIGNER_KEY })
    expect(balance.data?.raw.spending).toEqual(expect.any(String))
    // The holder's own view needs the key the signer keeps.
    expect(balance.data?.spending).toBeUndefined()
    expect(balance.data?.inbox).toBeUndefined()
    // The issuer's key is bound on this client, so its copy of the total reads.
    expect(balance.data).toMatchObject({ total: '700', decryptedAs: 'issuer' })
  })

  /**
   * Have the signer report what the balance decrypts to, as a backend that
   * keeps the key can.
   *
   * @param world - The world.
   * @param amounts - What it reports.
   * @returns Every request the signer is then asked.
   */
  function reportBalance(
    world: CustodialWorld,
    amounts: ConfidentialBalanceAmounts,
  ): ConfidentialBalanceRequest[] {
    const asked: ConfidentialBalanceRequest[] = []
    Object.assign(world.signer, {
      async readConfidentialBalance(
        request: ConfidentialBalanceRequest,
      ): Promise<ConfidentialBalanceAmounts> {
        asked.push(request)
        return amounts
      },
    })
    return asked
  }

  it('returns what the signer reports as the holder’s own view', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    const asked = reportBalance(world, {
      spending: BigInt(500),
      inbox: BigInt(200),
    })

    const balance = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.custodial,
    })

    // The holder's view wins over the issuer's copy of the total.
    expect(balance.data).toMatchObject({
      spending: '500',
      inbox: '200',
      total: '700',
      decryptedAs: 'holder',
      holderEncryptionKey: SIGNER_KEY,
    })
    expect(balance.data?.raw.spending).toEqual(expect.any(String))
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      account: { address: world.custodial },
      mptIssuanceID: world.mptIssuanceId,
    })
  })

  it('leaves the total out when the signer reports only part of the balance', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    reportBalance(world, { spending: BigInt(500) })

    const balance = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.custodial,
    })

    expect(balance.data).toMatchObject({
      spending: '500',
      decryptedAs: 'holder',
    })
    expect(balance.data?.inbox).toBeUndefined()
    expect(balance.data?.total).toBeUndefined()
  })

  it('reads with a key bound here when the signer reports nothing', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    reportBalance(world, {})

    const balance = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.custodial,
    })

    expect(balance.data).toMatchObject({ total: '700', decryptedAs: 'issuer' })
    expect(balance.data?.spending).toBeUndefined()
  })

  it('does not ask the signer about a holding with no confidential balance', async () => {
    const world = await custodialWorld()
    const asked = reportBalance(world, { spending: BigInt(1) })

    const balance = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.custodial,
    })

    expect(asked).toHaveLength(0)
    expect(balance.data?.spending).toBeUndefined()
    expect(balance.data?.decryptedAs).toBeUndefined()
  })
})

describe('a sponsor on an operation the signer builds itself', () => {
  it('hands the signer the sponsor a budget authorizes', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    world.ledger.budget = {
      LedgerEntryType: 'Sponsorship',
      Flags: 0,
      FeeAmount: '1000000',
      RemainingOwnerCount: 0,
    }

    const result = await world.client.token.mergeInbox(
      { mptIssuanceId: world.mptIssuanceId },
      { from: world.custodial, sponsor: { account: world.alice } },
    )

    expect(world.signer.confidential).toHaveLength(1)
    // spfSponsorFee: a confidential transaction creates nothing.
    expect(world.signer.confidential[0].sponsorship).toStrictEqual({
      sponsor: world.alice,
      flags: 1,
    })
    expect(result.sponsorship).toStrictEqual({
      sponsor: world.alice,
      feePaid: true,
      reserveCovered: false,
      source: 'pool',
    })
  })

  it('sponsors the key registration ahead of a first conversion too', async () => {
    const world = await custodialWorld()
    world.ledger.budget = {
      LedgerEntryType: 'Sponsorship',
      Flags: 0,
      FeeAmount: '1000000',
      RemainingOwnerCount: 0,
    }

    await world.client.token.convertToConfidential(
      { amount: world.amount('5') },
      { from: world.custodial, sponsor: { account: world.alice } },
    )

    expect(world.signer.confidential).toHaveLength(2)
    expect(
      world.signer.confidential.map((request) => request.sponsorship),
    ).toStrictEqual([
      { sponsor: world.alice, flags: 1 },
      { sponsor: world.alice, flags: 1 },
    ])
  })

  it('refuses a budget with no fee left before handing anything over', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    world.ledger.budget = {
      LedgerEntryType: 'Sponsorship',
      Flags: 0,
      RemainingOwnerCount: 3,
    }

    const error = await failureOf(
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.custodial, sponsor: { account: world.alice } },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/no fee budget left/u)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('refuses a sponsor with no budget, since the signer takes no co-signature', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)

    const error = await failureOf(
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.custodial, sponsor: { account: world.alice } },
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/takes no co-signature/u)
    expect(world.signer.confidential).toHaveLength(0)
  })
})
