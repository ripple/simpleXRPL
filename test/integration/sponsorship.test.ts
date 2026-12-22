import { secp256k1 } from '@noble/curves/secp256k1'
import { Client, xrpToDrops } from 'xrpl'
import type { Wallet } from 'xrpl'

import {
  ExternalSigner,
  IntentValidationError,
  LocalSigner,
  SimpleXRPL,
  XrplLedger,
} from '../../src/index.js'
import type {
  EcdsaSignature,
  ExternalSignerPort,
  SimpleXRPLClient,
} from '../../src/index.js'

/**
 * Sponsored fees and reserves end to end, for locally signed accounts and one
 * signed by an external (KMS-style) key: co-signed and budget-paid writes,
 * sponsors inside a Batch, moving and ending a reserve sponsorship, and
 * accounts created on a sponsor's reserve.
 *
 * The public Testnet doesn't have the Sponsor amendment yet, so this suite
 * runs against Devnet instead of the tier's usual endpoint. Point it at
 * another network with `XRPL_SPONSORSHIP_WS` (and `XRPL_SPONSORSHIP_FAUCET`,
 * its faucet's host, when the network is not a public one). It checks the
 * amendment first and passes without doing anything when the network lacks it.
 */
const DEFAULT_SPONSORSHIP_WS = 'wss://s.devnet.rippletest.net:51233'

// eslint-disable-next-line n/no-process-env -- the live harness reads its target endpoint from the environment
const { XRPL_SPONSORSHIP_WS, XRPL_SPONSORSHIP_FAUCET } = process.env
const WS = XRPL_SPONSORSHIP_WS ?? DEFAULT_SPONSORSHIP_WS

const LIVE_TIMEOUT_MS = 300_000
const AMENDMENT = 'Sponsor'

/** How long to wait for a faucet payment to reach a validated ledger. */
const FUNDING_POLLS = 30
const FUNDING_POLL_MS = 1000

/** `SponsorFlags`: the sponsor pays the fee, holds the reserve, or both. */
const FEE = 1
const RESERVE = 2
const FEE_AND_RESERVE = 3

/** One drop, in XRP: what a sponsored account is created with. */
const ONE_DROP_XRP = '0.000001'

const METADATA = {
  name: 'Sponsorship Test Token',
  icon: 'https://example.org/icon.png',
  asset_class: 'other',
  issuer_name: 'Example Co.',
} as const

/**
 * An external signer over a fresh in-process secp256k1 key, standing in for a
 * KMS/HSM: it only ever sees digests.
 *
 * @returns The port.
 */
function secp256k1Port(): ExternalSignerPort {
  const privateKey = secp256k1.utils.randomPrivateKey()
  const publicKeyHex = Buffer.from(secp256k1.getPublicKey(privateKey, true))
    .toString('hex')
    .toUpperCase()
  return {
    algorithm: 'secp256k1',
    publicKey: async (): Promise<string> => publicKeyHex,
    async signDigest(digest: Uint8Array): Promise<EcdsaSignature> {
      const signature = secp256k1.sign(digest, privateKey)
      return { r: signature.r, s: signature.s }
    },
  }
}

/**
 * Await a promise that is expected to reject, and return what it rejected with.
 *
 * @param promise - The promise.
 * @returns The rejection reason, or `undefined` if it resolved.
 */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

/**
 * Whether the network has the amendment enabled.
 *
 * @param ledger - A connected client.
 * @returns `true` when it has.
 */
async function amendmentEnabled(ledger: Client): Promise<boolean> {
  const response = await ledger.request({
    command: 'feature',
    feature: AMENDMENT,
  })
  // Keyed by amendment hash; older servers put the map on the result itself.
  const result = response.result as unknown as Record<string, unknown>
  const features = (result.features ?? result) as Record<
    string,
    { enabled?: boolean }
  >
  return Object.values(features).some((entry) => entry.enabled ?? false)
}

/**
 * Faucet-fund a new account and wait until a validated ledger holds it, so
 * its first transaction does not race the funding.
 *
 * @param ledger - A connected client.
 * @returns The funded wallet.
 */
