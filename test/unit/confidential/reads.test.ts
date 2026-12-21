import { SimpleXRPL } from '../../../src/index.js'
import type { SimpleXRPLClient } from '../../../src/index.js'

import {
  LEDGER_INDEX,
  confidentialWorld,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type { ConfidentialWorld } from './confidential-fixture.js'

/**
 * A second client over the same ledger that holds only the given confidential
 * keys, and no signer at all.
 *
 * @param world - The world whose ledger to read.
 * @param confidentialKeys - Confidential key seeds by r-address.
 * @returns The read-only client.
 */
async function readerOf(
  world: ConfidentialWorld,
  confidentialKeys: Readonly<Record<string, string>>,
): Promise<SimpleXRPLClient> {
  return SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    ledger: world.ledger,
    confidentialKeys,
  })
}

describe('Token.retrieveConfidentialBalance', () => {
  it('reads spendable, inbox and total with the holder key', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(300),
      inbox: BigInt(200),
    })

    const result = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(result.tokenID).toBe(world.mptIssuanceId)
    expect(result.holder).toBe(world.alice)
    expect(result.data).toMatchObject({
      spending: '300',
      inbox: '200',
      total: '500',
      version: 3,
      decryptedAs: 'holder',
      holderEncryptionKey: world.keys.alice.publicKey,
    })
    expect(result.data?.raw).toEqual({
      spending: expect.any(String),
      inbox: expect.any(String),
      issuerEncryptedBalance: expect.any(String),
      auditorEncryptedBalance: undefined,
    })
  })

  it('reads both ledger objects from one validated ledger', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(1),
      inbox: BigInt(0),
    })
    world.ledger.requests.length = 0

    await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    const entries = world.ledger.requests.filter(
      (request) => request.command === 'ledger_entry',
    )
    expect(entries).toHaveLength(2)
    expect(
      entries.every((request) => request.ledger_index === LEDGER_INDEX),
    ).toBe(true)
  })

  it('reads only the total with the issuer key', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(300),
      inbox: BigInt(200),
    })
    const reader = await readerOf(world, {
      [world.issuer]: world.keys.issuer.seed as string,
    })

    const { data } = await reader.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(data).toMatchObject({ total: '500', decryptedAs: 'issuer' })
    expect(data?.spending).toBeUndefined()
    expect(data?.inbox).toBeUndefined()
  })

  it('reads only the total with the auditor key', async () => {
    const auditorWorld = await confidentialWorld()
    const auditor = auditorWorld.keys.alice
    const world = await confidentialWorld({
      auditorEncryptionKey: auditor.publicKey,
    })
    await setConfidentialBalance(world, world.bob, {
      spending: BigInt(40),
      inbox: BigInt(2),
    })
    // The auditor's key is bound to the auditor's own address; it signs nothing.
    const reader = await readerOf(world, {
      [auditor.account]: auditor.seed as string,
    })

    const { data } = await reader.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.bob,
    })

    expect(data).toMatchObject({ total: '42', decryptedAs: 'auditor' })
    expect(data?.spending).toBeUndefined()
  })

  it('returns the ciphertexts alone when no bound key can read them', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(300),
      inbox: BigInt(200),
    })
    const reader = await readerOf(world, {})

    const { data } = await reader.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(data?.total).toBeUndefined()
    expect(data?.decryptedAs).toBeUndefined()
    expect(data?.version).toBe(3)
    expect(data?.raw.spending).toEqual(expect.any(String))
  })

  it('reports a holder that has not converted, without amounts', async () => {
    const world = await confidentialWorld()

    const { data } = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(data).toEqual({
      version: 0,
      holderEncryptionKey: undefined,
      raw: {
        spending: undefined,
        inbox: undefined,
        issuerEncryptedBalance: undefined,
        auditorEncryptedBalance: undefined,
      },
    })
  })

  it('returns no data for an account that does not hold the token', async () => {
    const world = await confidentialWorld()

    const result = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.issuer,
    })

    expect(result.data).toBeUndefined()
  })

  it('defaults the holder to the primary account', async () => {
    const world = await confidentialWorld()

    const result = await world.client.token.retrieveConfidentialBalance({
      mptIssuanceId: world.mptIssuanceId,
    })

    expect(result.holder).toBe(world.issuer)
  })
})

describe('Token reads of confidential state', () => {
  it('retrieve reports the confidential setting, total and keys', async () => {
    const world = await confidentialWorld({
      auditorEncryptionKey: '02'.padEnd(66, 'A'),
    })
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(300),
      inbox: BigInt(200),
    })

    const { data } = await world.client.token.retrieve({
      mptIssuanceId: world.mptIssuanceId,
    })

    expect(data).toMatchObject({
      canHoldConfidentialBalance: true,
      confidentialOutstandingAmount: '500',
      issuerEncryptionKey: world.keys.issuer.publicKey,
      auditorEncryptionKey: '02'.padEnd(66, 'A'),
    })
  })

  it('list marks holdings that have a confidential balance', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(300),
      inbox: BigInt(200),
    })

    const confidential = await world.client.token.list({ account: world.alice })
    const plain = await world.client.token.list({ account: world.bob })

    expect(confidential.data[0]).toMatchObject({
      tokenID: world.mptIssuanceId,
      balance: '100000',
      hasConfidentialBalance: true,
      holderEncryptionKey: world.keys.alice.publicKey,
      confidentialBalanceVersion: 3,
    })
    expect(confidential.data[0].raw?.inbox).toEqual(expect.any(String))
    expect(plain.data[0]).toEqual({
      tokenID: world.mptIssuanceId,
      balance: '100000',
      sponsor: null,
      hasConfidentialBalance: false,
    })
  })
})
