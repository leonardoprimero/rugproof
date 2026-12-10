# Public sale protocol

## Overview

At launch, the team keeps no free tokens (see [`launch.md`](launch.md)): part
of the supply is locked in the contracts-library linear vesting contract, and
**every other unit goes to one public sale**, a UTxO at the `sale` script.

Anyone can buy from the sale at a fixed price. The ada a buyer pays never
reaches the team directly: each purchase locks it in the same
[contracts-library](https://github.com/input-output-hk/contracts-library)
linear vesting contract, for the team, on a schedule fixed at launch. The team
can neither dump tokens nor take the raise at once.

The sale has no admin path. Its terms (token, price, beneficiary, proceeds
schedule, fee and treasury) are written once by the `launch` policy and never
change; pausing the launchpad stops new launches only, never purchases or
claims.

## Actors

| Actor       | Role                                                                                     |
|-------------|------------------------------------------------------------------------------------------|
| Launcher    | Opens the sale in the launch transaction and chooses the price.                          |
| Buyer       | Anyone. Buys tokens; pays the price into the team's vesting and the fee to the treasury. |
| Beneficiary | The team lock's beneficiary. Claims the proceeds as they vest; closes the sale at the end. |
| Treasury    | Receives the launchpad's fee on each purchase.                                           |

## Assets

- **Sale UTxO**: an output at the `sale` script holding the unsold tokens and
  some ada, with an inline `SaleDatum`.
- **Proceeds locks**: one output per purchase at the contracts-library linear
  vesting script, holding only ada, scheduled for the beneficiary.
- **Fee outputs**: one per purchase at the treasury, tagged with the token's
  policy id.

## Validators

### `sale` (spending validator)

Parameter:

| Parameter      | Meaning                                                         |
|----------------|-----------------------------------------------------------------|
| `vesting_hash` | Script hash of the contracts-library linear vesting validator. |

The `launch` policy is parameterised with the hash of `sale` applied to the
same `vesting_hash`.

Datum (`SaleDatum`, inline, immutable):

| Field            | Meaning                                                                  |
|------------------|--------------------------------------------------------------------------|
| `policy_id`      | Policy id of the token on sale.                                          |
| `asset_name`     | Asset name of the token on sale.                                         |
| `price`          | Lovelace per unit. Positive.                                             |
| `beneficiary`    | Credential (key or script) that receives the proceeds and may close.     |
| `proceeds_start` | When the proceeds start vesting (POSIX ms).                              |
| `proceeds_end`   | When the proceeds have fully vested (POSIX ms).                          |
| `fee_bps`        | Launchpad fee per purchase, in basis points of its cost, paid on top.   |
| `treasury`       | Where the fee goes.                                                      |

Redeemer (`SaleRedeemer`): `Buy { amount }` or `Close`.

#### `Buy { amount }`

Let `cost = amount * price`. A purchase is accepted only if all of these hold:

1. **One sale input.** Exactly one input of the transaction sits at the sale
   script, whatever its stake credential. Two sale UTxOs in one transaction
   could otherwise both be "paid" by the same proceeds and fee outputs (double
   satisfaction).
2. **Inline state.** The spent sale UTxO carries an inline datum.
3. **Amount.** `price > 0`, `amount > 0` and `amount <=` the units in the sale
   UTxO.
4. **Continuation.** Exactly one output goes to the sale script, and it:
   - sits at the spent UTxO's exact address, payment and stake credential;
   - carries the exact same inline datum;
   - has no reference script;
   - holds every token the spent UTxO held, minus exactly `amount` of the
     token on sale (no token taken, none added);
   - holds at least the spent UTxO's lovelace.
5. **Proceeds.** Some output:
   - sits at the vesting script (`vesting_hash`) with the sale UTxO's stake
     credential;
   - holds only ada, and no reference script;
   - has an inline `VestingDatum` whose bundle is exactly one entry, ada
     (`policy = ""`, `name = ""`), with `total >= cost`;
   - holds exactly `total` lovelace;
   - has `beneficiary` and `locker` both equal to the sale's `beneficiary`;
   - has `start_time = proceeds_start`, `end_time = proceeds_end` and
     `recovery_time > end_time`;
   - is not at the address and datum of any input of the transaction.
6. **Fee.** If `fee_bps > 0`, some output pays the treasury at least
   `cost * fee_bps / 10_000` lovelace, **rounded up**, with the token's policy
   id as its inline datum.

#### `Close`

Accepted only if:

1. the sale's `beneficiary` authorizes the transaction (a signature for a key,
   a withdrawal for a script, as the contracts-library `authorization` module
   defines), and
2. the validity range lies entirely after `proceeds_end` (its finite lower
   bound is past it).

