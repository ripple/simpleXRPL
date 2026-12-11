import { GlobalFlags, Wallet, loadMptCrypto } from 'xrpl'
import type {
  Batch,
  ConfidentialMPTClawback,
  ConfidentialMPTConvert,
  ConfidentialMPTSend,
} from 'xrpl'

import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type {
  BatchBuilder,
  BatchOperation,
  BatchOperationOptions,
} from '../../../src/index.js'
import { makeCustodian } from '../client/test-utils.js'

import {
  ACCOUNT_SEQUENCE,
  confidentialWorld,
  failureOf,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type {
  ConfidentialWorld,
  IssuanceState,
} from './confidential-fixture.js'

const NOTHING = { spending: BigInt(0), inbox: BigInt(0) }

/**
 * A world where alice has a confidential balance and bob an empty one.
 *
 * @param alice - Alice's spendable and inbox amounts, in base units.
 * @param alice.spending - Her spendable balance.
 * @param alice.inbox - Her inbox.
 * @returns The world.
 */
async function worldWithBalances(alice: {
  spending: bigint
  inbox: bigint
}): Promise<ConfidentialWorld> {
  const world = await confidentialWorld()
  await setConfidentialBalance(world, world.alice, alice)
  await setConfidentialBalance(world, world.bob, NOTHING)
  return world
}

/**
 * The one transaction a test submitted, which must be a Batch.
 *
 * @param world - The world.
 * @returns The Batch.
 */
function onlyBatch(world: ConfidentialWorld): Batch {
  expect(world.ledger.submitted).toHaveLength(1)
  const [transaction] = world.ledger.submitted
  expect(transaction.TransactionType).toBe('Batch')
  return transaction as Batch
}

/**
 * The inner transactions of a Batch.
 *
 * @param batch - The Batch.
 * @returns Its inner transactions, in order.
 */
function innersOf(
  batch: Batch,
): Array<Batch['RawTransactions'][0]['RawTransaction']> {
  return batch.RawTransactions.map((raw) => raw.RawTransaction)
}

describe('confidential operations in batch.submit', () => {
  it('merges and sends in one Batch, the send built against the merged balance', async () => {
    // Nothing is spendable until the merge, so the send's proof can only be
    // built from the balance the merge will leave behind.
    const world = await worldWithBalances({
      spending: BigInt(0),
      inbox: BigInt(1000),
    })

    const result = await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
        op.token.confidentialTransfer({
          to: world.bob,
          amount: world.amount('2.5'),
        }),
      ],
      { from: world.alice },
    )

    const batch = onlyBatch(world)
    expect(batch).toMatchObject({
      Account: world.alice,
      Sequence: ACCOUNT_SEQUENCE,
    })
    const [merge, send] = innersOf(batch)
    expect(merge).toMatchObject({
      TransactionType: 'ConfidentialMPTMergeInbox',
      Account: world.alice,
      Sequence: ACCOUNT_SEQUENCE + 1,
      Fee: '0',
    })
    expect(send).toMatchObject({
      TransactionType: 'ConfidentialMPTSend',
      Account: world.alice,
      Destination: world.bob,
      Sequence: ACCOUNT_SEQUENCE + 2,
      Fee: '0',
    })
    for (const inner of [merge, send]) {
      expect(Number(inner.Flags) & GlobalFlags.tfInnerBatchTxn).not.toBe(0)
    }
    expect(result.intent.status).toBe('success')
    expect(result.intent.steps.map((step) => step.transactionType)).toEqual([
      'ConfidentialMPTMergeInbox',
      'ConfidentialMPTSend',
    ])
  })

  it('builds each send against what the one before it leaves', async () => {
    const world = await worldWithBalances({
      spending: BigInt(300),
      inbox: BigInt(0),
    })
    const send = (value: string, op: BatchBuilder): BatchOperation =>
      op.token.confidentialTransfer({
        to: world.bob,
        amount: world.amount(value),
      })

    // 2 + 1 fits the balance of 3; 2 + 2 does not.
    await world.client.batch.submit(
      'allOrNothing',
      (op) => [send('2', op), send('1', op)],
      { from: world.alice },
    )
    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [send('2', op), send('2', op)],
        { from: world.alice },
      ),
    )

    expect(innersOf(onlyBatch(world))).toHaveLength(2)
    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toContain(
      "Could not build the Batch's confidential operations",
    )
  })

  it('does not merge on its own inside a Batch', async () => {
    const world = await worldWithBalances({
      spending: BigInt(0),
      inbox: BigInt(1000),
    })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('2.5'),
          }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('lets a holder register its key and be paid in the same Batch', async () => {
    // Bob holds the token and has never converted: no key on the ledger.
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

    await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.token.convertToConfidential(
          { amount: world.amount('0') },
          { from: world.bob },
        ),
        op.token.confidentialTransfer({
          to: world.bob,
          amount: world.amount('2.5'),
        }),
        op.xrp.transfer({ to: world.bob, amount: '1' }),
      ],
      { from: world.alice },
    )

    const batch = onlyBatch(world)
    const [convert, send, payment] = innersOf(batch)
    expect(convert as ConfidentialMPTConvert).toMatchObject({
      TransactionType: 'ConfidentialMPTConvert',
      Account: world.bob,
      HolderEncryptionKey: world.keys.bob.publicKey,
      // Bob only co-signs, so his own sequence is not taken by the Batch.
      Sequence: ACCOUNT_SEQUENCE,
    })
    expect(send.Sequence).toBe(ACCOUNT_SEQUENCE + 1)
    expect(payment).toMatchObject({
      TransactionType: 'Payment',
      Sequence: ACCOUNT_SEQUENCE + 2,
    })
    // The amount is encrypted to the key Bob's conversion registers.
    const crypto = await loadMptCrypto()
    const bobKeypair = world.client.confidentialKeys.get(world.bob)
    const received = await crypto.decryptAmountBounded(
      (send as ConfidentialMPTSend).DestinationEncryptedAmount,
      bobKeypair?.privateKey as string,
      BigInt(1000),
    )
    expect(received).toBe(BigInt(250))
    // Bob co-signs, and the outer fee is priced for his signature.
    expect(
      batch.BatchSigners?.map((entry) => entry.BatchSigner.Account),
    ).toEqual([world.bob])
    expect(world.ledger.batchSignersCounts).toEqual([1])
  })

  it('locks and claws back in one Batch, for the whole balance', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(700),
      inbox: BigInt(300),
    })

    await world.client.batch.submit('allOrNothing', (op) => [
      op.token.lock({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
      }),
      op.token.confidentialClawback({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
      }),
    ])

    const [lock, clawback] = innersOf(onlyBatch(world))
    expect(lock).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      Holder: world.alice,
    })
    expect(clawback as ConfidentialMPTClawback).toMatchObject({
      TransactionType: 'ConfidentialMPTClawback',
      Account: world.issuer,
      Holder: world.alice,
      MPTAmount: '1000',
    })
  })

  it.each([
    [
      'mergeFirst',
      'op.token.mergeInbox',
      async (world: ConfidentialWorld): Promise<unknown> =>
        world.client.batch.submit(
          'allOrNothing',
          (op) => [
            op.token.confidentialTransfer({
              to: world.bob,
              amount: world.amount('1'),
              mergeFirst: true,
            }),
            op.xrp.transfer({ to: world.bob, amount: '1' }),
          ],
          { from: world.alice },
        ),
    ],
    [
      'mergeFirst',
      'op.token.mergeInbox',
      async (world: ConfidentialWorld): Promise<unknown> =>
        world.client.batch.submit(
          'allOrNothing',
          (op) => [
            op.token.convertToPublic({
              amount: world.amount('1'),
              mergeFirst: true,
            }),
            op.xrp.transfer({ to: world.bob, amount: '1' }),
          ],
          { from: world.alice },
        ),
    ],
    [
      'lockHolderFirst',
      'op.token.lock',
      async (world: ConfidentialWorld): Promise<unknown> =>
        world.client.batch.submit('allOrNothing', (op) => [
          op.token.confidentialClawback({
            mptIssuanceId: world.mptIssuanceId,
            holder: world.alice,
            lockHolderFirst: true,
          }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ]),
    ],
  ])(
    'refuses %s inside a Batch and names %s',
    async (option, instead, submit) => {
      const world = await worldWithBalances({
        spending: BigInt(1000),
        inbox: BigInt(500),
      })

      const error = await failureOf(submit(world))

      expect(error).toBeInstanceOf(IntentValidationError)
      expect((error as Error).message).toContain(option)
      expect((error as Error).message).toContain(instead)
      expect(world.ledger.submitted).toHaveLength(0)
    },
  )

  it('refuses a per-operation idempotency key', async () => {
    const world = await worldWithBalances({
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }, {
            idempotencyKey: 'mine',
          } as BatchOperationOptions),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toContain('idempotencyKey')
  })

  it('converts back after a merge, and converts more, in one Batch', async () => {
    const world = await worldWithBalances({
      spending: BigInt(0),
      inbox: BigInt(1000),
    })

    await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
        op.token.convertToPublic({ amount: world.amount('4') }),
        op.token.convertToConfidential({ amount: world.amount('1') }),
      ],
      { from: world.alice },
    )

    const types = innersOf(onlyBatch(world)).map(
      (inner) => inner.TransactionType,
    )
    expect(types).toEqual([
      'ConfidentialMPTMergeInbox',
      'ConfidentialMPTConvertBack',
      'ConfidentialMPTConvert',
    ])
  })

  it('refuses a second merge of an inbox converted into after the first', async () => {
    const world = await worldWithBalances({
      spending: BigInt(100),
      inbox: BigInt(1000),
    })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
          op.token.convertToConfidential({ amount: world.amount('1') }),
          op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('1'),
          }),
        ],
        { from: world.alice },
      ),
    )

    // The ledger would accept the Batch and reject the send's proof.
    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toContain('cannot be predicted')
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('registers the issuance keys as one operation of a Batch', async () => {
    const world = await confidentialWorld()
    delete (world.ledger.issuance as IssuanceState).IssuerEncryptionKey

    await world.client.batch.submit('allOrNothing', (op) => [
      op.token.enableConfidential({ mptIssuanceId: world.mptIssuanceId }),
      op.xrp.transfer({ to: world.bob, amount: '1' }),
    ])

    expect(innersOf(onlyBatch(world))[0]).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      Account: world.issuer,
      IssuerEncryptionKey: world.keys.issuer.publicKey,
    })
  })

  it('refuses a confidential operation in a Batch a custodian builds itself', async () => {
    // Mutated in place: the accounts it lists refer back to this object.
    const custodian = Object.assign(
      makeCustodian('ripple-custody', [Wallet.generate().classicAddress]),
      {
        async submitBatch(): Promise<never> {
          throw new Error('must not be reached')
        },
      },
    )
    const world = await confidentialWorld({ extraSigners: [custodian] })
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(1000),
      inbox: BigInt(0),
    })
    await setConfidentialBalance(world, world.bob, NOTHING)

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.xrp.transfer({ to: world.bob, amount: '1' }),
          op.token.confidentialTransfer(
            { to: world.bob, amount: world.amount('1') },
            { from: world.alice },
          ),
        ],
        { from: { signer: custodian } },
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect(world.ledger.submitted).toHaveLength(0)
  })
})
