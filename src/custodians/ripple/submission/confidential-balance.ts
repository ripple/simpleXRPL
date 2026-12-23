import type { ConfidentialBalanceAmounts } from '../../../domain/index.js'
import {
  CustodyApiError,
  CustodyPermissionError,
  SimpleXRPLError,
} from '../../../errors.js'
import { CUSTODY_INTERNAL_ROUTES } from '../../../generated/custody-internal-routes.js'
import type { components as internalComponents } from '../../../generated/custody-internal.js'
import type { components } from '../../../generated/custody.js'
import type { PollSchedule } from '../../poll-schedule.js'
import { pollDelayMs, sleep } from '../../poll-schedule.js'
import { fillPath } from '../api-call.js'
import type { RippleCustodyState } from '../construction.js'

import type { ConfidentialAccount } from './confidential-flow.js'

type Ticker = components['schemas']['Core_ApiTicker']
type DecryptionRequest =
  internalComponents['schemas']['Internal_ApiInitiateCbInDecryptionRequest']
type DecryptionStarted =
  internalComponents['schemas']['Internal_ApiInitiateCbInDecryptionResponse']
type DecryptionStatus =
  internalComponents['schemas']['Internal_ApiCbInDecryptionStatusResponse']

/** How often to ask whether an inbox decryption has finished. */
const DECRYPTION_POLL_SCHEDULE: PollSchedule = { initialMs: 1000, maxMs: 5000 }

/** The largest page Custody serves of its tickers. */
const TICKER_PAGE_SIZE = 100

const HTTP_BAD_REQUEST = 400
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404

/** A whole number of base units, as Custody writes an amount. */
const WHOLE_NUMBER = /^\d+$/u

/**
 * The confidential ticker ids already looked up, per custodian. A token's
 * ticker does not change once Custody has created it, and finding it means
 * walking every ticker on the ledger.
 */
const TICKER_IDS = new WeakMap<RippleCustodyState, Map<string, string>>()

/**
 * Read an amount Custody returned.
 *
 * @param value - The amount, as Custody wrote it.
 * @param what - What the amount is, for the error.
 * @returns The amount in base units.
 * @throws {@link SimpleXRPLError} if it is not a whole number.
 */
function toAmount(value: string, what: string): bigint {
  if (!WHOLE_NUMBER.test(value)) {
    throw new SimpleXRPLError(
      `Ripple Custody returned '${value}' as a ${what}, which is not a ` +
        'whole number of base units.',
    )
  }
  return BigInt(value)
}

/**
 * Whether a ticker is the one Custody keeps a token's confidential balances
 * under. It is a separate ticker from the token's public one.
 *
 * @param ticker - One of Custody's tickers.
 * @param mptIssuanceID - The token's MPT issuance id.
 * @returns `true` for the token's confidential ticker.
 */
function isConfidentialTickerOf(
  ticker: Ticker,
  mptIssuanceID: string,
): boolean {
  const details = ticker.data.ledgerDetails
  return (
    details.type === 'XRPL' &&
    details.properties.type === 'ConfidentialMultiPurposeToken' &&
    details.properties.issuanceId.toUpperCase() === mptIssuanceID.toUpperCase()
  )
}

/**
 * Find the ticker Custody keeps a token's confidential balances under.
 *
 * @param target - The account whose ledger the token is on.
 * @param mptIssuanceID - The token's MPT issuance id.
 * @returns The ticker's id, or `undefined` if Custody has none for the token
 * (it creates one once an account it holds has a confidential balance).
 */
async function findConfidentialTickerId(
  target: ConfidentialAccount,
  mptIssuanceID: string,
): Promise<string | undefined> {
  const { state, api, account } = target
  const known = TICKER_IDS.get(state) ?? new Map<string, string>()
  TICKER_IDS.set(state, known)
  const key = `${account.ledgerId ?? ''}:${mptIssuanceID.toUpperCase()}`
  const cached = known.get(key)
  if (cached !== undefined) {
    return cached
  }
  const tickers = api.paginate('getTickers', {
    query: {
      limit: TICKER_PAGE_SIZE,
      ledgerId: account.ledgerId === undefined ? undefined : [account.ledgerId],
    },
  })
  for await (const ticker of tickers) {
    if (isConfidentialTickerOf(ticker, mptIssuanceID)) {
      known.set(key, ticker.data.id)
      return ticker.data.id
    }
  }
  return undefined
}

/**
 * Read the spendable part of a confidential balance: the balance Custody
 * keeps for the account under the token's confidential ticker.
 *
 * @param target - The holder.
 * @param mptIssuanceID - The token's MPT issuance id.
 * @returns The spendable amount in base units, or `undefined` if Custody
 * keeps no confidential ticker for the token.
 */
async function readSpendable(
  target: ConfidentialAccount,
  mptIssuanceID: string,
): Promise<bigint | undefined> {
  const { state, api, accountId } = target
  const tickerId = await findConfidentialTickerId(target, mptIssuanceID)
  if (tickerId === undefined) {
    return undefined
  }
  const balances = await api.call('getAccountBalances', {
    path: { domainId: state.domainId, accountId },
    query: { 'ticker.id': [tickerId] },
  })
  const balance = balances.items.find((item) => item.tickerId === tickerId)
  return balance === undefined
    ? BigInt(0)
    : toAmount(balance.totalAmount, 'confidential balance')
}

