import { BatchFlags, GlobalFlags, Wallet } from 'xrpl'
import type { Batch } from 'xrpl'

import {
  batchCustomProperties,
  describeOperations,
} from '../../../src/custodians/ripple/mapping/batch-summary.js'
import {
  buildBatchOperation,
  executionModeOf,
  toBatchInnerOperation,
} from '../../../src/custodians/ripple/mapping/batch.js'
import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/errors.js'

const SUBMITTER = Wallet.generate().classicAddress
const OTHER = Wallet.generate().classicAddress
const DESTINATION = Wallet.generate().classicAddress

type Inner = Batch['RawTransactions'][number]['RawTransaction']

/**
 * An inner XRP payment, flagged the way `batch.submit` flags it.
 *
 * @param account - The paying account.
 * @param overrides - Fields to add or replace.
 * @returns The inner transaction.
 */
function payment(account: string, overrides: Partial<Inner> = {}): Inner {
  return {
    TransactionType: 'Payment',
    Account: account,
    Destination: DESTINATION,
    Amount: '1000',
    Flags: GlobalFlags.tfInnerBatchTxn,
    ...overrides,
  } as Inner
}

/**
 * An outer Batch from `SUBMITTER` around the given inner transactions.
 *
 * @param inners - The inner transactions.
 * @param overrides - Outer fields to add or replace.
 * @returns The Batch.
 */
function batchOf(
  inners: readonly Inner[],
  overrides: Partial<Batch> = {},
): Batch {
  return {
    TransactionType: 'Batch',
    Account: SUBMITTER,
    Flags: BatchFlags.tfAllOrNothing,
    RawTransactions: inners.map((inner) => ({ RawTransaction: inner })),
    ...overrides,
  }
}

describe('executionModeOf', () => {
  it.each([
    [BatchFlags.tfAllOrNothing, 'AllOrNothing'],
    [BatchFlags.tfOnlyOne, 'OnlyOne'],
    [BatchFlags.tfUntilFailure, 'UntilFailure'],
    [BatchFlags.tfIndependent, 'Independent'],
  ])('reads flag %i as %s', (flag, mode) => {
    expect(executionModeOf(batchOf([], { Flags: flag }))).toBe(mode)
  })

  it('rejects a Batch with no mode flag', () => {
    expect(() => executionModeOf(batchOf([], { Flags: 0 }))).toThrow(
      IntentValidationError,
    )
  })

  it('rejects a Batch with two mode flags', () => {
    const flags = BatchFlags.tfAllOrNothing + BatchFlags.tfOnlyOne
    expect(() => executionModeOf(batchOf([], { Flags: flags }))).toThrow(
      IntentValidationError,
    )
  })
})

describe('toBatchInnerOperation', () => {
  it('maps a native transactor, leaving the inner-Batch flag out', () => {
    expect(toBatchInnerOperation(payment(SUBMITTER))).toEqual({
      type: 'Payment',
      destination: { address: DESTINATION, type: 'Address' },
      amount: '1000',
      destinationTag: undefined,
    })
  })

  it('completes an MPT lock with the empty list a Batch entry requires', () => {
    const lock = {
      TransactionType: 'MPTokenIssuanceSet',
      Account: SUBMITTER,
      MPTokenIssuanceID: '00000001ABCDEF0123456789ABCDEF0123456789ABCDEF01',
      // tfMPTLock alongside the inner-Batch flag.
      Flags: GlobalFlags.tfInnerBatchTxn + 0x00000001,
    } as Inner

    expect(toBatchInnerOperation(lock)).toMatchObject({
      type: 'MPTokenIssuanceSet',
      flags: ['tfMPTLock'],
      mutableFlags: [],
    })
  })

  it.each(['IssuerEncryptionKey', 'AuditorEncryptionKey'])(
    'refuses an MPTokenIssuanceSet carrying %s instead of leaving it out',
    (field) => {
      const registration = {
        TransactionType: 'MPTokenIssuanceSet',
        Account: SUBMITTER,
        MPTokenIssuanceID: '0'.repeat(48),
        Flags: GlobalFlags.tfInnerBatchTxn,
        [field]: `02${'AB'.repeat(32)}`,
      } as Inner

      expect(() => toBatchInnerOperation(registration)).toThrow(
        /MPTokenIssuanceSet that sets a token up for confidential balances/u,
      )
    },
  )

  it('still rejects a flag the transactor has no Custody name for', () => {
    const flagged = payment(SUBMITTER, {
      // tfPartialPayment alongside the inner-Batch flag.
      Flags: GlobalFlags.tfInnerBatchTxn + 0x00020000,
    })
    expect(() => toBatchInnerOperation(flagged)).toThrow(SignerCapabilityError)
  })

  it('refuses a transactor Custody has no Batch operation for', () => {
    const cancel = {
      TransactionType: 'OfferCancel',
      Account: SUBMITTER,
      OfferSequence: 7,
      Flags: GlobalFlags.tfInnerBatchTxn,
    } as Inner
    expect(() => toBatchInnerOperation(cancel)).toThrow(
      /cannot carry OfferCancel inside a Batch/u,
    )
  })

  it.each(['Memos', 'SourceTag', 'Delegate', 'Counterparty', 'TicketSequence'])(
    'refuses an inner transaction that sets %s, which an entry cannot carry',
    (field) => {
      const inner = payment(SUBMITTER, { [field]: 1 })
      expect(() => toBatchInnerOperation(inner)).toThrow(
        new RegExp(`Payment\\.${field} inside a Batch`, 'u'),
      )
    },
  )
})

