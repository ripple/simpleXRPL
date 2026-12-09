import { DisconnectedError } from 'xrpl'

import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type { TokenWriteOptions } from '../../../src/index.js'

import {
  confidentialWorld,
  failureOf,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type {
  ConfidentialWorld,
  IssuanceState,
} from './confidential-fixture.js'

/**
 * A world where alice has funds to spend and more waiting in her inbox, so
 * a spend would merge first, and bob can receive.
 *
 * @returns The world.
 */
async function fundedWorld(): Promise<ConfidentialWorld> {
  const world = await confidentialWorld()
  await setConfidentialBalance(world, world.alice, {
    spending: BigInt(1000),
    inbox: BigInt(500),
  })
  await setConfidentialBalance(world, world.bob, {
    spending: BigInt(0),
    inbox: BigInt(0),
  })
  return world
}

/** A confidential write, called with the options under test. */
interface Write {
  (world: ConfidentialWorld, options: TokenWriteOptions): Promise<unknown>
}

// Every confidential write.
const WRITES: ReadonlyArray<readonly [string, Write]> = [
  [
    'convertToConfidential',
    async (world, options): Promise<unknown> =>
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: world.alice, ...options },
      ),
  ],
  [
    'mergeInbox',
    async (world, options): Promise<unknown> =>
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.alice, ...options },
      ),
  ],
  [
    'confidentialTransfer',
    async (world, options): Promise<unknown> =>
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1') },
        { from: world.alice, ...options },
      ),
  ],
  [
    'convertToPublic',
    async (world, options): Promise<unknown> =>
      world.client.token.convertToPublic(
        { amount: world.amount('1') },
        { from: world.alice, ...options },
      ),
  ],
  [
    'confidentialClawback',
    async (world, options): Promise<unknown> =>
      world.client.token.confidentialClawback(
        { mptIssuanceId: world.mptIssuanceId, holder: world.alice },
        options,
      ),
  ],
  [
    'enableConfidential',
    async (world, options): Promise<unknown> => {
      // A token that allows confidential balances and has no keys yet.
      const { issuance } = world.ledger
      delete (issuance as IssuanceState).IssuerEncryptionKey
      return world.client.token.enableConfidential(
        { mptIssuanceId: world.mptIssuanceId },
        options,
      )
    },
  ],
]

describe('options the signer cannot honour', () => {
  it.each(WRITES)(
    '%s refuses a dry run instead of submitting for real',
    async (_name, write) => {
      const world = await fundedWorld()

      const error = await failureOf(write(world, { dryRun: true }))

      expect(error).toBeInstanceOf(SignerCapabilityError)
      // Not the merge or lock that would run first, either.
      expect(world.ledger.submitted).toHaveLength(0)
    },
  )

  it.each(WRITES)(
    '%s refuses a fee override instead of dropping it',
    async (_name, write) => {
      const world = await fundedWorld()

      const error = await failureOf(
        write(world, { fee: { maxFeeDrops: '5000' } }),
      )

      expect(error).toBeInstanceOf(SignerCapabilityError)
      expect(world.ledger.submitted).toHaveLength(0)
    },
  )

  it('refuses a dry run on an operation queued in a Batch', async () => {
    const world = await fundedWorld()

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }, {
            dryRun: true,
          } as TokenWriteOptions),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toContain('`dryRun`')
    expect(world.ledger.submitted).toHaveLength(0)
  })
})

/**
 * Make one kind of ledger request fail the way a dropped connection does.
 *
 * @param world - The world.
 * @param command - The request to fail.
 */
function disconnectOn(world: ConfidentialWorld, command: string): void {
  const { ledger } = world
  ledger.onRequest = (request): void => {
    if (request.command === command) {
      throw new DisconnectedError('websocket was closed')
    }
  }
}

describe('a lost ledger connection', () => {
  it('is not reported as a missing token or holding', async () => {
    const world = await fundedWorld()
    disconnectOn(world, 'ledger_entry')

    const error = await failureOf(
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(DisconnectedError)
  })

  it('is not reported as a transaction that cannot be built', async () => {
    const world = await fundedWorld()
    // The builder reads the sequence number; the guards before it do not.
    disconnectOn(world, 'account_info')

    const error = await failureOf(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1'), mergeFirst: false },
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(DisconnectedError)
  })

  it('is not reported as a Batch that cannot be built', async () => {
    const world = await fundedWorld()
    disconnectOn(world, 'account_info')

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
          op.token.confidentialTransfer({
            to: world.bob,
            amount: world.amount('1'),
          }),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(DisconnectedError)
  })

  it('still reports a balance that is too small as a validation error', async () => {
    const world = await fundedWorld()

    const error = await failureOf(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('999'), mergeFirst: false },
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
  })
})