async function fundedWallet(ledger: Client): Promise<Wallet> {
  const { wallet } = await ledger.fundWallet(
    null,
    XRPL_SPONSORSHIP_FAUCET === undefined
      ? undefined
      : { faucetHost: XRPL_SPONSORSHIP_FAUCET },
  )
  for (let attempt = 0; attempt < FUNDING_POLLS; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- polling one account
      await ledger.request({
        command: 'account_info',
        account: wallet.classicAddress,
        ledger_index: 'validated',
      })
      return wallet
    } catch {
      // eslint-disable-next-line no-await-in-loop -- polling one account
      await new Promise((resolve) => {
        setTimeout(resolve, FUNDING_POLL_MS)
      })
    }
  }
  throw new Error(`${wallet.classicAddress} was never funded`)
}

/** The accounts of one run, and the token they hold. */
interface World {
  readonly client: SimpleXRPLClient

  /** A second connection, for reading transactions and entries as stored. */
  readonly ledger: Client

  /** The sponsor. */
  readonly sponsor: string

  /** The sponsor's signing key. */
  readonly sponsorKey: string

  /** The client's primary account: it issues the tokens and activates. */
  readonly operator: string

  /** An account the sponsor funds a budget for. */
  readonly alice: string

  /** An account with no budget. */
  readonly bob: string

  /** An account on an external signer. */
  readonly external: string

  /** A token every account can opt in to. */
  readonly mptIssuanceId: string
}

/**
 * Sort addresses, to compare two sets of them.
 *
 * @param addresses - The addresses.
 * @returns A sorted copy.
 */
function sorted(addresses: readonly string[]): string[] {
  return Array.from(addresses).sort((left, right) => left.localeCompare(right))
}

