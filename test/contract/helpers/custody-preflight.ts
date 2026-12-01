import { Client } from 'xrpl'

import type { Account } from '../../../src/domain/index.js'
import type { RippleCustody } from '../../../src/index.js'
import { TESTNET_WS, ensureFunded } from '../../helpers/testnet.js'

import { SANDBOX_PRIMARY } from './custody-sandbox.js'

/** The XRP (in drops) Custody must show as available on the primary. */
const MIN_AVAILABLE_DROPS = 10_000_000

/** How long Custody gets to record fresh funding and make it available. */
const FUNDING_SETTLE_MS = 90_000
const FUNDING_POLL_MS = 3000

/** How long a release of held funding gets to execute. */
const RELEASE_TIMEOUT_MS = 60_000

/**
 * Ask the node the suite runs against which XRPL network it is on.
 *
 * @returns The node's `network_id` (a node that reports none is on Mainnet, 0).
 */
async function nodeNetworkId(): Promise<number> {
  const client = new Client(TESTNET_WS)
  await client.connect()
  try {
    const response = await client.request({ command: 'server_info' })
    return response.result.info.network_id ?? 0
  } finally {
    await client.disconnect()
  }
}

/**
 * The error for an account Custody has not registered on the node's network.
 *
 * A Custody account is registered per ledger. When the sandbox gets a new
 * ledger for a network — as it does after a testnet reset — existing accounts
 * are not moved to it, and every test that submits would fail in its own way.
 *
 * @param what - The account that is missing.
 * @param networkId - The network the node is on.
 * @returns The error, saying how to register the account.
 */
function notOnNetwork(what: string, networkId: number): Error {
  return new Error(
    `The Custody sandbox is not set up for XRPL network ${networkId} ` +
      `(${TESTNET_WS}): ${what} is not registered on a ledger for it. Add ` +
      "the sandbox's ledger for that network to the account with a " +
      'v0_AddAccountLedgers intent. This is needed after a testnet reset, ' +
      'when the sandbox gets a new ledger and existing accounts stay on the ' +
      'old one.',
  )
}

/**
 * The custodied accounts Custody has registered on one network.
 *
 * @param custody - The sandbox custodian.
 * @param networkId - The network the node is on.
 * @returns The discovered records scoped to that network.
 */
async function accountsOnNetwork(
  custody: RippleCustody,
  networkId: number,
): Promise<Account[]> {
  const accounts = await custody.listAccounts()
  return accounts.filter(
    (account) =>
      account.networkId === networkId &&
      typeof account.custodianRef === 'string',
  )
}

/**
 * Check the sandbox holds a second custodied account on the node's network:
 * the quarantine tests pay it from the primary, and Custody only records (and
 * quarantines) a payment to an address it tracks on that ledger.
 *
 * @param custody - The sandbox custodian.
 * @throws {@link Error} if no account but the primary is on the network.
 */
export async function requireSandboxRecipient(
  custody: RippleCustody,
): Promise<void> {
  const networkId = await nodeNetworkId()
  const registered = await accountsOnNetwork(custody, networkId)
  if (!registered.some((account) => account.address !== SANDBOX_PRIMARY)) {
    throw notOnNetwork(
      'the second custodied account the quarantine tests pay',
      networkId,
    )
  }
}

/**
 * Find the ticker Custody tracks XRP under on one ledger.
 *
 * @param custody - The sandbox custodian.
 * @param ledgerId - The Custody ledger.
 * @returns The native ticker's id.
 * @throws {@link Error} if the ledger has no native ticker.
 */
async function nativeTickerId(
  custody: RippleCustody,
  ledgerId: string,
): Promise<string> {
  const tickers = await custody.api.call('getTickers', {
    query: { ledgerId: [ledgerId], kind: 'Native', limit: 1 },
  })
  const ticker = tickers.items.at(0)
  if (ticker === undefined) {
    throw new Error(`Custody ledger ${ledgerId} has no native (XRP) ticker`)
  }
  return ticker.id
}