/**
 * Whether a failed request means the instance does not offer the call to
 * this API user: it is not served, not permitted, or Custody has no record
 * of what was asked about.
 *
 * @param error - What the request threw.
 * @returns `true` if the call is unavailable, as opposed to having failed.
 */
function isUnavailable(error: unknown): boolean {
  if (error instanceof CustodyPermissionError) {
    return true
  }
  return (
    error instanceof CustodyApiError &&
    (error.status === HTTP_FORBIDDEN || error.status === HTTP_NOT_FOUND)
  )
}

/**
 * Read the state of an inbox decryption.
 *
 * @param state - The custodian's construction state.
 * @param requestId - The decryption's id.
 * @returns The decryption, or `undefined` while Custody cannot show it yet.
 */
async function fetchDecryption(
  state: RippleCustodyState,
  requestId: string,
): Promise<DecryptionStatus | undefined> {
  const route = CUSTODY_INTERNAL_ROUTES.getCbInDecryptionStatus
  try {
    return await state.client.get<DecryptionStatus>(
      fillPath(route.path, { requestId }),
    )
  } catch (error) {
    // A decryption that was just requested is not always readable at once.
    if (
      error instanceof CustodyApiError &&
      (error.status === HTTP_BAD_REQUEST || error.status === HTTP_NOT_FOUND)
    ) {
      return undefined
    }
    throw error
  }
}

/**
 * Wait for an inbox decryption to finish.
 *
 * @param target - The holder, for the errors.
 * @param requestId - The decryption's id.
 * @returns The inbox amount in base units, or `undefined` if the decryption
 * finished without one.
 * @throws {@link SimpleXRPLError} if the decryption fails, or does not finish
 * within the custodian's default wait.
 */
async function awaitDecryption(
  target: ConfidentialAccount,
  requestId: string,
): Promise<bigint | undefined> {
  const { state, account } = target
  const deadline = Date.now() + state.defaultTimeoutMs
  for (let attempt = 0; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    const decryption = await fetchDecryption(state, requestId)
    if (decryption?.status === 'Completed') {
      return decryption.decryptedAmount === undefined
        ? undefined
        : toAmount(decryption.decryptedAmount, 'confidential inbox amount')
    }
    if (decryption?.status === 'Failed') {
      throw new SimpleXRPLError(
        `Ripple Custody could not decrypt the confidential inbox of ` +
          `${account.address}: ${decryption.error ?? 'it gave no reason'}.`,
      )
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new SimpleXRPLError(
        `Ripple Custody did not finish decrypting the confidential inbox ` +
          `of ${account.address} within ${state.defaultTimeoutMs} ms. Read ` +
          'the balance again, or raise `defaultTimeoutMs`.',
      )
    }
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    await sleep(
      Math.min(pollDelayMs(attempt, DECRYPTION_POLL_SCHEDULE), remaining),
    )
  }
}

/**
 * Read the inbox part of a confidential balance: funds received and not yet
 * merged. Custody decrypts it on request, with the key it keeps for the
 * account.
 *
 * The public API has no call for this, so it goes through one endpoint of
 * Custody's internal API. An instance that does not offer that endpoint to
 * this API user leaves the inbox unreported.
 *
 * @param target - The holder.
 * @param mptIssuanceID - The token's MPT issuance id.
 * @returns The inbox amount in base units, or `undefined` if the instance
 * does not offer the decryption or has no record of the balance.
 * @throws {@link SimpleXRPLError} if the decryption fails or does not finish
 * in time.
 */
async function readInbox(
  target: ConfidentialAccount,
  mptIssuanceID: string,
): Promise<bigint | undefined> {
  const { state, account, accountId } = target
  if (account.ledgerId === undefined) {
    return undefined
  }
  const body: DecryptionRequest = {
    accountId,
    domainId: state.domainId,
    ledgerId: account.ledgerId,
    issuanceId: mptIssuanceID,
  }
  let started: DecryptionStarted
  try {
    started = await state.client.post<DecryptionStarted>(
      CUSTODY_INTERNAL_ROUTES.initiateCbInDecryption.path,
      body,
    )
  } catch (error) {
    if (isUnavailable(error)) {
      return undefined
    }
    throw error
  }
  return awaitDecryption(target, started.id)
}

/**
 * Read what a confidential balance decrypts to, for an account whose
 * confidential key Custody holds. Custody reports the two parts separately:
 * the spendable balance with the account's other balances, and the inbox
 * through a decryption it runs on request.
 *
 * Custody's own record of the spendable balance can trail the ledger by a
 * few seconds after a transaction.
 *
 * @param target - The holder.
 * @param mptIssuanceID - The token's MPT issuance id.
 * @returns The amounts in base units; one Custody does not report is left
 * out.
 * @throws {@link SimpleXRPLError} if the inbox decryption fails or does not
 * finish in time.
 */
export async function readConfidentialBalance(
  target: ConfidentialAccount,
  mptIssuanceID: string,
): Promise<ConfidentialBalanceAmounts> {
  const [spending, inbox] = await Promise.all([
    readSpendable(target, mptIssuanceID),
    readInbox(target, mptIssuanceID),
  ])
  return { spending, inbox }
}