describe('buildBatchOperation with platform sequencing', () => {
  it('leaves every sequence number to Custody', () => {
    const operation = buildBatchOperation({
      batch: batchOf([payment(SUBMITTER), payment(SUBMITTER)]),
      sequencing: 'platform',
    })

    expect(operation.type).toBe('Batch')
    expect(operation.executionMode).toBe('AllOrNothing')
    expect(operation.sequencing).toEqual({ type: 'PlatformManaged' })
    expect(operation.batchSigners).toEqual([])
    expect(operation.lastLedgerSequence).toBeUndefined()
    expect(operation.entries).toHaveLength(2)
    for (const entry of operation.entries) {
      expect(entry.type).toBe('SubmitterOperation')
      expect(entry.sequencing).toEqual({ type: 'PlatformManaged' })
      expect(entry.operation.type).toBe('Payment')
    }
  })

  it('refuses another account’s transaction', () => {
    expect(() =>
      buildBatchOperation({
        batch: batchOf([payment(SUBMITTER), payment(OTHER)]),
        sequencing: 'platform',
      }),
    ).toThrow(IntentValidationError)
  })
})

describe('buildBatchOperation with explicit sequencing', () => {
  const filled = batchOf(
    [payment(SUBMITTER, { Sequence: 11 }), payment(OTHER, { Sequence: 50 })],
    { Sequence: 10 },
  )

  it('states the outer and every inner sequence number', () => {
    const operation = buildBatchOperation({
      batch: filled,
      sequencing: 'explicit',
    })

    expect(operation.sequencing).toEqual({ type: 'AccountSequence', value: 10 })
    expect(operation.entries).toEqual([
      {
        type: 'SubmitterOperation',
        operation: expect.objectContaining({ type: 'Payment' }),
        sequencing: { type: 'AccountSequence', value: 11 },
      },
      {
        type: 'ParticipantOperation',
        participant: { type: 'Address', address: OTHER },
        operation: expect.objectContaining({ type: 'Payment' }),
        sequencing: { type: 'AccountSequence', value: 50 },
      },
    ])
  })

  it('bounds the Batch with the last ledger sequence autofill chose', () => {
    const operation = buildBatchOperation({
      batch: { ...filled, LastLedgerSequence: 600 },
      sequencing: 'explicit',
    })
    expect(operation.lastLedgerSequence).toBe(600)
  })

  it('carries the co-signatures it is given', () => {
    const signer = {
      participant: { type: 'Address' as const, address: OTHER },
      publicKey: 'ED00',
      signature: 'ABCD',
    }
    const operation = buildBatchOperation({
      batch: filled,
      sequencing: 'explicit',
      batchSigners: [signer],
    })
    expect(operation.batchSigners).toEqual([signer])
  })

  it('refuses a Batch whose outer sequence was never assigned', () => {
    expect(() =>
      buildBatchOperation({
        batch: { ...filled, Sequence: undefined },
        sequencing: 'explicit',
      }),
    ).toThrow(/must be autofilled/u)
  })

  it('refuses an inner transaction whose sequence was never assigned', () => {
    expect(() =>
      buildBatchOperation({
        batch: batchOf([payment(SUBMITTER), payment(OTHER)], { Sequence: 10 }),
        sequencing: 'explicit',
      }),
    ).toThrow(/must be autofilled/u)
  })
})