/**
 * Read how much of one ticker Custody will let an account spend: its balance
 * less whatever is reserved or held in quarantine.
 *
 * @param custody - The sandbox custodian.
 * @param accountId - The Custody account.
 * @param tickerId - The ticker to read.
 * @returns The available amount, or 0 if Custody tracks no balance for it yet.
 */
async function availableAmount(
  custody: RippleCustody,
  accountId: string,
  tickerId: string,
): Promise<number> {
  for await (const balance of custody.api.paginate('getAccountBalances', {
    path: { domainId: custody.domainId, accountId },
  })) {
    if (balance.tickerId === tickerId) {
      return Number(balance.availableAmount)
    }
  }
  return 0
}

/**
 * Release the XRP Custody is holding in quarantine for an account on one
 * ledger. Funding that arrives from outside Custody — a faucet payment, or the
 * balance found when a ledger is added — can be held like any other incoming
 * transfer, and held funds cannot be spent.
 *
 * @param custody - The sandbox custodian.
 * @param accountId - The Custody account.
 * @param tickerId - The ledger's native ticker; transfers of anything else,
 *   or on another ledger, are left alone.
 * @throws {@link Error} if the release does not execute.
 */
async function releaseHeldFunding(
  custody: RippleCustody,
  accountId: string,
  tickerId: string,
): Promise<void> {
  const held = await custody.listQuarantinedTransfers({ accountId })
  const transferIds = held
    .filter((transfer) => transfer.tickerId === tickerId)
    .map((transfer) => transfer.id)
  if (transferIds.length === 0) {
    return
  }
  const intentId = await custody.releaseQuarantinedTransfers({
    accountId,
    transferIds,
  })
  const outcome = await custody.api.waitForIntent(intentId, {
    timeoutMs: RELEASE_TIMEOUT_MS,
  })
  if (!outcome.isSuccess) {
    const why = outcome.reason ?? `intent ${intentId} did not execute`
    throw new Error(
      `Could not release the sandbox primary's quarantined XRP: ${why}`,
    )
  }
}

/**
 * Get the sandbox primary ready for the tests that submit, or fail with one
 * message that says what to fix:
 *
 * 1. the primary is registered in Custody on the network the node is on;
 * 2. it is funded on that network (from the faucet when it is low);
 * 3. Custody shows that XRP as available, releasing it from quarantine if it
 *    was held.
 *
 * The last step is the one an on-chain balance check cannot see: an account can
 * hold XRP on the ledger while Custody refuses to spend any of it.
 *
 * @param custody - The sandbox custodian.
 * @throws {@link Error} if the primary is not on the network, or still has too
 *   little available XRP once the wait runs out.
 */
export async function prepareSandboxPrimary(
  custody: RippleCustody,
): Promise<void> {
  const networkId = await nodeNetworkId()
  const registered = await accountsOnNetwork(custody, networkId)
  const primary = registered.find(
    (account) => account.address === SANDBOX_PRIMARY,
  )
  const accountId = primary?.custodianRef
  if (primary?.ledgerId === undefined || typeof accountId !== 'string') {
    throw notOnNetwork(`the primary account ${SANDBOX_PRIMARY}`, networkId)
  }
  const { ledgerId } = primary

  await ensureFunded(SANDBOX_PRIMARY)

  const tickerId = await nativeTickerId(custody, ledgerId)
  const deadline = Date.now() + FUNDING_SETTLE_MS
  /* eslint-disable no-await-in-loop -- polling Custody for the funding is sequential */
  for (;;) {
    await releaseHeldFunding(custody, accountId, tickerId)
    const available = await availableAmount(custody, accountId, tickerId)
    if (available >= MIN_AVAILABLE_DROPS) {
      return
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Custody shows ${available} drops of XRP available on the sandbox ` +
          `primary (ledger ${ledgerId}); the suite needs at least ` +
          `${MIN_AVAILABLE_DROPS}. The account is funded on the ledger, so ` +
          'Custody has not recorded the funding or is holding it.',
      )
    }
    await new Promise((resolve) => {
      setTimeout(resolve, FUNDING_POLL_MS)
    })
  }
  /* eslint-enable no-await-in-loop */
}
