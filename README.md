# simpleXRPL

A high-level TypeScript SDK for the XRP Ledger, scoped to the institutional /
Web2 audience. simpleXRPL collapses the distance between a business intent
(_"transfer this token"_, _"freeze that holder"_, _"issue this credential"_) and
the XRPL transactions that realize it — without forcing the caller to learn
transactor-specific details, flag combinations, or signing-backend differences.

Writes dispatch to one of four signing backends behind a single `Custodian`
abstraction: **local** (`xrpl` wallets), **Ripple Custody**, **Palisade**, and
**external signers** — keys held in a KMS or HSM that never leave the secure
boundary (a built-in AWS KMS adapter ships at `simplexrpl/aws-kms`; other devices
implement the same `ExternalSigner` seam). Reads go straight through `xrpl`.

The SDK ships seven business-intent verticals — `xrp`, `iou`, `token`,
`credential`, `domain`, `account`, and `sponsorship` — behind a single
`SimpleXRPL.init(...)` entry point. `client.batch` submits operations from any
of them as one transaction.

> **Status:** pre-1.0 and under active development. The public API may still
> change between releases.

## Requirements

- Node.js >= 22.12 (`.nvmrc` pins the dev version to 22)

simpleXRPL is **Node-targeted** and not intended to run in the browser. For
browser-based reads or local signing, use the [`xrpl`](https://www.npmjs.com/package/xrpl)
package directly.

## Installation

```bash
npm install simplexrpl
```

## Quick start

```ts
import { SimpleXRPL, LocalSigner } from 'simplexrpl'

// Bind one or more signing backends and connect to a network.
const client = await SimpleXRPL.init({
  xrpldUrl: 'wss://s.altnet.rippletest.net:51233',
  signers: [LocalSigner.fromEnv()],
})

// Each vertical exposes business-intent operations; the SDK builds, signs, and
// submits the underlying XRPL transaction for you.
await client.xrp.transfer({ to: 'rDestination...', amount: '10' })
```

See the [API reference](./docs/api-md/README.md) for every vertical, method, and
type, and [`examples/`](./examples) for runnable, type-checked samples. Writes
dispatch to whichever signing backend owns the account — local, Ripple Custody,
Palisade, or an external signer — with no change to the call.

## Batch: several operations in one transaction

`client.batch.submit` sends several operations to the ledger as a single
[Batch](https://github.com/XRPLF/XRPL-Standards/tree/master/XLS-0056-batch)
transaction. The callback receives a builder with the same write methods as the
verticals; each one queues its transaction instead of submitting it.

```ts
const result = await client.batch.submit('allOrNothing', (op) => [
  op.xrp.transfer({ to: 'rSupplier...', amount: '25' }),
  op.token.transfer({ to: 'rCustomer...', amount: units }),
])

result.intent.status // 'success' | 'partial'
result.intent.steps // one per operation: hash, result, applied
```

- **Mode** (required) decides what happens when an operation fails:
  `allOrNothing`, `onlyOne`, `untilFailure` or `independent`.
- **Limits:** 2 to 8 operations, each a method that builds exactly one
  transaction. Multi-step methods such as `iou.issue` can't be batched.
- **Several accounts:** an operation acts as the Batch's `from` account unless it
  sets its own `from`. Every other account co-signs, and the `from` account pays
  the whole fee.
- **Outcome:** the outer Batch transaction succeeds even when inner operations
  fail, so read `intent.status` and `intent.steps`. If no operation succeeds,
  `submit` throws `BatchFailedError`.
- **If the results can't be read back:** `submit` throws
  `BatchOutcomeUnknownError`. The Batch is already on the ledger, so don't send
  it again; read it with `batch.retrieve`, or check the `innerHashes` the error
  carries.
- **Checks run against the ledger as it is now.** A method's own pre-checks
  don't see what an earlier operation in the same Batch will change. For
  example, `token.destroy` is refused while tokens are outstanding, even if an
  earlier operation claws them back.
- **Signers:** accounts held by a local or external (KMS/HSM) signer. A Ripple
  Custody account can submit a Batch on an instance that has the Batch
  operation, and can co-sign one on any instance with `allowRawSigning` (see
  [Batch in the Custody guide](./docs/ripple-custody.md#batch)). Palisade
  accounts can't submit or co-sign a Batch yet.

### Reading a Batch back

Two reads fetch Batches from the ledger. Neither needs a signer, and the Batch
doesn't have to come from this client.

```ts
const { data } = await client.batch.retrieve({ hash })

data?.outer // hash, account, mode, result, ledgerIndex
data?.status // 'success' | 'partial' | 'failed'
data?.inner // one per inner transaction: hash, result, applied

const recent = await client.account.listBatches({ limit: 5 })

recent.data // newest first: hash, mode, result, ledgerIndex, innerCount
recent.cursor // set when older history remains; pass it back to continue
```

- **`batch.retrieve`** reports every inner transaction, including the ones the
  mode left out. Those aren't on the ledger at all; they're listed with the
  result `notApplied`. `data` is `undefined` if the server has no validated
  transaction with that hash, and a hash that names another kind of
  transaction throws.
- **`account.listBatches`** lists the Batches an account submitted (default:
  the primary account, 20 Batches). The ledger can't filter an account's
  history by transaction type, so the SDK reads the account's transactions,
  newest first, and keeps the Batches. It reads until it has `limit` Batches or
  reaches the oldest transaction the server holds for the account, so a call
  takes longer on an account that has done a lot since its last Batches.
- **Paging:** `cursor` is optional. When a call stops at `limit` with history
  left, the result has `hasMore: true` and a `cursor`; pass it back for the
  same account to read the Batches that come next:

  ```ts
  let page = await client.account.listBatches()
  const all = [...page.data]
  while (page.cursor !== undefined) {
    page = await client.account.listBatches({ cursor: page.cursor })
    all.push(...page.data)
  }
  ```

- **Servers with partial history:** both reads see only what the server
  holds. On a server that keeps only part of the ledger history, an older
  Batch reads as `data: undefined`, `hasMore: false` means the end of what the
  server holds, and a cursor into a ledger it has dropped is refused. Use a
  full-history server to read an account's whole history.

See [`examples/14-batch.ts`](./examples/14-batch.ts).

## Confidential MPT balances

A token issued with `allowConfidentialBalance` lets holders keep part of their
balance as a
[confidential balance](https://github.com/XRPLF/XRPL-Standards/tree/master/XLS-0096-confidential-mpt):
the amounts are stored encrypted on the ledger. Who pays whom stays visible;
how much does not. The ledger needs the ConfidentialTransfer amendment, which
is enabled on Devnet and not yet on Testnet or Mainnet.

```ts
// A confidential key per account, separate from its signing key.
await client.account.createConfidentialKey() // the issuer (primary account)
await client.account.createConfidentialKey({ account: alice })
await client.account.createConfidentialKey({ account: bob })

const issued = await client.token.issue({
  metadata,
  allowConfidentialBalance: true,
})
const asset = mpt(issued.intent.mptIssuanceId, 0)
// ...authorize the holders and send alice a public balance as usual, then:

await client.token.convertToConfidential(
  { amount: { asset, value: '600' } },
  { from: alice },
)
// '0' only registers bob's key, which is what lets him receive.
await client.token.convertToConfidential(
  { amount: { asset, value: '0' } },
  { from: bob },
)
await client.token.confidentialTransfer(
  { to: bob, amount: { asset, value: '250' } },
  { from: alice },
)
const { data } = await client.token.retrieveConfidentialBalance({
  mptIssuanceId: issued.intent.mptIssuanceId,
  holder: bob,
})
```

| Method                              | What it does                                                               |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `account.createConfidentialKey`     | Creates an account's confidential key, on this client or in Ripple Custody |
| `account.bindConfidentialKey`       | Binds a stored key (same as `confidentialKeys` at init)                    |
| `token.issue`                       | With `allowConfidentialBalance`: creates the token and registers its keys  |
| `token.enableConfidential`          | Registers the keys on an existing token, turning the feature on if needed  |
| `token.convertToConfidential`       | Moves public balance into the account's confidential balance               |
| `token.confidentialTransfer`        | Sends a hidden amount to another holder                                    |
| `token.mergeInbox`                  | Folds received funds into the spendable balance                            |
| `token.convertToPublic`             | Moves confidential balance back to the public balance                      |
| `token.confidentialClawback`        | As the issuer, burns a holder's whole confidential balance                 |
| `token.retrieveConfidentialBalance` | Reads a balance and decrypts what the keys bound on this client can see    |

- **Signers:** these run for accounts signed locally, by an external signer
  (KMS/HSM), or by Ripple Custody on a pre-release build that has the
  confidential operations (see
  [Ripple Custody](./docs/ripple-custody.md#confidential-mpt-balances)). On a
  Palisade account they throw `SignerCapabilityError`.
- **Confidential keys:** for a local or external signer the SDK holds the key
  in this process. `createConfidentialKey` returns a `seed`: store it like any
  other secret and pass it back at the next start (`confidentialKeys` at init,
  or `bindConfidentialKey`). It is the only thing that can spend or read the
  account's confidential balance, and a key registered on the ledger cannot be
  replaced. For a Ripple Custody account, Custody creates and keeps the key
  and builds every proof itself: `createConfidentialKey` returns no `seed`,
  and `bindConfidentialKey` is refused.
- **Issuers and auditors:** the issuer's key defaults to the one bound to the
  issuer account. Pass `auditorEncryptionKey` to `issue` to let a third party
  read every holder's total; it can't be added afterwards. An issuer can't hold
  a confidential balance of its own token.
- **Inbox:** received funds, conversions included, land in an inbox and can't
  be spent until merged. `confidentialTransfer` and `convertToPublic` merge
  first when the inbox holds anything (`mergeFirst: false` turns that off) and
  report the merge in `intent.mergeTxHash`.
- **Several transactions:** `issue` (create, then keys), a merge before a
  spend, and the lock before a clawback are separate transactions. If a later
  one fails, the call throws `MultiStepFailureError` with the ones already on
  the ledger in `committed`. After a failed `issue`, finish with
  `enableConfidential` instead of issuing again.
- **Clawback:** `confidentialClawback` always takes the whole confidential
  balance and leaves the public balance alone. By default it locks the holder
  first so the balance can't change while it is read; the holder stays locked
  until `token.unlock`.
- **Reading balances:** amounts are in base units. The holder's key reads the
  spendable balance and the inbox; the issuer's or an auditor's key reads only
  the total; with none of them bound, `data.raw` still carries the ciphertexts.
  For a Ripple Custody account, which keeps its key, Custody reports the
  amounts (see the [Custody guide](./docs/ripple-custody.md#confidential-mpt-balances)).
  `token.retrieve` and `token.list` report the public parts
  (`canHoldConfidentialBalance`, `confidentialOutstandingAmount`,
  `hasConfidentialBalance`).
- **Speed:** recovering an amount from its ciphertext is a search over a
  lookup table, and sends, conversions back, clawbacks, and balance reads all
  do it. What it costs depends on the token's total confidential supply in
  base units, across all holders:
  - up to about 16.7 million (2^24), the table builds in a fraction of a
    second and each search takes milliseconds;
  - above that, the first search in a process builds a larger table, which
    takes tens of seconds and about 65 MB of memory. Later searches take
    milliseconds, rising to about a second for amounts near 2^40;
  - a supply above 2^40 can take minutes or longer per search.

  Building a table and searching it are synchronous: nothing else in the
  process runs meanwhile. Prefer a small `assetScale` for tokens that will
  carry large confidential amounts. None of this applies to a Ripple Custody
  account, where Custody does the work.

- **Batch:** every confidential write except `token.issue` can go in
  `batch.submit`, mixed with any other operation, for accounts signed locally
  or by an external signer. Of a Ripple Custody account's confidential
  operations only a transfer can go in a Batch, one a Custody account submits
  (see [the Custody guide](./docs/ripple-custody.md#confidential-mpt-balances)).
  The proofs are built when the Batch is assembled,
  each against the balance the operations before it leave behind, so a merge
  and the send that spends it can land together or not at all:

  ```ts
  await client.batch.submit(
    'allOrNothing',
    (op) => [
      op.token.mergeInbox({ mptIssuanceId }),
      op.token.confidentialTransfer({ to: bob, amount }),
    ],
    { from: alice },
  )
  ```

  Inside a Batch each operation is exactly one transaction: nothing is merged
  or locked automatically, so queue `op.token.mergeInbox` or `op.token.lock`
  ahead of the operation that needs it (`mergeFirst: true` and
  `lockHolderFirst: true` are refused). A holder can register its key
  (`convertToConfidential` with `'0'`) and be paid in the same Batch.

  Some orders leave a balance the SDK can't predict, and are refused before
  anything is signed; split them across two Batches:

  - spending or merging an account's first-ever conversion;
  - sending to an account after it merged its inbox;
  - merging an inbox again after a merge and then a conversion into it;
  - anything but a new conversion for a holder after it was clawed back.

  Each proof assumes the operations before it applied. In a mode other than
  `allOrNothing`, an operation that fails therefore also fails the later
  confidential operations on the same balance. A Batch that a Ripple Custody
  account submits can't carry the confidential operations of an account whose
  key is bound on the client.

See [`examples/15-confidential-mpt.ts`](./examples/15-confidential-mpt.ts).

## Sponsored fees and reserves

On a ledger with the Sponsored Fees and Reserves amendment, one account (the
sponsor) can pay another account's transaction fees, and carry the reserve for
the objects it owns.

Every write method takes a `sponsor` option. The fee is sponsored by default;
the reserve is too, for a write that creates a ledger object:

```ts
await client.token.authorize(
  { mptIssuanceId },
  { from: alice, sponsor: { account: operator } },
)
```

A sponsor authorizes this in one of two ways:

- **A budget.** The sponsor funds a `Sponsorship` object for the sponsee ahead
  of time, and sponsored writes draw on it without the sponsor signing again:

  ```ts
  await client.sponsorship.create({
    sponsee: alice,
    feeBudget: '1', // XRP the sponsee's fees can draw on
    maxFeeDrops: '100', // cap per transaction
    reserveCount: 5, // objects whose reserve the sponsor carries
  })
  ```

  `sponsorship.update`, `delete`, `retrieve`, and `list` manage it. When a
  budget exists it always governs: the SDK checks before sending that it has
  what the write draws on. A budget with no `reserveCount` pays fees only, so
  a write that creates an object is refused unless you pass `reserve: false`
  for the account to hold that reserve itself. The fee is checked against the
  budget's cap too, except where a custodian sets the fee itself.

- **A co-signature.** With no budget, or when the budget was created with
  `requireSignForFee` / `requireSignForReserve`, the sponsor signs each
  transaction too. The SDK adds that signature itself when the sponsee is on a
  local or external signer and the sponsor is one of the client's accounts on
  such a signer. Otherwise the call throws before anything is sent.

The sponsor can also carry an account's base reserve. `account.activate` with
`sponsored: true` creates an account that holds as little as one drop:

```ts
await client.account.activate({ destination: newAddress, sponsored: true })
```

A sponsored write's result says who paid and how, in `result.sponsorship`:
`{ sponsor, feePaid, reserveCovered, source }`, where `source` is `'pool'` for
a budget and `'cosigned'` for a co-signature. `source` says how the sponsor
authorized the write, not where the XRP came from: a budget that requires the
sponsor's signature reports `'cosigned'` and still pays. It is absent on a
write with no sponsor, and on a Batch's result. An asynchronous submission's
handle carries it too.

To move an existing object or account onto a sponsor, its owner calls
`sponsorship.transfer` and names the new sponsor, which authorizes it like any
sponsored write. Moving an account's own base reserve always needs the
sponsor's co-signature. Pass `sponsorPaysFee: true` to have the new sponsor pay
the fee as well, which an account holding no XRP of its own needs.

`sponsorship.end` ends a sponsorship, from either side, and checks first that
the owner can carry the reserve itself. When it can't, the sponsor can pass
`fundShortfall: true` to pay the difference and end the sponsorship in one
all-or-nothing Batch, so the owner can't spend the payment first. The sponsor
doesn't get that XRP back, so it is off by default; without it, the error
states how much the owner is short.

`account.retrieve` reports an account's sponsor and how its reserve splits, and
`account.listSponsored` lists the objects someone else sponsors for it. The
IOU, token, and credential reads give each object's `sponsor` (`null` when its
owner carries the reserve); a trust line also gives `lowSponsor` and
`highSponsor` for its two sides. `account.listSponsoring` lists the other way
round, what an account sponsors. It is experimental: it uses the
`account_sponsoring` method proposed with the amendment, which no server serves
yet, so for now it throws.

Each signer handles sponsored writes differently:

- **Local and external signers** do all of the above.
- **Ripple Custody** works through budgets only: Custody doesn't co-sign. See
  [Sponsorship](./docs/ripple-custody.md#sponsorship) in the Custody guide.
- **Palisade** can't carry a sponsor on its native operations, so a sponsored
  write needs `allowRawSigning`.

The confidential token operations take the `sponsor` option too. A
confidential transaction creates nothing, so the sponsor pays its fee only,
and the fee of any merge or lock the operation runs first.

Inside a Batch the submitter pays every fee, so a batched operation's `sponsor`
covers only the reserve of what it creates (`fee: true` is refused). A sponsor
with a budget draws on it; one without a budget signs the Batch, so it must be
one of the client's accounts. For an all-or-nothing Batch the SDK checks that
each budget covers all the operations that draw on it. A Batch from a Ripple
Custody account takes budget-backed sponsors only, and a confidential operation
in a Batch takes no sponsor.

See [`examples/16-sponsored-fees.ts`](./examples/16-sponsored-fees.ts).

## Native operations and the raw-signing fallback

Each custodian models a subset of XRPL transactors as **native operations**: the
SDK hands the backend a structured, typed operation, and the backend's own
controls — transfer policies, allow-lists, and M-of-N approval rules — can
inspect what they are approving.

For anything outside that subset, the SDK can fall back to **raw signing**: it
builds and validates the transaction locally, then asks the backend to sign an
opaque payload. This is off by default and must be enabled per custodian with
`allowRawSigning: true`.

> [!WARNING]
> On the raw path the custodian cannot inspect what it is signing. Its
> transaction-level policies and approval rules operate on operation semantics,
> and a raw payload has none to read — Ripple Custody types it `Unsafe` for
> exactly this reason, and additionally requires the operator to enable that
> manifest capability server-side. Protocol validation still runs (xrpl's
> `validate()` executes on every path, so malformed transactions are still
> rejected); what you lose is the custodian's ability to reason about intent.
>
> Treat `allowRawSigning` as a deliberate, audited exception rather than a
> default. Where a transactor matters to your controls, prefer a signing backend
> that models it natively.

Which transactors are native differs per backend — see
[`docs/connector-routing.md`](./docs/connector-routing.md) for the current
matrix, and note that a transactor can be native while a specific _field_ on it
is not, in which case that call also takes the raw path.

## Ripple Custody

`RippleCustody` signs and submits through Ripple Custody. Configure it from the
environment and add it to the client's signers:

```ts
import { RippleCustody, SimpleXRPL } from 'simplexrpl'

const custody = await RippleCustody.fromEnv({ primary: 'r...' })
const client = await SimpleXRPL.init({
  xrpldUrl: 'wss://s.altnet.rippletest.net:51233',
  signers: [custody],
})
```

Beyond the verticals, it exposes the whole Custody API, typed from the bundled
spec. The [Ripple Custody guide](./docs/ripple-custody.md) covers:

- [setting up](./docs/ripple-custody.md#setting-up) (environment variables,
  timeouts);
- [calling any Custody endpoint](./docs/ripple-custody.md#calling-the-custody-api),
  and proposing, approving, and rejecting intents;
- [naming an account or endpoint by its Custody id](./docs/ripple-custody.md#accounts-and-endpoints-by-id)
  instead of its address, as in `xrp.transfer({ to: { endpointId }, ... })`;
- [waiting on intents](./docs/ripple-custody.md#waiting-on-intents) and
  [dry runs](./docs/ripple-custody.md#dry-runs);
- [listing and releasing quarantined transfers](./docs/ripple-custody.md#quarantined-transfers);
- [pagination, address lookups, and account keys](./docs/ripple-custody.md#lists-lookups-and-account-keys);
- [creating an API key](./docs/ripple-custody.md#creating-an-api-key), or
  [keeping it in an HSM or KMS](./docs/ripple-custody.md#api-key-in-an-hsm-or-kms);
- [Custody versions](./docs/ripple-custody.md#custody-versions) and
  [errors](./docs/ripple-custody.md#errors).

## Debug logging

To see a custodian's HTTP traffic, pass `debug` to `RippleCustody.create()` /
`fromEnv()` or `PalisadeCustody.create()`. Each request is logged at debug
level with its method, URL, status and duration, plus the request headers and
bodies:

```
Ripple Custody GET https://…/v1/me → 200 (328 ms)
```

`debug: true` logs to `console.debug`. To use your own logger, pass any object
with a `debug(message, fields)` method, such as pino or winston. The `fields`
object carries the details.

```ts
await RippleCustody.fromEnv({ primary: 'r...', debug: logger })
```

Credentials are masked before anything is logged: the `Authorization` header,
access/ID/refresh tokens, and client secrets. Bodies longer than 8 KB are cut.

## Development

Install dependencies with `npm install`.

The package ships a **dual ESM + CJS build** and is type-checked with `tsc`;
tests run on Jest via `ts-jest`.

| Script                     | What it does                                                              |
| -------------------------- | ------------------------------------------------------------------------- |
| `npm run typegen`          | Regenerate committed custodian types from the vendored specs (`openapi/`) |
| `npm run typecheck`        | `tsc --noEmit` over the public surface                                    |
| `npm run build`            | Clean, then emit `dist/esm` + `dist/cjs` and stamp `type` markers         |
| `npm test`                 | Unit tier (offline)                                                       |
| `npm run test:integration` | Live tier (testnet, `--runInBand`)                                        |
| `npm run lint`             | ESLint (type-aware)                                                       |
| `npm run format`           | Prettier write                                                            |
| `npm run docgen`           | TypeDoc reference (HTML) into `docs/api`                                  |
| `npm run docgen:md`        | TypeDoc reference (Markdown) into `docs/api-md`                           |
| `npm run docgen:routing`   | Generate the connector routing table into `docs/connector-routing.md`     |

### Custodian types are generated, not hand-authored

`openapi-typescript` turns the pinned specs in [`openapi/`](./openapi) into
`src/generated/{custody,palisade}.ts`. The compiler then checks each adapter's
mapping against the real contract, so an upstream API change surfaces as a type
error instead of a silent drift. The generated files are **committed** (CI fails
if they drift from the specs); regenerate with `npm run typegen` when bumping a
vendored spec.

## License

ISC
