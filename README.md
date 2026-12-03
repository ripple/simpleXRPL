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

The SDK ships six business-intent verticals — `xrp`, `iou`, `token`,
`credential`, `domain`, and `account` — behind a single `SimpleXRPL.init(...)`
entry point. `client.batch` submits operations from any of them as one
transaction.

> **Status:** pre-1.0 and under active development. The public API may still
> change between releases.

## Requirements

- Node.js >= 20.19 (`.nvmrc` pins the dev version to 22)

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
