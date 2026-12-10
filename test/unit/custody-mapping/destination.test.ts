import { toDestination } from '../../../src/custodians/ripple/mapping/destination.js'
import { IntentValidationError } from '../../../src/errors.js'

describe('toDestination', () => {
  it('wraps an r-address as an Address-typed destination', () => {
    expect(toDestination('rDest')).toEqual({
      address: 'rDest',
      type: 'Address',
    })
  })

  it('names the Custody account an address was resolved from', () => {
    expect(
      toDestination('rDest', {
        ref: { accountId: 'account-1' },
        address: 'rDest',
      }),
    ).toEqual({ accountId: 'account-1', type: 'Account' })
  })

  it('names the Custody endpoint an address was resolved from', () => {
    expect(
      toDestination('rDest', {
        ref: { endpointId: 'endpoint-1' },
        address: 'rDest',
      }),
    ).toEqual({ endpointId: 'endpoint-1', type: 'Endpoint' })
  })

  it('refuses a reference that was resolved to a different address', () => {
    expect(() =>
      toDestination('rDest', {
        ref: { endpointId: 'endpoint-1' },
        address: 'rElsewhere',
      }),
    ).toThrow(IntentValidationError)
  })
})
