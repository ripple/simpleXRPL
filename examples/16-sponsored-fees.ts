/**
 * Sponsored fees and reserves (XLS-68): one account, the sponsor, pays another
 * account's transaction fees and carries the reserve of the objects it owns.
 *
 * Every write method takes a `sponsor` option. The sponsor authorizes a write
 * either from a budget it funded for the sponsee ahead of time, or by
 * co-signing it; the SDK works out which, and adds the co-signature itself
 * when both accounts are on local or external signers of this client.
 *
 * This needs a network with the Sponsor amendment, such as Devnet.
 */
import { LocalSigner, SimpleXRPL } from 'simplexrpl'

// `XRPL_OPERATOR_SEED` and `XRPL_CUSTOMER_SEED`: two funded Devnet accounts.
// The first seed found is the primary account, here the sponsor.
const client = await SimpleXRPL.init({
  xrpldUrl: 'wss://s.devnet.rippletest.net:51233',
  signers: [LocalSigner.fromEnv()],
})
const [operator, customer] = await client.signers[0].listAccounts()
const sponsor = { account: operator.address }

const issued = await client.token.issue({
  assetScale: 2,
  metadata: {
    ticker: 'TBILL',
    name: 'Acme T-Bill',
    icon: 'https://acme.example/tbill.png',
    asset_class: 'rwa',
    asset_subclass: 'treasury',
    issuer_name: 'Acme Capital',
  },
})
const { mptIssuanceId } = issued.intent

// --- A co-signed write ------------------------------------------------------
// With no budget, the sponsor signs the transaction as well. Opting in to a
// token creates an object, so the sponsor pays the fee and holds its reserve.
const optedIn = await client.token.authorize(
  { mptIssuanceId },
  { from: customer.address, sponsor },
)
// Who paid, what for, and how the sponsor authorized it.
console.log('sponsored:', optedIn.sponsorship)
// { sponsor: 'r…', feePaid: true, reserveCovered: true, source: 'cosigned' }

// --- A budget ---------------------------------------------------------------
// The sponsor funds a budget once; the customer's sponsored writes then draw
// on it with no further signature. This is also how an account held by a
// custodian sponsors, or is sponsored: custodians do not co-sign.
await client.sponsorship.create({
  sponsee: customer.address,
  feeBudget: '2', // XRP its fees can draw on
  maxFeeDrops: '1000', // the most one transaction may take
  reserveCount: 3, // objects whose reserve the sponsor holds
})

// A write that creates nothing draws on the fee budget only.
const settings = await client.account.set(
  { requireDest: true },
  { from: customer.address, sponsor },
)
console.log('from the budget:', settings.sponsorship?.source) // 'pool'

// Once a budget exists it always governs: a write it cannot cover (no fee
// budget or reserve allowance left, or a fee above the cap) throws an
// `IntentValidationError` before anything is sent, saying what to top up.
const budget = await client.sponsorship.retrieve({ sponsee: customer.address })
console.log('left:', budget.data?.feeBudget, 'XRP,', budget.data?.reserveCount)

// --- Reading sponsorship back -----------------------------------------------
// What others sponsor for an account, and how its reserve splits.
const sponsored = await client.account.listSponsored({
  account: customer.address,
})
for (const entry of sponsored.data) {
  console.log(entry.type, entry.index, 'sponsored by', entry.sponsor)
}
const account = await client.account.retrieve({ account: operator.address })
console.log('sponsoring', account.data.sponsoringOwnerCount, 'objects')

// --- An account on the sponsor's reserve ------------------------------------
// The operator keeps the new account's base reserve instead of sending it:
// the account is created holding one drop.
const created = client.account.create()
await client.account.activate({ destination: created.address, sponsored: true })

// Ending a sponsorship hands the reserve back to the owner, which must hold
// enough XRP to carry it. A sponsor can pay the difference and end in one
// all-or-nothing transaction; it does not get that XRP back.
const ended = await client.sponsorship.end({
  sponsee: created.address,
  fundShortfall: true,
})
console.log('paid to end it:', ended.intent.funded, 'XRP')

// --- Tidying up -------------------------------------------------------------
// Deleting a budget returns the unspent fee budget to the sponsor. Either
// side can delete it.
await client.sponsorship.delete({ sponsee: customer.address })

await client.disconnect()
