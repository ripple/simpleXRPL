import {
  BatchMismatchError,
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import { failureOf } from '../batch/batch-fixture.js'

import { setConfidentialBalance } from './confidential-fixture.js'
import {
  custodialWorld,
  landBatches,
  setCustodialBalance,
} from './custodial-fixture.js'
import type { CustodialWorld } from './custodial-fixture.js'

/** The callback `batch.submit` takes. */
type BatchCallback = Parameters<CustodialWorld['client']['batch']['submit']>[1]

/**
 * Expect a Batch to be refused for an order of operations the signer cannot
 * build proofs for, before the signer is handed anything.
 *
 * @param world - The world.
 * @param build - The Batch's operations.
 */
async function expectUnbuildable(
  world: CustodialWorld,
  build: BatchCallback,
): Promise<void> {
  const error = await failureOf(
    world.client.batch.submit('allOrNothing', build, {
      from: world.custodial,
    }),
  )

  expect(error).toBeInstanceOf(IntentValidationError)
  expect((error as Error).message).toMatch(/before the Batch/u)
  expect(world.signer.batches).toHaveLength(0)
}

/**
 * Build a world whose signer-held account has a confidential balance, and
 * whose other holder, bob, can receive one.
 *
 * @returns The world.
 */
async function readyWorld(): Promise<CustodialWorld> {
  const world = await custodialWorld()
  await setCustodialBalance(world)
  await setConfidentialBalance(world, world.bob, {
    spending: BigInt(0),
    inbox: BigInt(0),
  })
  landBatches(world)
  return world
}

describe('a Batch submitted by an account whose signer holds its confidential key', () => {
  it('hands a transfer to the signer unbuilt, in its place, with the caller’s ticket', async () => {
    const world = await readyWorld()

    const result = await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.xrp.transfer({ to: world.bob, amount: '1' }),
        op.token.confidentialTransfer({
          to: world.bob,
          amount: world.amount('3'),
          ticketSequence: 77,
        }),
      ],
      { from: world.custodial },
    )

    const [request] = world.signer.batches
    expect(request.operations).toHaveLength(2)
    expect(request.operations?.[0]).toMatchObject({
      TransactionType: 'Payment',
      Account: world.custodial,
      Destination: world.bob,
    })
    expect(request.operations?.[1]).toStrictEqual({
      signerBuilt: {
        operation: 'send',
        account: world.custodial,
        destination: world.bob,
        amount: BigInt(300),
        mptIssuanceID: world.mptIssuanceId,
        destinationTag: undefined,
      },
      ticketSequence: 77,
    })
    // The Batch itself holds only what this client could build.
    expect(request.batch.RawTransactions).toHaveLength(1)
    expect(request.cosigners).toHaveLength(0)
    // Nothing was built, signed or submitted one by one.
    expect(world.signer.confidential).toHaveLength(0)
    expect(world.ledger.submitted).toHaveLength(0)
    expect(result.intent.status).toBe('success')
    expect(result.intent.steps.map((step) => step.transactionType)).toEqual([
      'Payment',
      'ConfidentialMPTSend',
    ])
  })

  it('leaves the ticket out when the caller passes none', async () => {
    const world = await readyWorld()

    await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.token.confidentialTransfer({
          to: world.bob,
          amount: world.amount('3'),
        }),
        op.xrp.transfer({ to: world.bob, amount: '1' }),
      ],
      { from: world.custodial },
    )

    expect(world.signer.batches[0].operations?.[0]).not.toHaveProperty(
      'ticketSequence',
    )
  })

  it('leaves `operations` out of a Batch with nothing confidential in it', async () => {
    const world = await readyWorld()

    await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.xrp.transfer({ to: world.bob, amount: '1' }),
        op.xrp.transfer({ to: world.alice, amount: '1' }),
      ],
      { from: world.custodial },
    )

    expect(world.signer.batches[0].operations).toBeUndefined()
    expect(world.signer.batches[0].batch.RawTransactions).toHaveLength(2)
  })

  it('asks the signer about each operation as it is queued for the Batch', async () => {
    const world = await readyWorld()

    await world.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
        op.xrp.transfer({ to: world.bob, amount: '1' }),
      ],
      { from: world.custodial },
    )

    expect(world.signer.checked).toStrictEqual([
      {
        operation: {
          operation: 'mergeInbox',
          account: world.custodial,
          mptIssuanceID: world.mptIssuanceId,
        },
        placement: { inBatch: true },
      },
    ])
  })

  it('stops at an operation the signer cannot carry inside a Batch', async () => {
    const world = await readyWorld()
    const refusal = new SignerCapabilityError('no merge in a Batch')
    Object.assign(world.signer, { refusal })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.custodial },
      ),
    )

    expect(error).toBe(refusal)
    expect(world.signer.batches).toHaveLength(0)
  })

  // Only the signer can build the operation, so its silence is a refusal.
  it('refuses an operation of a signer with no check for what it carries in a Batch', async () => {
    const world = await readyWorld()
    Object.assign(world.signer, { checkConfidential: undefined })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('3'),
          }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.custodial },
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(
      /does not take such an operation inside a Batch/u,
    )
    expect(world.signer.batches).toHaveLength(0)
  })

  // The signer builds each proof against the balance as it is before the
  // Batch, so a proof for a balance the Batch changes first cannot hold.
  it('refuses a send after a merge of the same balance in one Batch', async () => {
    const world = await readyWorld()

    await expectUnbuildable(world, (op) => [
      op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
      op.token.confidentialTransfer({
        to: world.bob,
        amount: world.amount('3'),
      }),
    ])
  })

  it('refuses a second send from the same balance in one Batch', async () => {
    const world = await readyWorld()

    await expectUnbuildable(world, (op) => [
      op.token.confidentialTransfer({
        to: world.bob,
        amount: world.amount('1'),
      }),
      op.token.confidentialTransfer({
        to: world.bob,
        amount: world.amount('2'),
      }),
    ])
  })

  // The signer encrypts to the key the ledger has before the Batch, so an
  // earlier operation in the Batch cannot be what sets the receiver up.
  it('needs the receiver of a transfer to have a confidential balance already', async () => {
    const world = await custodialWorld()
    await setCustodialBalance(world)
    landBatches(world)

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('1'),
          }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.custodial },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect(world.signer.batches).toHaveLength(0)
  })

  it('refuses a Batch that landed with a different transfer', async () => {
    const world = await readyWorld()
    landBatches(world, (inners) => {
      Object.assign(inners[0], { Destination: world.alice })
    })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('1'),
          }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.custodial },
      ),
    )

    expect(error).toBeInstanceOf(BatchMismatchError)
  })

  it('refuses a locally keyed operation in a Batch the signer builds', async () => {
    const world = await readyWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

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
        { from: world.custodial },
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/held on this client/u)
    expect(world.signer.batches).toHaveLength(0)
  })
})

describe('the ticket of a confidential transfer', () => {
  it('is refused outside a Batch', async () => {
    const world = await readyWorld()

    const error = await failureOf(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1'), ticketSequence: 5 },
        { from: world.custodial },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/only inside a Batch/u)
    expect(world.signer.confidential).toHaveLength(0)
  })

  it('is refused for an account whose key this client holds', async () => {
    const world = await readyWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('1'),
            ticketSequence: 5,
          }),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/only inside a Batch/u)
  })

  it.each([0, -3, 1.5, Number.NaN])(
    'must be a ticket number, not %p',
    async (ticketSequence) => {
      const world = await readyWorld()

      const error = await failureOf(
        world.client.batch.submit(
          'allOrNothing',
          (op) => [
            op.token.confidentialTransfer({
              to: world.bob,
              amount: world.amount('1'),
              ticketSequence,
            }),
            op.xrp.transfer({ to: world.bob, amount: '1' }),
          ],
          { from: world.custodial },
        ),
      )

      expect(error).toBeInstanceOf(IntentValidationError)
      expect((error as Error).message).toMatch(/must be a ticket number/u)
      expect(world.signer.batches).toHaveLength(0)
    },
  )
})
