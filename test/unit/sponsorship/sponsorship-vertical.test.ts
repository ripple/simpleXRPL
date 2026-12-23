import { secp256k1 } from '@noble/curves/secp256k1'
import {
  BatchFlags,
  GlobalFlags,
  SponsorshipSetFlags,
  SponsorshipTransferFlags,
  Wallet,
} from 'xrpl'

import {
  BatchFailedError,
  ExternalSigner,
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type {
  Account,
  Custodian,
  EcdsaSignature,
  ExternalSignerPort,
  LedgerRequest,
} from '../../../src/index.js'
import type { SubmissionHost } from '../../../src/pipeline/index.js'
import { buildEnd, endFunded } from '../../../src/verticals/sponsorship.end.js'

import {
  budgetEntry,
  sponsorshipClient,
  withBudget,
} from './sponsorship-fixture.js'
import type {
  LedgerAnswer,
  RequestHandler,
  SponsorshipFixture,
} from './sponsorship-fixture.js'

const OBJECT_ID = 'CD'.repeat(32)

/**
 * A handler answering each request kind from a table, and nothing else.
 *
 * @param answers - The answer for each kind of request.
 * @param answers.budget - The `Sponsorship` entry.
 * @param answers.accountRoot - The `AccountRoot` entry.
 * @param answers.entry - Any other entry, by index.
 * @param answers.accountInfo - The `account_info` data.
 * @param answers.objects - The `account_objects` page.
 * @returns The handler.
 */
function answering(answers: {
  budget?: Record<string, unknown>
  accountRoot?: Record<string, unknown>
  entry?: Record<string, unknown>
  accountInfo?: Record<string, unknown>
  objects?: ReadonlyArray<Record<string, unknown>>
}): RequestHandler {
  return (request: LedgerRequest): LedgerAnswer => {
    if (request.command === 'server_info') {
      return {
        result: {
          info: {
            validated_ledger: { reserve_base_xrp: 1, reserve_inc_xrp: 0.2 },
          },
        },
      }
    }
    if (request.command === 'account_info' && answers.accountInfo) {
      return { result: { account_data: answers.accountInfo } }
    }
    if (request.command === 'account_objects' && answers.objects) {
      return { result: { account_objects: answers.objects } }
    }
    if (request.command !== 'ledger_entry') {
      return undefined
    }
    let node = answers.entry
    if ('sponsorship' in request) {
      node = answers.budget
    } else if ('account_root' in request) {
      node = answers.accountRoot
    }
    return node === undefined ? undefined : { result: { node } }
  }
}

describe('Sponsorship budgets', () => {
  it('create funds a budget and names it', async () => {
    let created = false
    const { client, wallets, submitted } = await sponsorshipClient({
      handler(request) {
        if (!created) {
          return undefined
        }
        return withBudget(budgetEntry())(request)
      },
    })
    const sponsee = Wallet.generate().classicAddress
    const pending = client.sponsorship.create({
      sponsee,
      feeBudget: '1.5',
      maxFeeDrops: '200',
      reserveCount: 3,
      requireSignForReserve: true,
      requireSignForFee: false,
    })
    // The budget appears once the write lands.
    created = true
    const result = await pending
    expect(submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipSet',
      Account: wallets[0].classicAddress,
      Sponsee: sponsee,
      FeeAmountDelta: '1500000',
      MaxFee: '200',
      RemainingOwnerCountDelta: 3,
      Flags: SponsorshipSetFlags.tfSponsorshipSetRequireSignForReserve,
    })
    expect(result.intent.sponsorshipID).toBe('AB'.repeat(32))
  })

  it('create refuses an empty budget, a negative one, and a pair that has one', async () => {
    const sponsee = Wallet.generate().classicAddress
    const none = await sponsorshipClient()
    await expect(none.client.sponsorship.create({ sponsee })).rejects.toThrow(
      /feeBudget`, a `reserveCount`, or both/u,
    )
    await expect(
      none.client.sponsorship.create({ sponsee, feeBudget: '-1' }),
    ).rejects.toThrow(/positive/u)
    const existing = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    await expect(
      existing.client.sponsorship.create({ sponsee, reserveCount: 1 }),
    ).rejects.toThrow(/sponsorship.update/u)
  })

  it('update sends signed deltas and set/clear flags, and needs a change', async () => {
    const { client, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    const sponsee = Wallet.generate().classicAddress
    await client.sponsorship.update({
      sponsee,
      feeBudgetDelta: '-0.25',
      reserveCountDelta: -2,
      maxFeeDrops: '0',
      requireSignForFee: true,
      requireSignForReserve: false,
    })
    expect(submitted[0]).toMatchObject({
      FeeAmountDelta: '-250000',
      RemainingOwnerCountDelta: -2,
      MaxFee: '0',
      Flags:
        SponsorshipSetFlags.tfSponsorshipSetRequireSignForFee +
        SponsorshipSetFlags.tfSponsorshipClearRequireSignForReserve,
    })
    await expect(client.sponsorship.update({ sponsee })).rejects.toThrow(
      /at least one change/u,
    )
  })

  it('update points at create when there is no budget', async () => {
    const { client } = await sponsorshipClient()
    await expect(
      client.sponsorship.update({
        sponsee: Wallet.generate().classicAddress,
        reserveCountDelta: 1,
      }),
    ).rejects.toThrow(/sponsorship.create/u)
  })

  it('delete names the other side by role', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    const other = Wallet.generate().classicAddress
    await client.sponsorship.delete({ sponsee: other })
    await client.sponsorship.delete({ sponsor: other })
    expect(submitted[0]).toMatchObject({
      Account: wallets[0].classicAddress,
      Sponsee: other,
      Flags: SponsorshipSetFlags.tfDeleteObject,
    })
    expect(submitted[1]).toMatchObject({
      CounterpartySponsor: other,
      Flags: SponsorshipSetFlags.tfDeleteObject,
    })
    await expect(client.sponsorship.delete({})).rejects.toBeInstanceOf(
      IntentValidationError,
    )
  })

  it('retrieve and list shape the budget', async () => {
    const sponsee = Wallet.generate().classicAddress
    const owner = Wallet.generate().classicAddress
    const entry = budgetEntry({
      Owner: owner,
      Sponsee: sponsee,
      MaxFee: '500',
      Flags: 0x00020000,
    })
    const { client } = await sponsorshipClient({
      handler: answering({
        budget: entry,
        objects: [entry, budgetEntry({ Owner: sponsee, Sponsee: owner })],
      }),
    })
    const { data } = await client.sponsorship.retrieve({
      sponsee,
      sponsor: owner,
    })
    expect(data).toStrictEqual({
      sponsorshipID: 'AB'.repeat(32),
      sponsor: owner,
      sponsee,
      feeBudget: '1',
      maxFeeDrops: '500',
      reserveCount: 5,
      requireSignForFee: false,
      requireSignForReserve: true,
    })
    const asSponsor = await client.sponsorship.list({ account: owner })
    expect(asSponsor.data.map((budget) => budget.sponsee)).toStrictEqual([
      sponsee,
    ])
    const asSponsee = await client.sponsorship.list({
      account: owner,
      role: 'sponsee',
    })
    expect(asSponsee.data.map((budget) => budget.sponsor)).toStrictEqual([
      sponsee,
    ])
  })
})

describe('Sponsorship.transfer and end', () => {
  it('transfer creates an entry sponsorship from a budget', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry(),
        entry: { LedgerEntryType: 'MPToken', Account: 'rOwner' },
      }),
    })
    await client.sponsorship.transfer({
      sponsor: wallets[1].classicAddress,
      objectID: OBJECT_ID,
    })
    expect(submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipTransfer',
      ObjectID: OBJECT_ID,
      Flags: SponsorshipTransferFlags.tfSponsorshipCreate,
      Sponsor: wallets[1].classicAddress,
      SponsorFlags: 2,
    })
    expect(submitted[0].SponsorSignature).toBeUndefined()
  })

  it('transfer of an account always has the sponsor co-sign, and reassigns', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry(),
        accountRoot: { LedgerEntryType: 'AccountRoot', Sponsor: 'rOld' },
      }),
    })
    await client.sponsorship.transfer({ sponsor: wallets[1].classicAddress })
    expect(submitted[0].Flags).toBe(
      SponsorshipTransferFlags.tfSponsorshipReassign,
    )
    expect(submitted[0].SponsorSignature).toBeDefined()
  })

  it('transfer of an account draws on no reserve allowance', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        // The new sponsor funded fees only: no allowance at all.
        budget: budgetEntry({ RemainingOwnerCount: undefined }),
        accountRoot: { LedgerEntryType: 'AccountRoot' },
      }),
    })
    await client.sponsorship.transfer({ sponsor: wallets[1].classicAddress })
    expect(submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipTransfer',
      Flags: SponsorshipTransferFlags.tfSponsorshipCreate,
      SponsorFlags: 2,
    })
    expect(submitted[0].SponsorSignature).toBeDefined()
  })

  it('transfer of an entry needs the allowance, and offers no way round it', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry({
          Owner: 'rSponsor',
          Sponsee: 'rOwner',
          RemainingOwnerCount: 0,
        }),
        entry: { LedgerEntryType: 'MPToken', Account: 'rOwner' },
      }),
    })
    await expect(
      client.sponsorship.transfer({
        sponsor: wallets[1].classicAddress,
        objectID: OBJECT_ID,
      }),
    ).rejects.toThrow(
      new IntentValidationError(
        'The sponsorship budget rSponsor → rOwner has no reserve allowance ' +
          'left, and an existing budget always holds the reserve. Add to it ' +
          'with `sponsorship.update({ reserveCountDelta })`.',
      ),
    )
    expect(submitted).toHaveLength(0)
  })

  it('transfer has the new sponsor pay the fee too when asked', async () => {
    const cosigned = await sponsorshipClient({
      handler: answering({ accountRoot: { LedgerEntryType: 'AccountRoot' } }),
    })
    const moved = await cosigned.client.sponsorship.transfer({
      sponsor: cosigned.wallets[1].classicAddress,
      sponsorPaysFee: true,
    })
    expect(cosigned.submitted[0].SponsorFlags).toBe(3)
    expect(cosigned.submitted[0].SponsorSignature).toBeDefined()
    expect(moved.sponsorship).toMatchObject({
      feePaid: true,
      reserveCovered: true,
    })

    const budgeted = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry(),
        entry: { LedgerEntryType: 'MPToken', Account: 'rOwner' },
      }),
    })
    await budgeted.client.sponsorship.transfer({
      sponsor: budgeted.wallets[1].classicAddress,
      objectID: OBJECT_ID,
      sponsorPaysFee: true,
    })
    expect(budgeted.submitted[0].SponsorFlags).toBe(3)
    expect(budgeted.submitted[0].SponsorSignature).toBeUndefined()
  })

  it('transfer names its own option when the budget cannot pay the fee', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry({ FeeAmount: undefined }),
        accountRoot: { LedgerEntryType: 'AccountRoot' },
      }),
    })
    await expect(
      client.sponsorship.transfer({
        sponsor: wallets[1].classicAddress,
        sponsorPaysFee: true,
      }),
    ).rejects.toThrow(/or leave `sponsorPaysFee` unset\./u)
    expect(submitted).toHaveLength(0)
  })

  it('transfer refuses a sponsor that already holds it, or cannot co-sign', async () => {
    const { client, wallets } = await sponsorshipClient({
      handler: answering({
        accountRoot: {
          LedgerEntryType: 'AccountRoot',
          Sponsor: Wallet.generate().classicAddress,
        },
      }),
    })
    await expect(
      client.sponsorship.transfer({
        sponsor: Wallet.generate().classicAddress,
      }),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    const held = await sponsorshipClient({
      handler: answering({
        accountRoot: { LedgerEntryType: 'AccountRoot', Sponsor: 'rSame' },
      }),
    })
    await expect(
      held.client.sponsorship.transfer({ sponsor: 'rSame' }),
    ).rejects.toThrow(/already holds/u)
    expect(wallets).toHaveLength(2)
  })

  it('end by the sponsor names the sponsee and checks it can carry the reserve', async () => {
    const sponsee = Wallet.generate().classicAddress
    const fixture = await sponsorshipClient({
      handler: (request): LedgerAnswer =>
        answering({
          accountRoot: {
            LedgerEntryType: 'AccountRoot',
            Sponsor: fixture.wallets[0].classicAddress,
          },
          accountInfo: {
            Account: sponsee,
            Balance: '5000000',
            Sequence: 1,
            OwnerCount: 0,
            Sponsor: fixture.wallets[0].classicAddress,
          },
        })(request),
    })
    await fixture.client.sponsorship.end({ sponsee })
    expect(fixture.submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipTransfer',
      Flags: SponsorshipTransferFlags.tfSponsorshipEnd,
      Sponsee: sponsee,
    })
    expect(fixture.submitted[0].Sponsor).toBeUndefined()
  })

  it('end refuses when the sponsee would fall below its reserve', async () => {
    const sponsee = Wallet.generate().classicAddress
    const fixture = await sponsorshipClient({
      handler: (request): LedgerAnswer =>
        answering({
          accountRoot: {
            LedgerEntryType: 'AccountRoot',
            Sponsor: fixture.wallets[0].classicAddress,
          },
          accountInfo: {
            Account: sponsee,
            Balance: '1',
            Sequence: 1,
            OwnerCount: 0,
            Sponsor: fixture.wallets[0].classicAddress,
          },
        })(request),
    })
    await expect(fixture.client.sponsorship.end({ sponsee })).rejects.toThrow(
      /holds 0.000001 XRP but would need 1 XRP to carry this reserve itself\. Send it 0.999999 XRP first, or pass `fundShortfall: true`.*not returned/u,
    )
    expect(fixture.submitted).toHaveLength(0)
  })

  it('end pays the shortfall and ends in one Batch when asked', async () => {
    const sponsee = Wallet.generate().classicAddress
    const fixture = await sponsorshipClient({
      handler(request): LedgerAnswer {
        if (request.command === 'tx') {
          return {
            result: {
              validated: true,
              meta: { TransactionResult: 'tesSUCCESS' },
            },
          }
        }
        return answering({
          accountRoot: {
            LedgerEntryType: 'AccountRoot',
            Sponsor: fixture.wallets[0].classicAddress,
          },
          accountInfo: {
            Account: sponsee,
            Balance: '1',
            Sequence: 1,
            OwnerCount: 0,
            Sponsor: fixture.wallets[0].classicAddress,
          },
        })(request)
      },
    })
    const sponsor = fixture.wallets[0].classicAddress

    const result = await fixture.client.sponsorship.end({
      sponsee,
      fundShortfall: true,
    })

    expect(fixture.submitted).toHaveLength(1)
    const [batch] = fixture.submitted
    expect(batch).toMatchObject({
      TransactionType: 'Batch',
      Account: sponsor,
      Flags: BatchFlags.tfAllOrNothing,
    })
    expect(batch.BatchSigners).toBeUndefined()
    const inners = (
      batch.RawTransactions as Array<{
        RawTransaction: Record<string, unknown>
      }>
    ).map((raw) => raw.RawTransaction)
    expect(inners[0]).toMatchObject({
      TransactionType: 'Payment',
      Account: sponsor,
      Destination: sponsee,
      Amount: '999999',
    })
    expect(inners[1]).toMatchObject({
      TransactionType: 'SponsorshipTransfer',
      Account: sponsor,
      Sponsee: sponsee,
      Flags:
        SponsorshipTransferFlags.tfSponsorshipEnd + GlobalFlags.tfInnerBatchTxn,
    })
    expect(result.intent).toStrictEqual({
      objectID: undefined,
      sponsee,
      funded: '0.999999',
    })
  })

  it('end with fundShortfall sends nothing extra when the owner can carry the reserve', async () => {
    const sponsee = Wallet.generate().classicAddress
    const fixture = await sponsorshipClient({
      handler: (request): LedgerAnswer =>
        answering({
          accountRoot: {
            LedgerEntryType: 'AccountRoot',
            Sponsor: fixture.wallets[0].classicAddress,
          },
          accountInfo: {
            Account: sponsee,
            Balance: '5000000',
            Sequence: 1,
            OwnerCount: 0,
            Sponsor: fixture.wallets[0].classicAddress,
          },
        })(request),
    })

    const result = await fixture.client.sponsorship.end({
      sponsee,
      fundShortfall: true,
    })

    expect(fixture.submitted).toHaveLength(1)
    expect(fixture.submitted[0].TransactionType).toBe('SponsorshipTransfer')
    expect(result.intent.funded).toBeUndefined()
  })

  it('end refuses fundShortfall from the sponsee', async () => {
    const { client, submitted } = await sponsorshipClient()

    await expect(
      client.sponsorship.end({ fundShortfall: true }),
    ).rejects.toThrow(/`fundShortfall` is for a sponsor/u)
    expect(submitted).toHaveLength(0)
  })

  it('end refuses what the caller does not sponsor', async () => {
    const { client } = await sponsorshipClient({
      handler: answering({
        accountRoot: {
          LedgerEntryType: 'AccountRoot',
          Sponsor: 'rSomeoneElse',
        },
      }),
    })
    await expect(
      client.sponsorship.end({ sponsee: Wallet.generate().classicAddress }),
    ).rejects.toThrow(/is not sponsored by/u)
  })
})

describe('funding a shortfall from a custodian account', () => {
  it('is refused before anything is sent: its Batch cannot carry the end', async () => {
    const sponsee = Wallet.generate().classicAddress
    const address = Wallet.generate().classicAddress
    const account = {
      address,
      signer: { kind: 'ripple-custody' },
    } as unknown as Account
    const host = {} as unknown as SubmissionHost

    await expect(
      endFunded(host, {
        account,
        transaction: buildEnd(address, { sponsee }),
        intent: { objectID: undefined, sponsee },
        shortfall: { held: '0.5', needed: '1', drops: '500000' },
        options: {},
      }),
    ).rejects.toThrow(
      new SignerCapabilityError(
        `\`fundShortfall\` sends ${sponsee} 0.5 XRP and ends the sponsorship ` +
          'in one Batch, which a Batch from a ripple-custody account cannot ' +
          'carry (it has no Batch operation for SponsorshipTransfer). Send ' +
          `${sponsee} 0.5 XRP, then end the sponsorship.`,
      ),
    )
  })
})

