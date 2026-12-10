import type { Account } from '../../src/domain/index.js'
import { IntentValidationError } from '../../src/errors.js'
import { RippleCustody, SimpleXRPL } from '../../src/index.js'
import type { SimpleXRPLClient, SubmissionResult } from '../../src/index.js'
import { TESTNET_WS, ensureFunded } from '../helpers/testnet.js'

import { ensureEndpoint } from './helpers/custody-endpoints.js'
import {
  prepareSandboxPrimary,
  requireSandboxRecipient,
} from './helpers/custody-preflight.js'
import { SANDBOX_PRIMARY, describeContract } from './helpers/custody-sandbox.js'

/** A payment through Custody to on-chain confirmation. */
const LIVE_TIMEOUT_MS = 180_000

/**
 * Setup may have to faucet-fund an account, wait for Custody to make that
 * funding available, and create the endpoints on a domain's first run.
 */
const SETUP_TIMEOUT_MS = 360_000

/** The XRP each test pays. */
const PAYMENT_XRP = '0.01'

/** The tag the tagged endpoint carries. */
const ENDPOINT_TAG = 4242

/** A custodied account: its r-address and its Custody ids. */
interface Custodied {
  readonly address: string
  readonly accountId: string
  readonly ledgerId: string
}

/**
 * Narrow a discovered account to one Custody holds on a known ledger.
 *
 * @param account - The discovered record.
 * @returns The account with its Custody ids, or `undefined` if it lacks them.
 */
function custodied(account: Account | undefined): Custodied | undefined {
  if (
    typeof account?.custodianRef !== 'string' ||
    account.ledgerId === undefined
  ) {
    return undefined
  }
  return {
    address: account.address,
    accountId: account.custodianRef,
    ledgerId: account.ledgerId,
  }
}

/** What the ledger recorded for a payment. */
interface LedgerPayment {
  readonly Account: string
  readonly Destination: string
  readonly DestinationTag?: number
}

/**
 * Contract tests for naming a counterparty by its Ripple Custody id instead of
 * its r-address. They pin what the SDK relies on and the generated types can't
 * show: that Custody keeps the reference on the intent it stores (so a policy
 * sees the endpoint or account, not a bare address), that the payment still
 * reaches the address the SDK resolved the reference to, and that an
 * endpoint's destination tag reaches the ledger only because the SDK puts it
 * on the order.
 */
