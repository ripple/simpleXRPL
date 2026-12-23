/**
 * Each block below is one run of steps that build on each other, so a step
 * that fails skips the rest of its block. The other blocks still run.
 *
 * @jest-environment ./test/contract/helpers/chained-blocks-environment.cjs
 */

import { Client, xrpToDrops } from 'xrpl'

import {
  RippleCustody,
  SignerCapabilityError,
  SimpleXRPL,
  mpt,
} from '../../src/index.js'
import type {
  Amount,
  BatchOutcome,
  SimpleXRPLClient,
  SponsorshipData,
  SubmissionResult,
} from '../../src/index.js'

import { contractSuite } from './helpers/contract-gate.js'
import { ensureEndpoint } from './helpers/custody-endpoints.js'

/**
 * Contract tests against a pre-release Ripple Custody build: the features no
 * official release has yet, starting with Batch. They need their own instance,
 * accounts and XRPL network, so they are configured apart from the sandbox
 * suite and skip themselves when that configuration is absent. The recipient
 * must be a second account in the same Custody domain: it also co-signs.
 */
const REQUIRED_ENV = [
  'RIPPLE_CUSTODY_DEVBOX_GATEWAY_URL',
  'RIPPLE_CUSTODY_DEVBOX_AUTH_SIGNING_KEY',
  'RIPPLE_CUSTODY_DEVBOX_AUTH_TOKEN_URL',
  'RIPPLE_CUSTODY_DEVBOX_DOMAIN_ID',
  'RIPPLE_CUSTODY_DEVBOX_PRIMARY_ADDRESS',
  'RIPPLE_CUSTODY_DEVBOX_RECIPIENT_ADDRESS',
  'RIPPLE_CUSTODY_DEVBOX_XRPLD_URL',
] as const

const DEVBOX_PREFIX = 'RIPPLE_CUSTODY_DEVBOX_'

/* eslint-disable n/no-process-env -- the contract tier reads its credentials from the environment by design */

/**
 * The devbox settings under the names `RippleCustody.fromEnv` reads, so the
 * sandbox's own `RIPPLE_CUSTODY_*` values are never picked up by mistake.
 *
 * @returns The environment to construct the custodian from.
 */
function devboxEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env)
      .filter(([name]) => name.startsWith(DEVBOX_PREFIX))
      .map(([name, value]) => [
        `RIPPLE_CUSTODY_${name.slice(DEVBOX_PREFIX.length)}`,
        value,
      ]),
  )
}

const PRIMARY = process.env.RIPPLE_CUSTODY_DEVBOX_PRIMARY_ADDRESS ?? ''
const RECIPIENT = process.env.RIPPLE_CUSTODY_DEVBOX_RECIPIENT_ADDRESS ?? ''
const XRPLD_URL = process.env.RIPPLE_CUSTODY_DEVBOX_XRPLD_URL ?? ''

/* eslint-enable n/no-process-env */

const LIVE_TIMEOUT_MS = 180_000

// A confidential operation that carries a proof takes about a minute to land
// on these builds, and one test runs several of them in a row.
const CONFIDENTIAL_INTENT_TIMEOUT_MS = 240_000
const CONFIDENTIAL_TEST_TIMEOUT_MS = 900_000

// What a holder outside Custody is funded with: this ledger's 10 XRP account
// reserve, 2 XRP for the token it holds, and its fees.
const OUTSIDE_HOLDER_FUNDING_XRP = '13'

// Custody's view of the ledger can lag what it reports by several seconds.
const BUDGET_POLLS = 20
const BUDGET_POLL_MS = 3_000

// A read of a Custody account's confidential balance has Custody decrypt the
// inbox, which takes several seconds, so it is repeated only a few times.
const CUSTODY_BALANCE_READS = 6

const HASH = /^[0-9A-F]{64}$/u
const CONFIDENTIAL_KEY = /^0[23][0-9A-F]{64}$/u

const describeDevbox = contractSuite(
  'Ripple Custody (pre-release build)',
  REQUIRED_ENV,
)