describe('Sponsored fees and reserves (live devnet)', () => {
  let world: World | undefined

  /**
   * Declare a live test that does nothing on a network without the amendment.
   *
   * @param name - The test's name.
   * @param run - The test.
   */
  function live(name: string, run: (world: World) => Promise<void>): void {
    it(
      name,
      async () => {
        if (world !== undefined) {
          await run(world)
        }
      },
      LIVE_TIMEOUT_MS,
    )
  }

  /**
   * Issue a token from the operator.
   *
   * @param client - The client.
   * @param ticker - The token's ticker.
   * @returns The issuance id.
   */
  async function issueToken(
    client: SimpleXRPLClient,
    ticker: string,
  ): Promise<string> {
    const issued = await client.token.issue({
      assetScale: 0,
      metadata: { ...METADATA, ticker },
    })
    return issued.intent.mptIssuanceId
  }

  /**
   * A transaction as the ledger stored it.
   *
   * @param hash - The transaction's hash.
   * @returns Its fields.
   */
  async function stored(
    hash: string | undefined,
  ): Promise<Record<string, unknown>> {
    const { result } = await (world as World).ledger.request({
      command: 'tx',
      transaction: hash,
    })
    return result.tx_json
  }

  /**
   * A holder's `MPToken` entry as the ledger stores it.
   *
   * @param holder - The holder.
   * @param mptIssuanceId - The token.
   * @returns The entry, with its ledger index.
   */
  async function holding(
    holder: string,
    mptIssuanceId: string,
  ): Promise<Record<string, unknown>> {
    const { result } = await (world as World).ledger.request({
      command: 'ledger_entry',
      mptoken: { mpt_issuance_id: mptIssuanceId, account: holder },
      ledger_index: 'validated',
    })
    return { ...result.node, index: result.index }
  }

  beforeAll(async () => {
    const ledger = new Client(WS)
    await ledger.connect()
    if (!(await amendmentEnabled(ledger))) {
      // eslint-disable-next-line no-console -- a run that did nothing must say so
      console.warn(`${AMENDMENT} is not enabled on ${WS}; nothing was run.`)
      await ledger.disconnect()
      return
    }
    // One at a time: a faucet answers concurrent requests out of order.
    const operator = await fundedWallet(ledger)
    const sponsor = await fundedWallet(ledger)
    const alice = await fundedWallet(ledger)
    const bob = await fundedWallet(ledger)
    const external = await ExternalSigner.create({ signer: secp256k1Port() })
    const client = await SimpleXRPL.init({
      xrpldUrl: WS,
      signers: [
        LocalSigner.fromSeed(operator.seed as string),
        LocalSigner.fromSeed(sponsor.seed as string),
        LocalSigner.fromSeed(alice.seed as string),
        LocalSigner.fromSeed(bob.seed as string),
        external,
      ],
      ledger: new XrplLedger(WS),
    })
    await client.connect()
    // The payment that creates the external account is validated before it
    // returns.
    await client.xrp.transfer({ to: external.primary.address, amount: '30' })
    world = {
      client,
      ledger,
      sponsor: sponsor.classicAddress,
      sponsorKey: sponsor.publicKey,
      operator: operator.classicAddress,
      alice: alice.classicAddress,
      bob: bob.classicAddress,
      external: external.primary.address,
      mptIssuanceId: await issueToken(client, 'SPN'),
    }
  }, LIVE_TIMEOUT_MS)

  afterAll(async () => {
    await world?.client.disconnect()
    await world?.ledger.disconnect()
  })

  live(
    'has the sponsor co-sign a write it has no budget for',
    async (given) => {
      const { client, sponsor, bob, mptIssuanceId } = given
      const result = await client.token.authorize(
        { mptIssuanceId },
        { from: bob, sponsor: { account: sponsor } },
      )
      expect(result.sponsorship).toStrictEqual({
        sponsor,
        feePaid: true,
        reserveCovered: true,
        source: 'cosigned',
      })
      const tx = await stored(result.txHash)
      expect(tx).toMatchObject({
        Account: bob,
        Sponsor: sponsor,
        SponsorFlags: FEE_AND_RESERVE,
        SponsorSignature: { SigningPubKey: given.sponsorKey },
      })
      expect((await holding(bob, mptIssuanceId)).Sponsor).toBe(sponsor)

      // The reads show it from both sides.
      const sponsored = await client.account.listSponsored({ account: bob })
      expect(sponsored.data).toContainEqual(
        expect.objectContaining({ type: 'MPToken', sponsor }),
      )
      const sponsoring = await client.account.retrieve({ account: sponsor })
      expect(sponsoring.data.sponsoringOwnerCount).toBeGreaterThanOrEqual(1)
      const holder = await client.account.retrieve({ account: bob })
      expect(holder.data.sponsoredOwnerCount).toBe(1)
    },
  )

  live(
    'co-signs between a local and an external signer, either way round',
    async (given) => {
      const { client, sponsor, alice, external, mptIssuanceId } = given
      // An external account's write, co-signed by a local sponsor.
      const optedIn = await client.token.authorize(
        { mptIssuanceId },
        { from: external, sponsor: { account: sponsor } },
      )
      expect(optedIn.sponsorship?.source).toBe('cosigned')
      expect((await holding(external, mptIssuanceId)).Sponsor).toBe(sponsor)

      // A local account's write, co-signed by an external sponsor.
      const set = await client.account.set(
        { domain: 'example.com' },
        { from: alice, sponsor: { account: external } },
      )
      expect(await stored(set.txHash)).toMatchObject({
        Account: alice,
        Sponsor: external,
        // AccountSet creates nothing: only the fee is sponsored.
        SponsorFlags: FEE,
      })
    },
  )

  live(
    'draws on a budget with no signature, and signs when the budget requires it',
    async (given) => {
      const { client, sponsor, alice, mptIssuanceId } = given
      const from = { from: sponsor }
      const created = await client.sponsorship.create(
        { sponsee: alice, feeBudget: '1', reserveCount: 4 },
        from,
      )
      const funded = await client.sponsorship.retrieve({
        sponsee: alice,
        sponsor,
      })
      expect(funded.sponsorshipID).toBe(created.intent.sponsorshipID)
      expect(funded.data).toMatchObject({
        sponsor,
        sponsee: alice,
        feeBudget: '1',
        reserveCount: 4,
      })

      const result = await client.token.authorize(
        { mptIssuanceId },
        { from: alice, sponsor: { account: sponsor } },
      )
      expect(result.sponsorship).toStrictEqual({
        sponsor,
        feePaid: true,
        reserveCovered: true,
        source: 'pool',
      })
      const tx = await stored(result.txHash)
      expect(tx.SponsorFlags).toBe(FEE_AND_RESERVE)
      expect(tx.SponsorSignature).toBeUndefined()
      const drawn = await client.sponsorship.retrieve({
        sponsee: alice,
        sponsor,
      })
      expect(drawn.data?.reserveCount).toBe(3)
      expect(BigInt(xrpToDrops(drawn.data?.feeBudget as string))).toBe(
        1_000_000n - BigInt(tx.Fee as string),
      )

      // A budget that requires the signature still pays; the sponsor signs.
      await client.sponsorship.update(
        { sponsee: alice, requireSignForFee: true },
        from,
      )
      const signed = await client.account.set(
        { domain: 'example.org' },
        { from: alice, sponsor: { account: sponsor } },
      )
      expect(signed.sponsorship?.source).toBe('cosigned')
      const signedTx = await stored(signed.txHash)
      expect(signedTx.SponsorSignature).toMatchObject({
        SigningPubKey: given.sponsorKey,
      })
      const after = await client.sponsorship.retrieve({
        sponsee: alice,
        sponsor,
      })
      expect(BigInt(xrpToDrops(after.data?.feeBudget as string))).toBe(
        1_000_000n - BigInt(tx.Fee as string) - BigInt(signedTx.Fee as string),
      )
      await client.sponsorship.update(
        { sponsee: alice, requireSignForFee: false },
        from,
      )
    },
  )

  live(
    'sponsors batched operations from a budget, or by signing the Batch',
    async (given) => {
      const { client, ledger, sponsor, alice, bob, external } = given
      const mptIssuanceId = await issueToken(client, 'SPB')
      const options = { sponsor: { account: sponsor } }

      // Alice draws on her budget; Bob has none, so the sponsor signs the Batch.
      const result = await client.batch.submit('allOrNothing', (op) => [
        op.token.authorize({ mptIssuanceId }, { from: alice, ...options }),
        op.token.authorize({ mptIssuanceId }, { from: bob, ...options }),
        op.xrp.transfer({ to: alice, amount: '1' }),
      ])
      expect(result.intent.status).toBe('success')
      const { result: outer } = await ledger.request({
        command: 'tx',
        transaction: result.txHash as string,
      })
      const batch = outer.tx_json as unknown as {
        RawTransactions: Array<{ RawTransaction: Record<string, unknown> }>
        BatchSigners: Array<{ BatchSigner: { Account: string } }>
      }
      const [budgeted, signedFor] = batch.RawTransactions.map(
        (raw) => raw.RawTransaction,
      )
      // Inside a Batch only the reserve can be sponsored.
      expect(budgeted).toMatchObject({
        Sponsor: sponsor,
        SponsorFlags: RESERVE,
      })
      expect(budgeted.SponsorSignature).toBeUndefined()
      expect(signedFor).toMatchObject({
        Sponsor: sponsor,
        SponsorFlags: RESERVE,
      })
      expect(
        sorted(batch.BatchSigners.map((entry) => entry.BatchSigner.Account)),
      ).toStrictEqual(sorted([alice, bob, sponsor]))
      expect((await holding(alice, mptIssuanceId)).Sponsor).toBe(sponsor)
      expect((await holding(bob, mptIssuanceId)).Sponsor).toBe(sponsor)

      // A sponsor that submits the Batch signs it anyway.
      const own = await client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.authorize({ mptIssuanceId }, { from: external, ...options }),
          op.xrp.transfer({ to: external, amount: '1' }),
        ],
        { from: sponsor },
      )
      expect(own.intent.status).toBe('success')
      const { result: ownOuter } = await ledger.request({
        command: 'tx',
        transaction: own.txHash as string,
      })
      const ownBatch = ownOuter.tx_json as unknown as {
        BatchSigners: Array<{ BatchSigner: { Account: string } }>
      }
      expect(
        ownBatch.BatchSigners.map((entry) => entry.BatchSigner.Account),
      ).toStrictEqual([external])
      expect((await holding(external, mptIssuanceId)).Sponsor).toBe(sponsor)
    },
  )

  live(
    'moves an entry’s reserve to a sponsor, on to another, and back to its owner',
    async (given) => {
      const { client, sponsor, operator, bob } = given
      const mptIssuanceId = await issueToken(client, 'SPT')
      await client.token.authorize({ mptIssuanceId }, { from: bob })
      const { index } = await holding(bob, mptIssuanceId)
      const objectID = index as string

      const taken = await client.sponsorship.transfer(
        { sponsor, objectID },
        { from: bob },
      )
      expect(taken.intent).toStrictEqual({ objectID, sponsor })
      expect((await holding(bob, mptIssuanceId)).Sponsor).toBe(sponsor)

      await client.sponsorship.transfer(
        { sponsor: operator, objectID },
        { from: bob },
      )
      expect((await holding(bob, mptIssuanceId)).Sponsor).toBe(operator)

      // The sponsor ends it; Bob holds the XRP to carry the reserve again.
      const ended = await client.sponsorship.end({ sponsee: bob, objectID })
      expect(ended.intent).toMatchObject({ objectID, sponsee: bob })
      expect((await holding(bob, mptIssuanceId)).Sponsor).toBeUndefined()
    },
  )

  live(
    'moves an account’s own reserve to a sponsor, and the account ends it',
    async (given) => {
      const { client, sponsor, bob } = given
      await client.sponsorship.transfer({ sponsor }, { from: bob })
      const sponsored = await client.account.retrieve({ account: bob })
      expect(sponsored.data.sponsor).toBe(sponsor)
      expect(sponsored.data.reserve?.base).toBe('0')

      await client.sponsorship.end({}, { from: bob })
      const own = await client.account.retrieve({ account: bob })
      expect(own.data.sponsor).toBeNull()
    },
  )

  live(
    'creates an account on the operator’s reserve, hands it on, and pays it out',
    async (given) => {
      const { client, sponsor, operator } = given
      const created = client.account.create()
      const activated = await client.account.activate({
        destination: created.address,
        sponsored: true,
        defaultRipple: true,
      })
      // The new account's settings change, paid for by the operator.
      expect(await stored(activated.txHash)).toMatchObject({
        TransactionType: 'AccountSet',
        Account: created.address,
        Sponsor: operator,
        SponsorFlags: FEE,
      })
      const fresh = await client.account.retrieve({ account: created.address })
      expect(fresh.data.sponsor).toBe(operator)
      expect(fresh.data.xrpBalance).toBe(ONE_DROP_XRP)

      // It holds one drop, so the new sponsor pays the fee of the move too.
      const moved = await client.sponsorship.transfer(
        { sponsor, sponsorPaysFee: true },
        { from: created.address },
      )
      expect(await stored(moved.txHash)).toMatchObject({
        Sponsor: sponsor,
        SponsorFlags: FEE_AND_RESERVE,
      })
      const handed = await client.account.retrieve({ account: created.address })
      expect(handed.data.sponsor).toBe(sponsor)
      expect(handed.data.xrpBalance).toBe(ONE_DROP_XRP)

      // The account cannot carry its reserve: ending says what it is short...
      const end = { sponsee: created.address }
      const refused = await failureOf(
        client.sponsorship.end(end, { from: sponsor }),
      )
      expect(refused).toBeInstanceOf(IntentValidationError)
      expect((refused as Error).message).toMatch(/fundShortfall: true/u)

      // ...and the sponsor can pay that and end, in one Batch.
      const paid = await client.sponsorship.end(
        { ...end, fundShortfall: true },
        { from: sponsor },
      )
      expect(paid.intent.funded).toBeDefined()
      expect(await stored(paid.txHash)).toMatchObject({
        TransactionType: 'Batch',
        Account: sponsor,
      })
      const own = await client.account.retrieve({ account: created.address })
      expect(own.data.sponsor).toBeNull()
      expect(xrpToDrops(own.data.xrpBalance)).toBe(
        String(1n + BigInt(xrpToDrops(paid.intent.funded as string))),
      )
    },
  )

  live(
    'sponsors a trust line and a credential, and the reads name the sponsor',
    async (given) => {
      const { client, sponsor, operator, alice, bob } = given
      const options = { sponsor: { account: sponsor } }

      // The issuer's settings change is co-signed; Alice's trust line draws on
      // her budget, reserve included, since the line does not exist yet.
      await client.iou.issue({ ticker: 'USD', holder: alice }, options)
      const line = await client.iou.retrieve({
        ticker: 'USD',
        issuer: operator,
        account: alice,
      })
      expect(line.data?.sponsor).toBe(sponsor)
      expect([line.data?.lowSponsor, line.data?.highSponsor]).toContain(sponsor)

      // A credential is its issuer's entry until the subject accepts it.
      const credType = 'KYC'
      await client.credential.issue({ destination: bob, credType }, options)
      const issued = await client.credential.retrieve({
        credType,
        issuer: operator,
        account: bob,
      })
      expect(issued.data?.sponsor).toBe(sponsor)
      await client.credential.accept(
        { issuer: operator, credType },
        { from: bob, ...options },
      )
      const accepted = await client.credential.retrieve({
        credType,
        issuer: operator,
        account: bob,
      })
      expect(accepted.data?.sponsor).toBe(sponsor)
    },
  )
})
