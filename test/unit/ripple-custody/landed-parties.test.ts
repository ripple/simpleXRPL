import type { Clawback, Payment, TxResponse } from 'xrpl'

import { assertLandedParties } from '../../../src/custodians/ripple/submission/landed-parties.js'
import type { PartyRefs } from '../../../src/domain/index.js'
import { PartyMismatchError } from '../../../src/errors.js'

const HASH = 'A'.repeat(64)

const PAYMENT: Payment = {
  TransactionType: 'Payment',
  Account: 'rSender',
  Destination: 'rDest',
  DestinationTag: 4242,
  Amount: '1000',
}

const TO_ENDPOINT: PartyRefs = {
  Destination: { ref: { endpointId: 'endpoint-1' }, address: 'rDest' },
}

/**
 * A `tx` response in the current API version's shape.
 *
 * @param fields - The landed transaction's fields.
 * @returns The response.
 */
function landed(fields: Record<string, unknown>): TxResponse {
  return {
    result: { validated: true, tx_json: fields },
  } as unknown as TxResponse
}

describe('assertLandedParties', () => {
  it('passes a payment that landed on the resolved address and tag', () => {
    expect(() => {
      assertLandedParties({
        tx: PAYMENT,
        landed: landed({ Destination: 'rDest', DestinationTag: 4242 }),
        partyRefs: TO_ENDPOINT,
        txHash: HASH,
      })
    }).not.toThrow()
  })

  it('reads a response that carries the fields beside the metadata', () => {
    const flat = {
      result: { validated: true, Destination: 'rElsewhere' },
    } as unknown as TxResponse

    expect(() => {
      assertLandedParties({
        tx: PAYMENT,
        landed: flat,
        partyRefs: TO_ENDPOINT,
        txHash: HASH,
      })
    }).toThrow(/its Destination is rElsewhere, not rDest/u)
  })

  it('names the hash of the transaction that landed elsewhere', () => {
    const check = (): void => {
      assertLandedParties({
        tx: PAYMENT,
        landed: landed({ Destination: 'rElsewhere', DestinationTag: 4242 }),
        partyRefs: TO_ENDPOINT,
        txHash: HASH,
      })
    }

    expect(check).toThrow(PartyMismatchError)
    expect(check).toThrow(HASH)
  })

  it('reports a referenced field the landed transaction does not carry', () => {
    expect(() => {
      assertLandedParties({
        tx: PAYMENT,
        landed: landed({}),
        partyRefs: TO_ENDPOINT,
        txHash: HASH,
      })
    }).toThrow(/its Destination is unset, not rDest/u)
  })

  it.each([
    ['a different tag', { Destination: 'rDest', DestinationTag: 7 }, '7'],
    ['no tag', { Destination: 'rDest' }, 'unset'],
  ])(
    'reports a referenced payment that landed with %s',
    (_name, fields, shown) => {
      expect(() => {
        assertLandedParties({
          tx: PAYMENT,
          landed: landed(fields),
          partyRefs: TO_ENDPOINT,
          txHash: HASH,
        })
      }).toThrow(`its DestinationTag is ${shown}, not 4242`)
    },
  )

  it('reports a tag Custody added to a payment sent without one', () => {
    const { DestinationTag: _tag, ...untagged } = PAYMENT

    expect(() => {
      assertLandedParties({
        tx: untagged,
        landed: landed({ Destination: 'rDest', DestinationTag: 4242 }),
        partyRefs: TO_ENDPOINT,
        txHash: HASH,
      })
    }).toThrow(/its DestinationTag is 4242, not unset/u)
  })

  it('finds the holder of a trust-line Clawback in the amount', () => {
    const tx: Clawback = {
      TransactionType: 'Clawback',
      Account: 'rIssuer',
      Amount: { currency: 'USD', issuer: 'rHolder', value: '5' },
    }
    const partyRefs: PartyRefs = {
      Holder: { ref: { accountId: 'account-1' }, address: 'rHolder' },
    }
    const check = (issuer: string) => (): void => {
      assertLandedParties({
        tx,
        landed: landed({ Amount: { ...tx.Amount, issuer } }),
        partyRefs,
        txHash: HASH,
      })
    }

    expect(check('rHolder')).not.toThrow()
    expect(check('rElsewhere')).toThrow(/its Holder is rElsewhere/u)
  })

  it('checks nothing for a transaction that used no reference', () => {
    expect(() => {
      assertLandedParties({
        tx: PAYMENT,
        landed: landed({ Destination: 'rElsewhere' }),
        partyRefs: undefined,
        txHash: HASH,
      })
    }).not.toThrow()
  })
})
