import type { SubmissionHost } from '../pipeline/index.js'
import {
  decodeCurrency,
  ledgerEntryNode,
  readAccountAddress,
} from '../reads/read-helpers.js'

import { encodeCurrencyCode } from './iou.helpers.js'
import type {
  IOUListParams,
  IOUListResult,
  IOURetrieveParams,
  IOURetrieveResult,
  IOUTrustLine,
} from './iou.types.js'

/** A trust line as returned by `account_lines` (only the fields we shape). */
interface AccountLine {
  readonly account: string
  readonly balance: string
  readonly currency: string
  readonly limit: string
  readonly limit_peer: string
  readonly no_ripple?: boolean
  readonly freeze?: boolean
  readonly authorized?: boolean
}

interface AccountLinesResponse {
  readonly result: { readonly lines: readonly AccountLine[] }
}

/** The `RippleState` fields that say who sponsors each side of a line. */
interface TrustLineNode {
  readonly LowLimit: { readonly issuer: string; readonly currency: string }
  readonly HighLimit: { readonly issuer: string }
  readonly LowSponsor?: string
  readonly HighSponsor?: string
}

interface TrustLineObjectsResponse {
  readonly result: {
    readonly account_objects: readonly TrustLineNode[]
    readonly marker?: unknown
  }
}

/** Who sponsors each side of a trust line, from the queried account's view. */
type LineSponsors = Pick<IOUTrustLine, 'sponsor' | 'lowSponsor' | 'highSponsor'>

/** A line no `RippleState` was found for: nobody sponsors it. */
const UNSPONSORED: LineSponsors = {
  sponsor: null,
  lowSponsor: null,
  highSponsor: null,
}

/**
 * Read who sponsors each side of a line (`account_lines` does not say).
 *
 * @param node - The line's `RippleState` entry.
 * @param account - The queried account.
 * @returns The sponsors, with `sponsor` the queried account's side.
 */
function lineSponsors(node: TrustLineNode, account: string): LineSponsors {
  const lowSponsor = node.LowSponsor ?? null
  const highSponsor = node.HighSponsor ?? null
  return {
    sponsor: node.LowLimit.issuer === account ? lowSponsor : highSponsor,
    lowSponsor,
    highSponsor,
  }
}

/**
 * The key a line is matched on between `account_lines` and its
 * `RippleState`: the raw currency code and the counterparty.
 *
 * @param currency - The raw currency code.
 * @param peer - The counterparty.
 * @returns The key.
 */
function lineKey(currency: string, peer: string): string {
  return `${currency}|${peer}`
}

/**
 * Fetch who sponsors every trust line of an account, keyed by
 * {@link lineKey}.
 *
 * @param host - The client the read runs against.
 * @param account - The account.
 * @returns The sponsors of each line.
 */
async function fetchLineSponsors(
  host: SubmissionHost,
  account: string,
): Promise<ReadonlyMap<string, LineSponsors>> {
  const sponsors = new Map<string, LineSponsors>()
  let marker: unknown
  do {
    // eslint-disable-next-line no-await-in-loop -- Each page needs the previous page's marker.
    const response = await host.ledger.request<TrustLineObjectsResponse>({
      command: 'account_objects',
      account,
      type: 'state',
      ledger_index: 'validated',
      ...(marker === undefined ? {} : { marker }),
    })
    for (const node of response.result.account_objects) {
      const low = node.LowLimit.issuer
      const peer = low === account ? node.HighLimit.issuer : low
      sponsors.set(
        lineKey(node.LowLimit.currency, peer),
        lineSponsors(node, account),
      )
    }
    ;({ marker } = response.result)
  } while (marker !== undefined)
  return sponsors
}

/**
 * Shape a raw `account_lines` entry into an {@link IOUTrustLine}.
 *
 * @param line - The raw trust line.
 * @param sponsors - Who sponsors each side of it.
 * @returns The shaped trust line.
 */
function shapeTrustLine(
  line: AccountLine,
  sponsors: LineSponsors = UNSPONSORED,
): IOUTrustLine {
  return {
    currency: decodeCurrency(line.currency),
    peer: line.account,
    balance: line.balance,
    limit: line.limit,
    limitPeer: line.limit_peer,
    noRipple: line.no_ripple ?? false,
    frozen: line.freeze ?? false,
    authorized: line.authorized ?? false,
    ...sponsors,
  }
}

/**
 * Fetch every trust line for an account and shape it.
 *
 * @param host - The client the read runs against.
 * @param account - The account whose lines to fetch.
 * @param peer - Restrict to lines with this counterparty (used by `retrieve`).
 * @returns The raw lines.
 */
async function fetchLines(
  host: SubmissionHost,
  account: string,
  peer?: string,
): Promise<readonly AccountLine[]> {
  const response = await host.ledger.request<AccountLinesResponse>({
    command: 'account_lines',
    account,
    peer,
    ledger_index: 'validated',
  })
  return response.result.lines
}

/**
 * Retrieve a single IOU trust line (point-in-time), by ticker and issuer.
 *
 * @param host - The client the read runs against.
 * @param params - The IOU ticker, issuer, and holder account (default primary).
 * @returns The `iouID` and the shaped line, or `undefined` data if none exists.
 */
export async function retrieveIou(
  host: SubmissionHost,
  params: IOURetrieveParams,
): Promise<IOURetrieveResult> {
  const holder = readAccountAddress(host, params.account)
  const currency = encodeCurrencyCode(params.ticker)
  const [lines, node] = await Promise.all([
    fetchLines(host, holder, params.issuer),
    ledgerEntryNode<TrustLineNode>(host, {
      ripple_state: { accounts: [holder, params.issuer], currency },
    }),
  ])
  const match = lines.find((line) => line.currency === currency)
  return {
    iouID: `${decodeCurrency(currency)}.${params.issuer}`,
    data:
      match === undefined
        ? undefined
        : shapeTrustLine(
            match,
            node === undefined ? undefined : lineSponsors(node, holder),
          ),
  }
}

/**
 * List every IOU trust line for an account.
 *
 * @param host - The client the read runs against.
 * @param params - The role (unused beyond labeling) and account (default primary).
 * @returns The `iouID`s and shaped lines, index-aligned.
 */
export async function listIous(
  host: SubmissionHost,
  params?: IOUListParams,
): Promise<IOUListResult> {
  const account = readAccountAddress(host, params?.account)
  const [lines, sponsors] = await Promise.all([
    fetchLines(host, account),
    fetchLineSponsors(host, account),
  ])
  const data = lines.map((line) =>
    shapeTrustLine(line, sponsors.get(lineKey(line.currency, line.account))),
  )
  const ious = data.map((line) => `${line.currency}.${line.peer}`)
  return { ious, data }
}