The beneficiary then takes whatever is left: unsold tokens and the sale's ada.

Anything other than spending fails.

### Linear vesting (contracts-library)

Holds the proceeds, used as published. The library supports ada-only bundles
(ada is the entry with empty policy and name). The beneficiary claims the
vested part with the library's `Claim`; nothing vests before
`proceeds_start`, everything has vested at `proceeds_end`.

## Transactions

### Open (part of the launch)

The sale is opened by the launch transaction, which the `launch` policy checks
(see [`launch.md`](launch.md), rule 6): the sale output holds exactly the part
of the supply that is not locked, and its datum names the launched token, a
positive price, the team lock's beneficiary, a proceeds schedule at least
`min_vesting_ms` long starting no earlier than the launch and ending no
earlier than the team lock, and the Settings' current `sale_fee_bps` and
`treasury`.

### Buy

| | |
|---|---|
| **Inputs** | The sale UTxO (`Buy { amount }`), plus the buyer's UTxOs. No other sale UTxO. |
| **Outputs** | The continuation at the sale script; the proceeds lock at the vesting script; the fee at the treasury (when `fee_bps > 0`); the tokens wherever the buyer sends them. |
| **Validity range** | Any. |

The proceeds lock needs min-ada, so when `cost` is below it the buyer locks
more than the price: the lock's `total` and its lovelace are both raised to
the same amount, and all of it vests.

### Close

| | |
|---|---|
| **Inputs** | The sale UTxO (`Close`). |
| **Signatories / withdrawals** | The beneficiary's key, or a withdrawal of its script. |
| **Validity range** | Lower bound after `proceeds_end`. |

### Claim proceeds

The vesting contract's own `Claim`, once per proceeds lock, unchanged.

## Invariants

- **S1 — Immutable terms.** Every continuation carries the spent UTxO's datum
  verbatim at the same full address, so price, beneficiary, schedule, fee and
  treasury never change, and the sale cannot be moved to a stake credential
  someone else controls.
- **S2 — Paid units only.** A purchase takes exactly `amount` units out of the
  sale, and only if `amount * price` lovelace is locked for the team. No other
  token can be taken from the sale or pushed into it.
- **S3 — Proceeds vest.** Every lovelace of the price is under the library's
  linear schedule from `proceeds_start` to `proceeds_end`, claimable only by
  the beneficiary. The locker is the beneficiary too, so nobody else can ever
  recover it, and the lock holds exactly its scheduled total, so no part of it
  is free at the first claim.
- **S4 — No double satisfaction.** One sale input per transaction, and the
  proceeds lock cannot be the continuation of a vesting UTxO spent in the same
  transaction: ada already locked cannot pay for new tokens. The fee output is
  tagged with the token's policy id, so a launch fee paid in the same
  transaction (tagged with another policy id) cannot count as the sale fee.
- **S5 — Fee rounded in the protocol's favour.** The check is
  `paid * 10_000 >= cost * fee_bps`, which is `paid >= ceil(cost * fee_bps /
  10_000)` without division.
- **S6 — Close only at the end.** Only the beneficiary, and only once the
  proceeds have fully vested. The `launch` policy requires `proceeds_end` to be
  no earlier than the team lock's `end_time`, so the unsold tokens the team
  takes back when it closes are never free before its locked share has fully
  vested.
- **S7 — No admin.** The sale reads no Settings and has no admin redeemer.

## Known limits

- **One purchase per block.** There is one sale UTxO and every purchase spends
  it, so concurrent buyers contend for it; a buyer whose transaction loses the
  race rebuilds it against the new sale UTxO.
- **Purchases after `proceeds_end`.** Buying stays possible until the
  beneficiary closes the sale; such proceeds are vested at once, as by then
  the schedule has ended.
- **Copies of a sale.** Anyone can create a UTxO at the sale script with the
  same datum. It can only sell the tokens its creator put in it, and its
  proceeds still go to the real team's vesting. The genuine sale is the one
  created by the mint transaction and its continuations.
- **The team can buy.** The team can buy from its own sale with another
  wallet; it then locks that ada in its own vesting like any buyer, and pays
  the fee.

## Implementation

- On-chain: [`on-chain/validators/sale.ak`](../on-chain/validators/sale.ak),
  [`on-chain/lib/sale_types.ak`](../on-chain/lib/sale_types.ak) (`SaleDatum`,
  `SaleRedeemer`). The `launch` policy's rule that opens the sale is in
  [`on-chain/validators/launch.ak`](../on-chain/validators/launch.ak).
- Reused from the contracts-library: `VestingDatum` and `VestedAsset` (the
  proceeds lock), `authorization.is_authorized` (who may close), and the
  linear vesting validator itself for every proceeds lock.