describeDevbox('Ripple Custody Batch (contract)', () => {
  let custody: RippleCustody
  let client: SimpleXRPLClient

  /** The hash of every Batch the primary submits here, oldest first. */
  const submitted: string[] = []

  /**
   * Read a Batch Custody just submitted back from the ledger by hash, and check
   * the read agrees with what the submission reported.
   *
   * @param result - What `client.batch.submit` returned.
   */
  async function expectReadBack(
    result: SubmissionResult<BatchOutcome>,
  ): Promise<void> {
    const hash = result.txHash as string
    submitted.push(hash)
    const read = await client.batch.retrieve({ hash })

    expect(read.batchID).toBe(hash)
    expect(read.data?.outer).toEqual({
      hash,
      account: PRIMARY,
      mode: 'allOrNothing',
      result: 'tesSUCCESS',
      ledgerIndex: expect.any(Number),
    })
    expect(read.data?.status).toBe(result.intent.status)
    expect(read.data?.inner).toEqual(result.intent.steps)
  }

  beforeAll(async () => {
    custody = await RippleCustody.fromEnv({
      primary: PRIMARY,
      env: devboxEnv(),
      // A Custody account co-signs through a sign-manifest intent.
      allowRawSigning: true,
    })
    client = await SimpleXRPL.init({ xrpldUrl: XRPLD_URL, signers: [custody] })
  }, LIVE_TIMEOUT_MS)

  afterAll(async () => {
    await client.disconnect()
  })

  it(
    'submits a Batch of the primary’s own operations as one intent',
    async () => {
      const result = await client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: RECIPIENT, amount: '0.01' }),
        op.xrp.transfer({ to: RECIPIENT, amount: '0.02' }),
      ])

      expect(result.source).toBe('custody')
      expect(result.intentId).toBeTruthy()
      expect(result.txHash).toMatch(/^[0-9A-F]{64}$/u)
      expect(result.intent.status).toBe('success')
      expect(result.intent.steps).toHaveLength(2)
      for (const step of result.intent.steps) {
        expect(step).toMatchObject({
          transactionType: 'Payment',
          account: PRIMARY,
          result: 'tesSUCCESS',
          applied: true,
        })
      }
      await expectReadBack(result)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'submits a Batch another Custody account co-signs',
    async () => {
      const result = await client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: RECIPIENT, amount: '0.02' }),
        op.xrp.transfer({ to: PRIMARY, amount: '0.01' }, { from: RECIPIENT }),
      ])

      expect(result.txHash).toMatch(/^[0-9A-F]{64}$/u)
      expect(result.intent.status).toBe('success')
      expect(
        result.intent.steps.map((step) => [step.account, step.result]),
      ).toEqual([
        [PRIMARY, 'tesSUCCESS'],
        [RECIPIENT, 'tesSUCCESS'],
      ])
      await expectReadBack(result)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'keeps Custody references on a co-signed Batch’s inner payments',
    async () => {
      const accounts = await custody.listAccounts()
      const primary = accounts.find((account) => account.address === PRIMARY)
      const recipient = accounts.find(
        (account) => account.address === RECIPIENT,
      )
      const endpointId = await ensureEndpoint(custody, {
        alias: 'simplexrpl-contract-endpoint',
        address: RECIPIENT,
        ledgerId: recipient?.ledgerId ?? '',
      })
      const accountId =
        typeof primary?.custodianRef === 'string' ? primary.custodianRef : ''

      // Each account signs the Batch over the addresses the SDK resolved the
      // references to, so a success also shows Custody resolved them alike.
      const result = await client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: { endpointId }, amount: '0.02' }),
        op.xrp.transfer(
          { to: { accountId }, amount: '0.01' },
          { from: RECIPIENT },
        ),
      ])

      expect(result.intent.status).toBe('success')
      expect(
        result.intent.steps.map((step) => [step.account, step.result]),
      ).toEqual([
        [PRIMARY, 'tesSUCCESS'],
        [RECIPIENT, 'tesSUCCESS'],
      ])
      const intent = await custody.api.call('getIntent', {
        path: { domainId: custody.domainId, intentId: result.intentId ?? '' },
      })
      expect(intent.data.details.payload).toMatchObject({
        parameters: {
          operation: {
            entries: [
              { operation: { destination: { type: 'Endpoint', endpointId } } },
              { operation: { destination: { type: 'Account', accountId } } },
            ],
          },
        },
      })
      await expectReadBack(result)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'lists the Batches the primary submitted, newest first',
    async () => {
      expect(submitted.length).toBeGreaterThan(0)
      const newestFirst = Array.from(submitted).reverse()

      // No account named: the list is the primary's. The account has older
      // Batches too, so only as many as this run submitted are asked for.
      const listed = await client.account.listBatches({
        limit: submitted.length,
      })
      expect(listed.batches).toEqual(newestFirst)
      for (const batch of listed.data) {
        expect(batch).toEqual({
          hash: expect.stringMatching(/^[0-9A-F]{64}$/u),
          mode: 'allOrNothing',
          result: 'tesSUCCESS',
          ledgerIndex: expect.any(Number),
          innerCount: 2,
        })
      }

      // One Batch per call, following the cursor, gives the same list.
      const walked: string[] = []
      let cursor: string | undefined
      for (const _hash of submitted) {
        // eslint-disable-next-line no-await-in-loop -- each call needs the previous cursor
        const page = await client.account.listBatches({ limit: 1, cursor })
        walked.push(...page.batches)
        ;({ cursor } = page)
      }
      expect(walked).toEqual(newestFirst)
    },
    LIVE_TIMEOUT_MS,
  )
})

