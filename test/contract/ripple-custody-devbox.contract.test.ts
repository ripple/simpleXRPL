import { RippleCustody, SimpleXRPL } from '../../src/index.js'
import type { SimpleXRPLClient } from '../../src/index.js'

import { contractSuite } from './helpers/contract-gate.js'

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
  let client: SimpleXRPLClient

  beforeAll(async () => {
    const custody = await RippleCustody.fromEnv({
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
    },
    LIVE_TIMEOUT_MS,
  )
})