describe('batchCustomProperties', () => {
  it('names the mode and each operation with its account', () => {
    expect(
      batchCustomProperties(batchOf([payment(SUBMITTER), payment(OTHER)])),
    ).toEqual({
      transactionType: 'Batch',
      account: SUBMITTER,
      executionMode: 'AllOrNothing',
      operations: `Payment (${SUBMITTER}), Payment (${OTHER})`,
      operation1: `Payment from ${SUBMITTER}, destination ${DESTINATION}, amount 1000 drops`,
      operation2: `Payment from ${OTHER}, destination ${DESTINATION}, amount 1000 drops`,
    })
  })

  it('can describe one account’s operations only, keeping their positions', () => {
    expect(
      describeOperations(batchOf([payment(SUBMITTER), payment(OTHER)]), OTHER),
    ).toEqual({
      operation2: `Payment from ${OTHER}, destination ${DESTINATION}, amount 1000 drops`,
    })
  })
})

describe('buildBatchOperation with party references', () => {
  it('names the reference behind each inner transaction, by position', () => {
    const operation = buildBatchOperation({
      batch: batchOf([
        payment(SUBMITTER),
        payment(SUBMITTER, { DestinationTag: 4242 }),
        payment(SUBMITTER),
      ]),
      sequencing: 'platform',
      partyRefs: [
        undefined,
        {
          Destination: {
            ref: { endpointId: 'endpoint-1' },
            address: DESTINATION,
          },
        },
        {
          Destination: {
            ref: { accountId: 'account-1' },
            address: DESTINATION,
          },
        },
      ],
    })

    expect(operation.entries.map((entry) => entry.operation)).toMatchObject([
      { destination: { address: DESTINATION, type: 'Address' } },
      {
        destination: { endpointId: 'endpoint-1', type: 'Endpoint' },
        destinationTag: 4242,
      },
      { destination: { accountId: 'account-1', type: 'Account' } },
    ])
  })

  it('names references under explicit sequencing too', () => {
    const operation = buildBatchOperation({
      batch: batchOf(
        [
          payment(SUBMITTER, { Sequence: 11 }),
          payment(OTHER, { Sequence: 50 }),
        ],
        { Sequence: 10 },
      ),
      sequencing: 'explicit',
      partyRefs: [
        undefined,
        {
          Destination: {
            ref: { endpointId: 'endpoint-1' },
            address: DESTINATION,
          },
        },
      ],
    })

    expect(operation.entries[1]).toMatchObject({
      type: 'ParticipantOperation',
      participant: { type: 'Address', address: OTHER },
      operation: {
        destination: { endpointId: 'endpoint-1', type: 'Endpoint' },
      },
    })
  })
})

describe('toBatchInnerOperation with party references', () => {
  it('names the reference in the inner operation', () => {
    expect(
      toBatchInnerOperation(payment(SUBMITTER), {
        Destination: {
          ref: { endpointId: 'endpoint-1' },
          address: DESTINATION,
        },
      }),
    ).toMatchObject({
      type: 'Payment',
      destination: { endpointId: 'endpoint-1', type: 'Endpoint' },
    })
  })
})

describe('buildBatchOperation with a misplaced party reference', () => {
  it('refuses a reference resolved to another address than its inner transaction names', () => {
    // The reference belongs to the second payment but sits at the first
    // position: sending it would pay the endpoint from the wrong operation.
    expect(() =>
      buildBatchOperation({
        batch: batchOf([
          payment(SUBMITTER),
          payment(SUBMITTER, { Destination: OTHER }),
        ]),
        sequencing: 'platform',
        partyRefs: [
          {
            Destination: { ref: { endpointId: 'endpoint-1' }, address: OTHER },
          },
          undefined,
        ],
      }),
    ).toThrow(IntentValidationError)
  })
})

