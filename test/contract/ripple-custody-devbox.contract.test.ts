import { RippleCustody, SimpleXRPL } from '../../src/index.js'
import type {
  BatchOutcome,
  SimpleXRPLClient,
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