describe('Sponsorship.end with fundShortfall', () => {
  /**
   * A client whose first account sponsors `owner`, which is short of its
   * reserve: its account, or (with `objectID`) an MPToken it owns.
   *
   * @param options - What to answer.
   * @param options.owner - The sponsored account.
   * @param options.objectID - The sponsored entry, if not the account.
   * @param options.innerResult - Each inner transaction's result.
   * @param options.extraSigners - Other signers to hold.
   * @returns The fixture.
   */
  async function shortWorld(options: {
    owner: string
    objectID?: string
    innerResult?: string
    extraSigners?: readonly Custodian[]
  }): Promise<SponsorshipFixture> {
    // Set once the fixture's wallets exist; read only when a request comes.
    const ref = { sponsor: '' }
    const sponsor = (): string => ref.sponsor
    const ofEntry = options.objectID !== undefined
    const fixture: SponsorshipFixture = await sponsorshipClient({
      extraSigners: options.extraSigners,
      handler(request): LedgerAnswer {
        if (request.command === 'tx') {
          return {
            result: {
              validated: true,
              meta: { TransactionResult: options.innerResult ?? 'tesSUCCESS' },
            },
          }
        }
        return answering({
          accountRoot: { LedgerEntryType: 'AccountRoot', Sponsor: sponsor() },
          entry: {
            LedgerEntryType: 'MPToken',
            Account: options.owner,
            Sponsor: sponsor(),
          },
          accountInfo: {
            Account: options.owner,
            Balance: ofEntry ? '1000000' : '1',
            Sequence: 1,
            OwnerCount: ofEntry ? 1 : 0,
            ...(ofEntry ? {} : { Sponsor: sponsor() }),
          },
        })(request)
      },
    })
    ref.sponsor =
      options.extraSigners?.[0]?.primary.address ??
      fixture.wallets[0].classicAddress
    return fixture
  }

  /**
   * The inner transactions of the Batch a fixture submitted last.
   *
   * @param fixture - The fixture.
   * @returns The inner transactions.
   */
  function innersOf(
    fixture: SponsorshipFixture,
  ): Array<Record<string, unknown>> {
    const batch = fixture.submitted.at(-1) as {
      RawTransactions: Array<{ RawTransaction: Record<string, unknown> }>
    }
    return batch.RawTransactions.map((raw) => raw.RawTransaction)
  }

  it('pays an entry’s owner reserve, not a base reserve', async () => {
    const owner = Wallet.generate().classicAddress
    const fixture = await shortWorld({ owner, objectID: OBJECT_ID })

    const result = await fixture.client.sponsorship.end({
      sponsee: owner,
      objectID: OBJECT_ID,
      fundShortfall: true,
    })

    // Holds 1, carries 1 + 0.2 already, needs 0.2 more: short 0.4.
    const [payment, end] = innersOf(fixture)
    expect(payment).toMatchObject({ Destination: owner, Amount: '400000' })
    expect(end).toMatchObject({ ObjectID: OBJECT_ID, Sponsee: owner })
    expect(result.intent.funded).toBe('0.4')
  })

  it('throws BatchFailedError when the Batch lands but does not apply', async () => {
    const owner = Wallet.generate().classicAddress
    const fixture = await shortWorld({
      owner,
      innerResult: 'tecNO_PERMISSION',
    })

    await expect(
      fixture.client.sponsorship.end({ sponsee: owner, fundShortfall: true }),
    ).rejects.toBeInstanceOf(BatchFailedError)
  })

  it('passes its options to the Batch: a local signer refuses a fee override', async () => {
    const owner = Wallet.generate().classicAddress
    const fixture = await shortWorld({ owner })

    await expect(
      fixture.client.sponsorship.end(
        { sponsee: owner, fundShortfall: true },
        { fee: { maxFeeDrops: '100' } },
      ),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    expect(fixture.submitted).toHaveLength(0)
  })

  it('keeps the idempotency key on the result', async () => {
    const owner = Wallet.generate().classicAddress
    const fixture = await shortWorld({ owner })

    const result = await fixture.client.sponsorship.end(
      { sponsee: owner, fundShortfall: true },
      { idempotencyKey: 'end-1' },
    )

    expect(result.idempotencyKey).toBe('end-1')
  })

  it('works for a sponsor on an external (KMS/HSM) signer', async () => {
    const owner = Wallet.generate().classicAddress
    const external = await ExternalSigner.create({ signer: secp256k1Port() })
    const fixture = await shortWorld({ owner, extraSigners: [external] })

    const result = await fixture.client.sponsorship.end(
      { sponsee: owner, fundShortfall: true },
      { from: external.primary.address },
    )

    expect(fixture.submitted.at(-1)).toMatchObject({
      TransactionType: 'Batch',
      Account: external.primary.address,
    })
    expect(result.intent.funded).toBe('0.999999')
  })
})

/**
 * An external signer over a fresh in-process secp256k1 key.
 *
 * @returns The port.
 */
function secp256k1Port(): ExternalSignerPort {
  const privateKey = secp256k1.utils.randomPrivateKey()
  const publicKeyHex = Buffer.from(secp256k1.getPublicKey(privateKey, true))
    .toString('hex')
    .toUpperCase()
  return {
    algorithm: 'secp256k1',
    publicKey: async (): Promise<string> => publicKeyHex,
    async signDigest(digest: Uint8Array): Promise<EcdsaSignature> {
      const signature = secp256k1.sign(digest, privateKey)
      return { r: signature.r, s: signature.s }
    },
  }
}