/**
 * Wait for the primary's budget for a sponsee to appear on the ledger, or to
 * be gone: a read just after the intent executes can still miss it.
 *
 * @param client - The client.
 * @param sponsee - The sponsee.
 * @param present - Whether to wait for the budget to exist.
 */
async function budgetVisible(
  client: SimpleXRPLClient,
  sponsee: string,
  present: boolean,
): Promise<void> {
  for (let attempt = 0; attempt < BUDGET_POLLS; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- polling one entry
    const read = await client.sponsorship.retrieve({ sponsee })
    if ((read.data !== undefined) === present) {
      return
    }
    // eslint-disable-next-line no-await-in-loop -- polling one entry
    await new Promise((resolve) => {
      setTimeout(resolve, BUDGET_POLL_MS)
    })
  }
  throw new Error('The sponsorship budget never reached the expected state')
}

describeDevbox('Ripple Custody confidential MPT (contract)', () => {
  let custody: RippleCustody
  let client: SimpleXRPLClient

  /** A holder outside Custody, whose confidential key this client holds. */
  let outside: string
  let mptIssuanceId: string

  /** The public halves of the keys Custody holds, by account. */
  const custodyKeys = new Map<string, string>()

  /**
   * An amount of the token under test, which has no decimal places.
   *
   * @param value - The amount.
   * @returns The amount.
   */
  function units(value: string): Amount {
    return { asset: mpt(mptIssuanceId, 0), value }
  }

  /**
   * Check what Custody reports of the recipient's confidential balance. Its
   * own record of the spendable part can trail the ledger, so the read is
   * repeated until it shows the amounts or runs out of tries.
   *
   * @param expected - The amounts, in base units.
   */
  async function expectCustodyBalance(
    expected: Record<'spending' | 'inbox' | 'total', string>,
  ): Promise<void> {
    let data: unknown
    for (let attempt = 0; attempt < CUSTODY_BALANCE_READS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- sequential polling
      const balance = await client.token.retrieveConfidentialBalance({
        mptIssuanceId,
        holder: RECIPIENT,
      })
      ;({ data } = balance)
      if (balance.data?.spending === expected.spending) {
        break
      }
      // eslint-disable-next-line no-await-in-loop -- sequential polling
      await new Promise((resolve) => {
        setTimeout(resolve, BUDGET_POLL_MS)
      })
    }
    expect(data).toMatchObject({ ...expected, decryptedAs: 'holder' })
  }

  beforeAll(async () => {
    custody = await RippleCustody.fromEnv({
      primary: PRIMARY,
      env: devboxEnv(),
      defaultTimeoutMs: CONFIDENTIAL_INTENT_TIMEOUT_MS,
    })
    client = await SimpleXRPL.init({ xrpldUrl: XRPLD_URL, signers: [custody] })
  }, LIVE_TIMEOUT_MS)

  afterAll(async () => {
    await client.disconnect()
  })

  it(
    'has Custody create each account’s confidential key, once',
    async () => {
      for (const account of [PRIMARY, RECIPIENT]) {
        // eslint-disable-next-line no-await-in-loop -- one governed intent at a time
        const created = await client.account.createConfidentialKey({ account })
        expect(created.account).toBe(account)
        expect(created.publicKey).toMatch(CONFIDENTIAL_KEY)
        // The private half never leaves Custody.
        expect(created.seed).toBeUndefined()
        custodyKeys.set(account, created.publicKey)
      }

      // An account that has a key keeps it.
      const again = await client.account.createConfidentialKey()
      expect(again.publicKey).toBe(custodyKeys.get(PRIMARY))
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'issues a token with confidential balances and registers Custody’s key',
    async () => {
      const issued = await client.token.issue({
        metadata: {
          ticker: 'CONF',
          name: 'Contract Confidential Token',
          icon: 'https://acme.example/conf.png',
          asset_class: 'other',
          issuer_name: 'Acme Capital',
        },
        assetScale: 0,
        flags: { canLock: true, canClawback: true, canTransfer: true },
        allowConfidentialBalance: true,
      })
      ;({ mptIssuanceId } = issued.intent)

      expect(mptIssuanceId).toMatch(/^[0-9A-F]{48}$/u)
      expect(issued.intent.confidentialKeysTxHash).toMatch(HASH)
      const token = await client.token.retrieve({ mptIssuanceId })
      expect(token.data).toMatchObject({
        issuer: PRIMARY,
        canHoldConfidentialBalance: true,
        issuerEncryptionKey: custodyKeys.get(PRIMARY),
      })
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'gives the holders a public balance to convert from',
    async () => {
      // A holder outside Custody, to receive a confidential transfer and read
      // it with a key this client holds.
      const created = client.account.create()
      outside = created.address
      await client.account.activate({
        destination: outside,
        amount: OUTSIDE_HOLDER_FUNDING_XRP,
      })
      await client.account.createConfidentialKey({ account: outside })

      await client.token.authorize({ mptIssuanceId }, { from: RECIPIENT })
      await client.token.authorize({ mptIssuanceId }, { from: outside })
      const paid = await client.token.transfer(
        { to: RECIPIENT, amount: units('1000') },
        { autoReleaseQuarantine: true },
      )
      // Custody holds incoming funds until their release executes.
      for (const intentId of paid.quarantineReleaseIntentIds ?? []) {
        // eslint-disable-next-line no-await-in-loop -- releases are waited on in order
        const released = await custody.api.waitForIntent(intentId)
        expect(released.isSuccess).toBe(true)
      }

      // The outside holder opts in, which registers its key on the ledger.
      const optedIn = await client.token.convertToConfidential(
        { amount: units('0') },
        { from: outside },
      )
      expect(optedIn.source).toBe('xrpld')
      expect(optedIn.intent.keyRegistered).toBe(true)
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'converts a Custody account’s balance, registering the key Custody holds',
    async () => {
      const converted = await client.token.convertToConfidential(
        { amount: units('600') },
        { from: RECIPIENT },
      )

      expect(converted.source).toBe('custody')
      expect(converted.intentId).toBeTruthy()
      expect(converted.txHash).toMatch(HASH)
      expect(converted.intent.keyRegistered).toBe(true)
      const balance = await client.token.retrieveConfidentialBalance({
        mptIssuanceId,
        holder: RECIPIENT,
      })
      expect(balance.data?.holderEncryptionKey).toBe(custodyKeys.get(RECIPIENT))
      expect(balance.data?.raw.inbox).toEqual(expect.any(String))
      // Custody keeps the key, so it reports the amounts: a conversion lands
      // in the inbox, which it decrypts on request.
      expect(balance.data).toMatchObject({
        inbox: '600',
        decryptedAs: 'holder',
      })
      // Nothing is spendable yet. Custody may not track the token's
      // confidential balances this soon, and then reports no figure.
      expect(['0', undefined]).toContain(balance.data?.spending)
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'merges, then sends a hidden amount the receiver can read',
    async () => {
      const sent = await client.token.confidentialTransfer(
        { to: outside, amount: units('250') },
        { from: RECIPIENT },
      )

      expect(sent.source).toBe('custody')
      expect(sent.txHash).toMatch(HASH)
      // The converted funds were still in the inbox.
      expect(sent.intent.mergeTxHash).toMatch(HASH)
      const received = await client.token.retrieveConfidentialBalance({
        mptIssuanceId,
        holder: outside,
      })
      expect(received.data).toMatchObject({
        inbox: '250',
        decryptedAs: 'holder',
      })
      // The merge moved the 600 to the spendable balance, less what was sent.
      await expectCustodyBalance({ spending: '350', inbox: '0', total: '350' })
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'converts part of the balance back to public',
    async () => {
      const before = await client.token.retrieveConfidentialBalance({
        mptIssuanceId,
        holder: RECIPIENT,
      })

      const converted = await client.token.convertToPublic(
        { amount: units('100'), mergeFirst: false },
        { from: RECIPIENT },
      )

      expect(converted.source).toBe('custody')
      expect(converted.txHash).toMatch(HASH)
      expect(converted.intent.mergeTxHash).toBeUndefined()
      const after = await client.token.retrieveConfidentialBalance({
        mptIssuanceId,
        holder: RECIPIENT,
      })
      expect(after.data?.version).toBeGreaterThan(before.data?.version ?? 0)
      await expectCustodyBalance({ spending: '250', inbox: '0', total: '250' })
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'has a sponsor’s budget pay a confidential operation’s fee',
    async () => {
      // Custody builds the transaction, so it adds the sponsor itself, from
      // the order's sponsorship parameter. It sponsors from a budget only.
      await client.sponsorship.create({ sponsee: RECIPIENT, feeBudget: '1' })
      await budgetVisible(client, RECIPIENT, true)
      const ledger = new Client(XRPLD_URL)
      await ledger.connect()
      try {
        const converted = await client.token.convertToPublic(
          { amount: units('50'), mergeFirst: false },
          { from: RECIPIENT, sponsor: { account: PRIMARY } },
        )

        expect(converted.source).toBe('custody')
        expect(converted.sponsorship).toStrictEqual({
          sponsor: PRIMARY,
          feePaid: true,
          reserveCovered: false,
          source: 'pool',
        })
        const { result: onLedger } = await ledger.request({
          command: 'tx',
          transaction: converted.txHash as string,
        })
        expect(onLedger.tx_json).toMatchObject({
          TransactionType: 'ConfidentialMPTConvertBack',
          Account: RECIPIENT,
          Sponsor: PRIMARY,
          // A confidential transaction creates nothing: the fee only.
          SponsorFlags: 1,
        })
        expect(onLedger.tx_json.SponsorSignature).toBeUndefined()
      } finally {
        await ledger.disconnect()
        await client.sponsorship.delete({ sponsee: RECIPIENT })
        await budgetVisible(client, RECIPIENT, false)
      }
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'sends a hidden amount inside a Batch, on a ticket created for it',
    async () => {
      // Custody computes the proof ahead of the Batch, bound to a ticket of
      // the sender, which the SDK creates first as no ticket is passed.
      const result = await client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.confidentialTransfer({ to: outside, amount: units('10') }),
          op.xrp.transfer({ to: PRIMARY, amount: '0.000001' }),
        ],
        { from: RECIPIENT },
      )

      expect(result.source).toBe('custody')
      expect(result.txHash).toMatch(HASH)
      expect(result.intent.status).toBe('success')
      expect(result.intent.steps).toMatchObject([
        {
          transactionType: 'ConfidentialMPTSend',
          account: RECIPIENT,
          result: 'tesSUCCESS',
          applied: true,
        },
        {
          transactionType: 'Payment',
          account: RECIPIENT,
          result: 'tesSUCCESS',
          applied: true,
        },
      ])
      // The transfer used the ticket, so none is left on the account.
      const ledger = new Client(XRPLD_URL)
      await ledger.connect()
      try {
        const { result: landed } = await ledger.request({
          command: 'tx',
          transaction: result.intent.steps[0].hash,
        })
        expect(landed.tx_json).toMatchObject({ Sequence: 0 })
        expect(landed.tx_json.TicketSequence).toEqual(expect.any(Number))
      } finally {
        await ledger.disconnect()
      }
      // The first transfer's 250 is still in the receiver's inbox.
      const received = await client.token.retrieveConfidentialBalance({
        mptIssuanceId,
        holder: outside,
      })
      expect(received.data).toMatchObject({
        inbox: '260',
        decryptedAs: 'holder',
      })
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )

  it(
    'refuses the other confidential operations inside a Batch',
    async () => {
      await expect(
        client.batch.submit(
          'allOrNothing',
          (op) => [
            op.token.convertToPublic({ amount: units('1') }),
            op.xrp.transfer({ to: PRIMARY, amount: '0.000001' }),
          ],
          { from: RECIPIENT },
        ),
      ).rejects.toThrow(SignerCapabilityError)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'locks the holder and claws its confidential balance back as the issuer',
    async () => {
      const clawed = await client.token.confidentialClawback({
        mptIssuanceId,
        holder: RECIPIENT,
      })

      expect(clawed.source).toBe('custody')
      expect(clawed.txHash).toMatch(HASH)
      expect(clawed.intent.lockTxHash).toMatch(HASH)
      // 600 converted, 250 and 10 sent, 100 and 50 converted back.
      expect(clawed.intent.amount).toBe('190')
    },
    CONFIDENTIAL_TEST_TIMEOUT_MS,
  )
})

describeDevbox('Ripple Custody sponsored fees (contract)', () => {
  let client: SimpleXRPLClient
  let ledger: Client

  // The recipient sponsors the primary through a budget: Custody does not
  // co-sign as a sponsor, so a budget is the only way it sponsors.
  const SPONSOR = RECIPIENT
  const SPONSEE = PRIMARY

  // The token the Batch test issues, for the test after it to remove.
  let batchTokenId: string | undefined
  let batchTokenRetired = false

  /**
   * The sponsor's budget for the sponsee, as the ledger shows it.
   *
   * @returns The budget, or `undefined` when there is none.
   */
  async function budget(): Promise<SponsorshipData | undefined> {
    const read = await client.sponsorship.retrieve({
      sponsee: SPONSEE,
      sponsor: SPONSOR,
    })
    return read.data
  }

  /**
   * Wait for the budget to reach a state: Custody's view of the ledger can lag
   * the transaction it just reported as executed by several seconds.
   *
   * @param done - Whether the budget is in the expected state.
   * @returns The budget once it is.
   */
  async function budgetWhen(
    done: (data: SponsorshipData | undefined) => boolean,
  ): Promise<SponsorshipData | undefined> {
    for (let attempt = 0; attempt < BUDGET_POLLS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling one entry
      const data = await budget()
      if (done(data)) {
        return data
      }
      // eslint-disable-next-line no-await-in-loop -- polling one entry
      await new Promise((resolve) => {
        setTimeout(resolve, BUDGET_POLL_MS)
      })
    }
    throw new Error('The sponsorship budget never reached the expected state')
  }

  beforeAll(async () => {
    const custody = await RippleCustody.fromEnv({
      primary: SPONSOR,
      env: devboxEnv(),
    })
    client = await SimpleXRPL.init({ xrpldUrl: XRPLD_URL, signers: [custody] })
    ledger = new Client(XRPLD_URL)
    await ledger.connect()
    // Start without a budget, whatever an earlier run left behind.
    if ((await budget()) !== undefined) {
      await client.sponsorship.delete({ sponsee: SPONSEE })
      await budgetWhen((data) => data === undefined)
    }
  }, LIVE_TIMEOUT_MS)

  afterAll(async () => {
    // A failed test skips the ones after it, the clean-up among them. Without
    // this, the sponsor would be left holding the token's reserves.
    if (batchTokenId !== undefined && !batchTokenRetired) {
      const mptIssuanceId = batchTokenId
      await client.token
        .unauthorize({ mptIssuanceId }, { from: SPONSEE })
        .catch(() => undefined)
      await client.token.destroy({ mptIssuanceId }).catch(() => undefined)
    }
    await ledger.disconnect()
    await client.disconnect()
  }, LIVE_TIMEOUT_MS * 2)

  it(
    'refuses a sponsored write with no budget before proposing anything',
    async () => {
      await expect(
        client.account.set(
          { defaultRipple: true },
          { from: SPONSEE, sponsor: { account: SPONSOR } },
        ),
      ).rejects.toBeInstanceOf(SignerCapabilityError)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'funds a budget the sponsee’s fee is drawn from',
    async () => {
      await client.sponsorship.create({
        sponsee: SPONSEE,
        feeBudget: '1',
        // Custody sets its own fee, well above the network minimum.
        maxFeeDrops: '1000',
        reserveCount: 2,
      })
      const funded = await budgetWhen((data) => data !== undefined)
      expect(funded).toMatchObject({
        sponsor: SPONSOR,
        sponsee: SPONSEE,
        feeBudget: '1',
        maxFeeDrops: '1000',
        reserveCount: 2,
        requireSignForFee: false,
        requireSignForReserve: false,
      })
      // The entry sits in both accounts' owner directories.
      const asSponsor = await client.sponsorship.list({ account: SPONSOR })
      expect(asSponsor.sponsorships).toContain(funded?.sponsorshipID)
      const asSponsee = await client.sponsorship.list({
        account: SPONSEE,
        role: 'sponsee',
      })
      expect(asSponsee.sponsorships).toContain(funded?.sponsorshipID)
      expect(asSponsee.data).toContainEqual(funded)

      const result = await client.account.set(
        { defaultRipple: true },
        { from: SPONSEE, sponsor: { account: SPONSOR } },
      )
      const { result: onLedger } = await ledger.request({
        command: 'tx',
        transaction: result.txHash as string,
      })
      expect(onLedger.tx_json).toMatchObject({
        Account: SPONSEE,
        Sponsor: SPONSOR,
        // AccountSet creates nothing: only the fee is sponsored.
        SponsorFlags: 1,
      })
      expect(onLedger.tx_json.SponsorSignature).toBeUndefined()
      expect(result.sponsorship).toStrictEqual({
        sponsor: SPONSOR,
        feePaid: true,
        reserveCovered: false,
        source: 'pool',
      })
      const fee = BigInt(onLedger.tx_json.Fee as string)
      const drawn = await budgetWhen((data) => data?.feeBudget !== '1')
      expect(BigInt(xrpToDrops(drawn?.feeBudget as string))).toBe(
        1_000_000n - fee,
      )
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'holds the reserve of a token the sponsee issues, and the reads show it',
    async () => {
      const issued = await client.token.issue(
        {
          metadata: {
            ticker: 'SPNS',
            name: 'Contract Sponsored Token',
            icon: 'https://acme.example/spns.png',
            asset_class: 'other',
            issuer_name: 'Acme Capital',
          },
          assetScale: 0,
        },
        { from: SPONSEE, sponsor: { account: SPONSOR } },
      )
      const { mptIssuanceId } = issued.intent
      try {
        const { result: onLedger } = await ledger.request({
          command: 'tx',
          transaction: issued.txHash as string,
        })
        // The issuance is an entry the sponsee owns: fee and reserve.
        expect(onLedger.tx_json.SponsorFlags).toBe(3)

        const token = await client.token.retrieve({ mptIssuanceId })
        expect(token.data?.sponsor).toBe(SPONSOR)
        const issuances = await client.token.list({
          account: SPONSEE,
          role: 'issuer',
        })
        const listed = issuances.data.find(
          (entry) => entry.tokenID === mptIssuanceId,
        )
        expect(listed?.issuance?.sponsor).toBe(SPONSOR)

        const sponsored = await client.account.listSponsored({
          account: SPONSEE,
        })
        expect(sponsored.data).toContainEqual(
          expect.objectContaining({
            type: 'MPTokenIssuance',
            sponsor: SPONSOR,
          }),
        )
        const sponsee = await client.account.retrieve({ account: SPONSEE })
        expect(sponsee.data.sponsoredOwnerCount).toBeGreaterThanOrEqual(1)
        const sponsor = await client.account.retrieve({ account: SPONSOR })
        expect(sponsor.data.sponsoringOwnerCount).toBeGreaterThanOrEqual(1)

        // One of the budget's two reserve allowances is spent.
        const spent = await budgetWhen((data) => data?.reserveCount === 1)
        expect(spent?.reserveCount).toBe(1)
      } finally {
        await client.token.destroy({ mptIssuanceId }, { from: SPONSEE })
      }
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'draws a batched operation’s reserve from the budget',
    async () => {
      const issued = await client.token.issue({
        metadata: {
          ticker: 'SPB',
          name: 'Sponsored Batch Test',
          icon: 'https://example.org/icon.png',
          asset_class: 'other',
          issuer_name: 'Example Co.',
        },
      })
      const { mptIssuanceId } = issued.intent
      batchTokenId = mptIssuanceId
      const result = await client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.authorize(
            { mptIssuanceId },
            { sponsor: { account: SPONSOR } },
          ),
          op.xrp.transfer({ to: SPONSOR, amount: '0.01' }),
        ],
        { from: SPONSEE },
      )
      expect(result.intent.status).toBe('success')
      const { result: onLedger } = await ledger.request({
        command: 'tx',
        transaction: result.txHash as string,
      })
      const inner = (
        onLedger.tx_json as unknown as {
          RawTransactions: Array<{ RawTransaction: Record<string, unknown> }>
        }
      ).RawTransactions[0].RawTransaction
      expect(inner).toMatchObject({
        TransactionType: 'MPTokenAuthorize',
        Sponsor: SPONSOR,
        // Inside a Batch only the reserve can be sponsored.
        SponsorFlags: 2,
      })
      expect(inner.SponsorSignature).toBeUndefined()
      const { result: holding } = await ledger.request({
        command: 'ledger_entry',
        mptoken: { mpt_issuance_id: mptIssuanceId, account: SPONSEE },
        ledger_index: 'validated',
      })
      expect(Reflect.get(holding.node, 'Sponsor')).toBe(SPONSOR)
    },
    LIVE_TIMEOUT_MS,
  )

  // Also the clean-up: each run would otherwise leave the sponsor holding
  // one more reserve.
  it(
    'frees the sponsored entry when the holder opts out again',
    async () => {
      if (batchTokenId === undefined) {
        throw new Error('The Batch test created no token to clean up')
      }
      await client.token.unauthorize(
        { mptIssuanceId: batchTokenId },
        { from: SPONSEE },
      )
      await client.token.destroy({ mptIssuanceId: batchTokenId })
      batchTokenRetired = true
      await expect(
        ledger.request({
          command: 'ledger_entry',
          mptoken: { mpt_issuance_id: batchTokenId, account: SPONSEE },
          ledger_index: 'validated',
        }),
      ).rejects.toThrow(/not found/iu)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'tops the budget up, then the sponsee deletes it',
    async () => {
      const before = (await budget())?.feeBudget as string
      await client.sponsorship.update({
        sponsee: SPONSEE,
        feeBudgetDelta: '0.5',
      })
      const toppedUp = await budgetWhen((data) => data?.feeBudget !== before)
      expect(BigInt(xrpToDrops(toppedUp?.feeBudget as string))).toBe(
        BigInt(xrpToDrops(before)) + 500_000n,
      )

      await client.sponsorship.delete({ sponsor: SPONSOR }, { from: SPONSEE })
      expect(await budgetWhen((data) => data === undefined)).toBeUndefined()
    },
    LIVE_TIMEOUT_MS,
  )
})