describeContract('RippleCustody counterparties by Custody id', () => {
  let custody: RippleCustody
  let client: SimpleXRPLClient
  let primary: Custodied
  let recipient: Custodied

  /**
   * Read the XRPL operation Custody stored for a submission's intent.
   *
   * @param result - What the write returned.
   * @returns The stored intent's payload.
   */
  async function storedPayload(result: SubmissionResult): Promise<unknown> {
    const intent = await custody.api.call('getIntent', {
      path: { domainId: custody.domainId, intentId: result.intentId ?? '' },
    })
    return intent.data.details.payload
  }

  /**
   * Read a submission's payment back from the ledger.
   *
   * @param result - What the write returned.
   * @returns The validated transaction's payment fields.
   */
  async function ledgerPayment(
    result: SubmissionResult,
  ): Promise<LedgerPayment> {
    const response = await client.ledger.request<{
      result: { tx_json: LedgerPayment }
    }>({ command: 'tx', transaction: result.txHash ?? '' })
    return response.result.tx_json
  }

  beforeAll(async () => {
    custody = await RippleCustody.fromEnv({
      primary: SANDBOX_PRIMARY,
      defaultTimeoutMs: LIVE_TIMEOUT_MS,
    })
    await prepareSandboxPrimary(custody)
    await requireSandboxRecipient(custody)

    const accounts = await custody.listAccounts()
    const found = custodied(
      accounts.find(
        (account) =>
          account.address === SANDBOX_PRIMARY && account.ledgerId !== undefined,
      ),
    )
    if (found === undefined) {
      throw new Error('sandbox primary account was not discovered')
    }
    primary = found
    // A reference resolves on the paying account's ledger, so the recipient
    // has to be registered on the same one.
    const other = custodied(
      accounts.find(
        (account) =>
          account.address !== SANDBOX_PRIMARY &&
          account.ledgerId === primary.ledgerId &&
          typeof account.custodianRef === 'string',
      ),
    )
    if (other === undefined) {
      throw new Error(
        'the party tests need a second custodied XRPL account on the ' +
          "primary's ledger",
      )
    }
    recipient = other
    await ensureFunded(recipient.address)

    client = await SimpleXRPL.init({ xrpldUrl: TESTNET_WS, signers: [custody] })
    await client.connect()
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await client.disconnect()
  })

  it(
    'pays an endpoint: Custody keeps the endpoint on the intent',
    async () => {
      const endpointId = await ensureEndpoint(custody, {
        alias: 'simplexrpl-contract-endpoint',
        address: recipient.address,
        ledgerId: recipient.ledgerId,
      })

      const result = await client.xrp.transfer({
        to: { endpointId },
        amount: PAYMENT_XRP,
      })

      expect(result.intent.to).toBe(recipient.address)
      expect(await storedPayload(result)).toMatchObject({
        type: 'v0_CreateTransactionOrder',
        parameters: {
          operation: {
            type: 'Payment',
            destination: { type: 'Endpoint', endpointId },
          },
        },
      })
      const onLedger = await ledgerPayment(result)
      expect(onLedger.Destination).toBe(recipient.address)
      expect(onLedger.DestinationTag).toBeUndefined()
    },
    SETUP_TIMEOUT_MS,
  )

  it(
    'applies a tagged endpoint’s destination tag to the payment',
    async () => {
      const endpointId = await ensureEndpoint(custody, {
        alias: 'simplexrpl-contract-endpoint-tagged',
        address: recipient.address,
        ledgerId: recipient.ledgerId,
        destinationTag: ENDPOINT_TAG,
      })

      // Custody does not add an endpoint's tag to the payment itself: the tag
      // reaches the ledger because the SDK reads it and sets it on the order.
      const result = await client.xrp.transfer({
        to: { endpointId },
        amount: PAYMENT_XRP,
      })

      expect(await storedPayload(result)).toMatchObject({
        parameters: {
          operation: {
            destination: { type: 'Endpoint', endpointId },
            destinationTag: ENDPOINT_TAG,
          },
        },
      })
      expect(await ledgerPayment(result)).toMatchObject({
        Destination: recipient.address,
        DestinationTag: ENDPOINT_TAG,
      })

      // A different tag would contradict the endpoint, so nothing is sent.
      await expect(
        client.xrp.transfer({
          to: { endpointId },
          amount: PAYMENT_XRP,
          destinationTag: ENDPOINT_TAG + 1,
        }),
      ).rejects.toThrow(IntentValidationError)
    },
    SETUP_TIMEOUT_MS,
  )

  it(
    'pays a Custody account by id, from an account named by id',
    async () => {
      const result = await client.xrp.transfer(
        { to: { accountId: recipient.accountId }, amount: PAYMENT_XRP },
        { from: { accountId: primary.accountId } },
      )

      expect(result.intent.to).toBe(recipient.address)
      expect(await storedPayload(result)).toMatchObject({
        accountId: primary.accountId,
        parameters: {
          operation: {
            destination: { type: 'Account', accountId: recipient.accountId },
          },
        },
      })
      expect(await ledgerPayment(result)).toMatchObject({
        Account: primary.address,
        Destination: recipient.address,
      })
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'reads an account named by its Custody id',
    async () => {
      const read = await client.account.retrieve({
        account: { accountId: recipient.accountId },
      })

      expect(read.data.address).toBe(recipient.address)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'refuses a reference the domain does not hold, before proposing anything',
    async () => {
      await expect(
        client.xrp.transfer({
          to: { endpointId: '00000000-0000-4000-8000-000000000000' },
          amount: PAYMENT_XRP,
        }),
      ).rejects.toThrow(IntentValidationError)
      // Custody answers a value that is not one of its ids (an alias, say)
      // differently from an id it does not hold; both are refused alike.
      await expect(
        client.xrp.transfer({
          to: { endpointId: 'not-a-custody-id' },
          amount: PAYMENT_XRP,
        }),
      ).rejects.toThrow(IntentValidationError)
    },
    LIVE_TIMEOUT_MS,
  )
})