describe('buildBatchOperation with a sponsored entry', () => {
  /**
   * An inner MPToken authorization by `OTHER`.
   *
   * @param overrides - Fields to add or replace.
   * @returns The inner transaction.
   */
  function authorize(overrides: Partial<Inner> = {}): Inner {
    return {
      TransactionType: 'MPTokenAuthorize',
      Account: OTHER,
      MPTokenIssuanceID: '0000000100000000000000000000000000000000000000AB',
      Flags: GlobalFlags.tfInnerBatchTxn,
      Sequence: 7,
      ...overrides,
    } as Inner
  }

  it('names the sponsor of an entry a budget pays for', () => {
    const operation = buildBatchOperation({
      batch: batchOf(
        [
          authorize({ Sponsor: SUBMITTER, SponsorFlags: 2 }),
          payment(SUBMITTER, { Sequence: 8 }),
        ],
        { Sequence: 6 },
      ),
      sequencing: 'explicit',
    })

    expect(operation.entries[0]).toMatchObject({
      type: 'ParticipantOperation',
      sponsorship: {
        sponsor: { type: 'Address', address: SUBMITTER },
        flags: ['spfSponsorReserve'],
      },
    })
    expect(operation.entries[1]).not.toHaveProperty('sponsorship')
  })

  it('refuses an entry whose sponsor would have to sign the Batch', () => {
    expect(() =>
      buildBatchOperation({
        batch: batchOf(
          [
            authorize({
              Sponsor: DESTINATION,
              SponsorFlags: 2,
              SponsorSignature: { SigningPubKey: '' },
            }),
            payment(SUBMITTER, { Sequence: 8 }),
          ],
          { Sequence: 6 },
        ),
        sequencing: 'explicit',
      }),
    ).toThrow(/cannot carry a sponsor's signature inside a Batch/u)
  })
})

describe('a confidential transfer in a Custody Batch', () => {
  const detail = {
    amount: BigInt(300),
    senderEncryptedBalance: 'AA07',
    senderEncryptedBalanceVersion: 4,
  }

  /**
   * A confidential transfer as Custody's adapter builds it for a Batch.
   *
   * @param account - The sending account.
   * @param overrides - Fields to add or replace.
   * @returns The inner transaction.
   */
  function send(account: string, overrides: Partial<Inner> = {}): Inner {
    return {
      TransactionType: 'ConfidentialMPTSend',
      Account: account,
      Destination: DESTINATION,
      MPTokenIssuanceID: 'AB'.repeat(24),
      SenderEncryptedAmount: 'AA01',
      DestinationEncryptedAmount: 'AA02',
      IssuerEncryptedAmount: 'AA03',
      BalanceCommitment: 'AA04',
      AmountCommitment: 'AA05',
      ZKProof: 'AA06',
      Flags: GlobalFlags.tfInnerBatchTxn,
      Sequence: 0,
      TicketSequence: 77,
      ...overrides,
    } as Inner
  }

  it('states the amount, the balance behind the proof and the proof fields', () => {
    expect(toBatchInnerOperation(send(SUBMITTER), undefined, detail)).toEqual({
      type: 'ConfidentialMPTSend',
      tokenIdentifier: {
        issuanceId: 'AB'.repeat(24),
        type: 'MPTokenIssuanceId',
      },
      destination: { address: DESTINATION, type: 'Address' },
      amount: '300',
      senderEncryptedBalance: 'AA07',
      senderEncryptedBalanceVersion: 4,
      cryptographicFields: {
        type: 'Send',
        senderEncryptedAmount: 'qgE=',
        destinationEncryptedAmount: 'qgI=',
        issuerEncryptedAmount: 'qgM=',
        balanceCommitment: 'qgQ=',
        amountCommitment: 'qgU=',
        zkProof: 'qgY=',
      },
    })
  })

  it('refuses a transfer Custody did not build for the Batch', () => {
    expect(() => toBatchInnerOperation(send(SUBMITTER))).toThrow(
      SignerCapabilityError,
    )
  })

  it.each([
    'Memos',
    'SourceTag',
    'Delegate',
    'DestinationTag',
    'CredentialIDs',
  ])(
    'refuses a transfer that sets %s, which the entry cannot carry',
    (field) => {
      expect(() =>
        toBatchInnerOperation(
          send(SUBMITTER, { [field]: 1 }),
          undefined,
          detail,
        ),
      ).toThrow(new RegExp(`ConfidentialMPTSend\\.${field}`, 'u'))
    },
  )

  it('sequences the entry by its ticket, for the submitter or another account', () => {
    const batch = batchOf(
      [
        send(SUBMITTER),
        send(OTHER, { TicketSequence: 91 }),
        payment(SUBMITTER, { Sequence: 11 }),
      ],
      { Sequence: 10, LastLedgerSequence: 600 },
    )

    const operation = buildBatchOperation({
      batch,
      sequencing: 'explicit',
      sends: [detail, detail, undefined],
    })

    expect(operation.entries.map((entry) => entry.sequencing)).toEqual([
      { type: 'Ticket', value: 77 },
      { type: 'Ticket', value: 91 },
      { type: 'AccountSequence', value: 11 },
    ])
    expect(operation.entries[1]).toMatchObject({
      type: 'ParticipantOperation',
      participant: { type: 'Address', address: OTHER },
    })
  })

  it('cannot leave the sequence numbers to Custody', () => {
    expect(() =>
      buildBatchOperation({
        batch: batchOf([send(SUBMITTER), payment(SUBMITTER)]),
        sequencing: 'platform',
        sends: [detail, undefined],
      }),
    ).toThrow(IntentValidationError)
  })
})
