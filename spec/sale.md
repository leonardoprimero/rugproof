# Public sale protocol

## Overview

At launch, the team cannot mint itself free tokens (see
[`launch.md`](launch.md)): part of the supply is locked in the
contracts-library linear vesting contract, and **every other unit goes to one
public sale**, a UTxO at the `sale` script.

Anyone can buy from the sale at a fixed price, from a public opening time on.
The sale is **released linearly over a ramp** (`sale_ramp_ms`): at any time,
at most the elapsed share of the ramp can have been sold in total, and each
purchase is also capped at a share of the sale. The ada a buyer pays never
reaches the team directly: each purchase locks it in the same
[contracts-library](https://github.com/input-output-hk/contracts-library)
linear vesting contract, for the team, vesting over the full proceeds duration
**counted from that purchase**. The team cannot dump its locked tokens or take
the raise at once, however late in the sale a purchase happens. Units nobody
buys return to the team only after the sale's `close_after`, which is no
earlier than the end of the team's own lock; the launcher may make the ramp
end after `close_after`, and the units not yet released then return at close.
The team can still buy through other wallets, at the public price, at the
ramp's pace, with the money locked for itself (see below). All of this is only
as strong as the launchpad's immutable floors (see [`launch.md`](launch.md),
"Deployment floors").

The sale has no admin path. Its terms (token, price, units for sale, purchase
cap, release ramp, opening time, beneficiary, proceeds duration, close time,
fee and treasury) are written once by the `launch` policy and never change;
pausing the launchpad stops new launches only, never purchases or claims.

## What the sale guarantees, and what it does not

The guarantee is narrower than "the team gets no tokens":

- **The team cannot mint itself free tokens.** Every unit outside the team
  lock sits in the sale at launch.
- **Any further token costs the public price, in public.** Before the
  beneficiary may close the sale, the only way to take tokens out of it is a
  purchase, and every purchase:
  - happens no sooner than `sale_start`, which the launch puts at least
    `min_sale_delay_ms` after the launch transaction, so the sale is on-chain
    and visible before anyone, the team included, can buy, for as long as the
    deployment's `min_sale_delay_ms`;
  - takes at most `max_buy_bps` of the units put up for sale;
  - leaves at most the elapsed share of the release ramp sold in total:
    `sold * sale_ramp_ms <= for_sale * (now_from - sale_start)`, so however
    many purchases are chained, in one block or many, the whole sale cannot
    be bought before `sale_start + sale_ramp_ms`. Released units that nobody
    buys stay buyable and can be bought later all together, in one block, so
    the protection is only as strong as the deployment's `sale_ramp_ms`;
  - locks `amount * price` lovelace for the team for the full proceeds
    duration from the purchase, and pays the launchpad fee on top.
- **Selling out raises at least `min_raise`.** The launch requires
  `price * for_sale >= min_raise`, and a launchpad's `min_raise` must be
  positive, so a price is only as low as the deployment's raise floor
  allows; with a meaningful floor, a dust price is not possible.
- **Unsold tokens return to the team only after its lock has fully vested.**
  The sale can be closed only after `close_after`, which is no earlier than
  the end of the team lock.
- **Every bound above is the deployment's.** Opening delay, cap, ramp, raise
  and the team lock's duration are the launchpad's immutable floors, and the
  chain only rejects degenerate ones; a deployment with floors of 1 ms or
  1 lovelace guarantees nothing meaningful. See [`launch.md`](launch.md),
  "Deployment floors", for the preprod values.

**Known limit: the team can buy through other wallets.** Nothing on-chain can
tell a team wallet from a buyer's. A team that buys its own sale gets the
tokens at the public price and pays for them exactly like a buyer:

- the price, `amount * price`, locked in **its own** vesting for the full
  proceeds duration from each purchase: the money comes back to it, but only
  linearly over that duration, so buying the whole rest locks at least
  `min_raise`, released linearly over at least `min_vesting_ms` from each
  purchase;
- the launchpad fee, `fee_bps` of the price, which it does not get back;
- at least `ceil(10_000 / max_buy_bps)` purchase transactions, each with its
  own transaction fee, all on-chain and visible to the verifier. They can
  chain inside one block (each spends the previous one's continuation), so
  the cap alone does not spread them over time;
- **time**: the release ramp lets at most the elapsed share of
  `sale_ramp_ms` be sold in total, so buying the whole rest takes at least
  `sale_ramp_ms` from `sale_start`, during which anyone else can buy what
  is released too.

It holds those tokens freely, so a team with the capital can still buy and
sell, at the public price and no faster than the ramp. The purchases are
public, but nothing on-chain says which buyer is the team. Rugproof makes that
cost and its pace public; it does not make it impossible.

## Actors

| Actor       | Role                                                                                     |
|-------------|------------------------------------------------------------------------------------------|
| Launcher    | Opens the sale in the launch transaction and chooses the price, opening time and durations. |
| Buyer       | Anyone. Buys tokens; pays the price into the team's vesting and the fee to the treasury. |
| Beneficiary | The team lock's beneficiary. Claims the proceeds as they vest; closes the sale at the end. |
| Treasury    | Receives the launchpad's fee on each purchase.                                           |

## Assets

- **Sale UTxO**: an output at the `sale` script holding the unsold tokens and
  some ada, with an inline `SaleDatum`.
- **Proceeds locks**: one output per purchase at the contracts-library linear
  vesting script, holding only ada, scheduled for the beneficiary from the
  purchase on.
- **Fee outputs**: one per purchase at the treasury, tagged with the token's
  policy id.

## Validators

### `sale` (spending validator)

Parameter:

| Parameter      | Meaning                                                         |
|----------------|-----------------------------------------------------------------|
| `vesting_hash` | Script hash of the contracts-library linear vesting validator. |

The `launch` policy is parameterised with the hash of `sale` applied to the
same `vesting_hash`. Every per-launch term lives in the datum, so all launches
of a launchpad share one sale script.

Constant: `max_buy_validity_ms = 86_400_000` (one day), the widest validity
range a purchase may have (see rule 7).

Datum (`SaleDatum`, inline, immutable), fields in this order:

| Field               | Meaning                                                                              |
|---------------------|--------------------------------------------------------------------------------------|
| `policy_id`         | Policy id of the token on sale.                                                      |
| `asset_name`        | Asset name of the token on sale.                                                     |
| `price`             | Lovelace per unit. Positive; `price * for_sale >= min_raise`.                        |
| `for_sale`          | Units put up for sale at launch (the supply less the team lock).                    |
| `max_buy_bps`       | Largest purchase per transaction, in basis points of `for_sale`.                    |
| `sale_ramp_ms`      | The sale is released linearly over this many ms from `sale_start`. Positive.        |
| `sale_start`        | No purchase before this time (POSIX ms).                                             |
| `beneficiary`       | Credential (key or script) that receives the proceeds and may close.                 |
| `proceeds_duration` | Every purchase's proceeds vest over exactly this many ms, from the purchase.        |
| `close_after`       | The sale may be closed only after this time (POSIX ms).                              |
| `fee_bps`           | Launchpad fee per purchase, in basis points of its cost, paid on top.               |
| `treasury`          | Where the fee goes.                                                                  |

Redeemer (`SaleRedeemer`): `Buy { amount }` (constructor 0) or `Close`
(constructor 1).

#### `Buy { amount }`

Let `cost = amount * price`, and `now_from` / `now_to` the lower and upper
bounds of the transaction's validity range (the transaction can only be
included between them). A purchase is accepted only if all of these hold:

1. **One sale input.** Exactly one input of the transaction sits at the sale
   script, whatever its stake credential. Two sale UTxOs in one transaction
   could otherwise both be "paid" by the same proceeds and fee outputs (double
   satisfaction).
2. **Inline state.** The spent sale UTxO carries an inline datum.
3. **Amount.** `price > 0`, `amount > 0` and `amount <=` the units in the sale
   UTxO.
4. **Open.** The validity range has a finite lower bound, and
   `now_from >= sale_start`.
5. **Capped and released.**
   - `amount * 10_000 <= for_sale * max_buy_bps`. The cap is a share of what
     was put up for sale, not of what is left, so it stays the same for the
     life of the sale.
   - With `sold_after = for_sale - (units in the sale UTxO - amount)`, the
     units sold since the launch once this purchase is made:
     `sold_after * sale_ramp_ms <= for_sale * (now_from - sale_start)`.
     Purchases can chain inside one block, each spending the previous one's
     continuation, so a per-transaction cap alone does not spread a sale over
     time; this bound is on the total, so it does. `now_from` is chosen by
     the buyer, but the ledger only includes the transaction once the current
     slot has reached it, so the release follows the chain's clock. The check
     has no division and Plutus integers are unbounded, so it cannot round or
     overflow. At `now_from = sale_start` nothing is released yet; the first
     unit is released `ceil(sale_ramp_ms / for_sale)` ms after the opening
     (at most `sale_ramp_ms`, since `for_sale >= 1`), a full capped purchase
     at the latest after `max_buy_bps / 10_000` of the ramp (exactly
     `ceil(floor(for_sale * max_buy_bps / 10_000) * sale_ramp_ms / for_sale)`
     ms after the opening), and the whole sale exactly at
     `sale_start + sale_ramp_ms`. Validity bounds advance one slot at a time,
     so a purchase can use each of these moments from the first slot at or
     after it.
6. **Continuation.** Exactly one output goes to the sale script, and it:
   - sits at the spent UTxO's exact address, payment and stake credential;
   - carries the exact same inline datum;
   - has no reference script;
   - holds every token the spent UTxO held, minus exactly `amount` of the
     token on sale (no token taken, none added);
   - holds at least the spent UTxO's lovelace.
7. **Proceeds.** The validity range has a finite upper bound, and some output:
   - sits at the vesting script (`vesting_hash`) with the sale UTxO's stake
     credential;
   - holds only ada, and no reference script;
   - has an inline `VestingDatum` whose bundle is exactly one entry, ada
     (`policy = ""`, `name = ""`), with `total >= cost`;
   - holds exactly `total` lovelace;
   - has `beneficiary` and `locker` both equal to the sale's `beneficiary`;
   - has `start_time >= now_to`: nothing has vested when the purchase is
     included;
   - has `start_time <= now_from + max_buy_validity_ms`: a buyer cannot push
     the team's proceeds into the future (this also caps the validity range at
     one day);
   - has `end_time - start_time = proceeds_duration` exactly, and
     `recovery_time > end_time`;
   - is not at the address and datum of any input of the transaction.
8. **Fee.** If `fee_bps > 0`, some output pays the treasury at least
   `cost * fee_bps / 10_000` lovelace, **rounded up**, with the token's policy
   id as its inline datum.

#### `Close`

Accepted only if:

1. the sale's `beneficiary` authorizes the transaction (a signature for a key,
   a withdrawal for a script, as the contracts-library `authorization` module
   defines), and
2. the validity range lies entirely after `close_after` (its finite lower
   bound is past it).

The beneficiary then takes whatever is left: unsold tokens and the sale's ada.

Anything other than spending fails.

### Linear vesting (contracts-library)

Holds the proceeds, used as published. The library supports ada-only bundles
(ada is the entry with empty policy and name). The beneficiary claims the
vested part with the library's `Claim`; nothing of a proceeds lock vests
before its `start_time`, everything has vested at its `end_time`.

## Transactions

### Open (part of the launch)

The sale is opened by the launch transaction, which the `launch` policy checks
(see [`launch.md`](launch.md), rule 6): the sale output holds exactly the part
of the supply that is not locked and records it in `for_sale`; its datum names
the launched token, a price with `price * for_sale >= min_raise`, the
launchpad's `max_buy_bps` (at least one unit buyable per purchase), the
launchpad's `sale_ramp_ms`, a `sale_start` at least `min_sale_delay_ms` after
the launch's validity upper bound, the team lock's beneficiary, a `proceeds_duration` of at least
`min_vesting_ms`, a `close_after` no earlier than the team lock's `end_time`,
and the Settings' current `sale_fee_bps` and `treasury`.

### Buy

| | |
|---|---|
| **Inputs** | The sale UTxO (`Buy { amount }`), plus the buyer's UTxOs. No other sale UTxO. |
| **Outputs** | The continuation at the sale script; the proceeds lock at the vesting script; the fee at the treasury (when `fee_bps > 0`); the tokens wherever the buyer sends them. |
| **Validity range** | Finite both ends, at most one day wide; lower bound `>= sale_start`. |

A builder sets the lower bound at or before the current slot (and no earlier
than `sale_start`), the upper bound a few minutes later, and the proceeds
lock's `start_time` to the upper bound, `end_time = start_time +
proceeds_duration`, `recovery_time = end_time + 1`. The most a purchase can
buy is the smaller of the cap, `floor(for_sale * max_buy_bps / 10_000)`, and
what the ramp has released at the lower bound and is not sold yet,
`floor(for_sale * (now_from - sale_start) / sale_ramp_ms) - sold_before`;
a lower bound at the current slot releases the most.

The proceeds lock needs min-ada, so when `cost` is below it the buyer locks
more than the price: the lock's `total` and its lovelace are both raised to
the same amount, and all of it vests.

### Close

| | |
|---|---|
| **Inputs** | The sale UTxO (`Close`). |
| **Signatories / withdrawals** | The beneficiary's key, or a withdrawal of its script. |
| **Validity range** | Lower bound after `close_after`. |

### Claim proceeds

The vesting contract's own `Claim`, once per proceeds lock, unchanged.

## Invariants

- **S1 — Immutable terms.** Every continuation carries the spent UTxO's datum
  verbatim at the same full address, so price, units for sale, cap, ramp,
  opening time, beneficiary, proceeds duration, close time, fee and treasury never
  change, and the sale cannot be moved to a stake credential someone else
  controls.
- **S2 — Paid units only.** A purchase takes exactly `amount` units out of the
  sale, and only if `amount * price` lovelace is locked for the team. No other
  token can be taken from the sale or pushed into it.
- **S3 — Proceeds vest from each purchase.** Every lovelace of the price is
  under the library's linear schedule for exactly `proceeds_duration`,
  starting no earlier than the latest time the purchase can be included and
  no later than a day after the earliest, claimable only by the beneficiary.
  A purchase made late in the sale vests as long as the first one. The locker
  is the beneficiary too, so nobody else can ever recover it, and the lock
  holds exactly its scheduled total, so no part of it is free at the first
  claim.
- **S4 — No double satisfaction.** One sale input per transaction, and the
  proceeds lock cannot be the continuation of a vesting UTxO spent in the same
  transaction: ada already locked cannot pay for new tokens. The fee output is
  tagged with the token's policy id, so a launch fee paid in the same
  transaction (tagged with another policy id) cannot count as the sale fee.
- **S5 — Fee rounded in the protocol's favour.** The check is
  `paid * 10_000 >= cost * fee_bps`, which is `paid >= ceil(cost * fee_bps /
  10_000)` without division.
- **S6 — Close only after the team lock.** Only the beneficiary, and only
  after `close_after`, which the `launch` policy requires to be no earlier
  than the team lock's `end_time`: the unsold tokens the team takes back are
  never free before its locked share has fully vested.
- **S7 — No admin.** The sale reads no Settings and has no admin redeemer.
- **S8 — Public opening.** No purchase can be included before `sale_start`,
  which is at least `min_sale_delay_ms` after the launch transaction's upper
  bound, and the `launch` policy requires `min_sale_delay_ms > 0`, so the
  launcher cannot chain a purchase onto its own launch. How long the sale is
  public before it opens is only as long as the deployment's
  `min_sale_delay_ms`.
- **S9 — Capped purchases.** No transaction buys more than `max_buy_bps` of
  `for_sale`, so buying the whole sale takes at least
  `ceil(10_000 / max_buy_bps)` transactions. They can chain inside one block,
  so the cap alone bounds their number, not their pace (S10 does).
- **S10 — Linear release.** At any time `t`, at most
  `for_sale * (t - sale_start) / sale_ramp_ms` units have been sold in total,
  however many purchases were chained: every purchase checks the units sold
  once it is made against its own lower bound, which the chain's clock has
  reached when it is included. The whole sale cannot be bought before
  `sale_start + sale_ramp_ms`, and is buyable from then on (subject to the
  cap per transaction). The `launch` policy requires `sale_ramp_ms > 0`.
  Released units that nobody buys stay buyable, so they can be bought later
  all together, in one block: this is no sell-out before the ramp ends, not
  a minimum pace, and it is only as strong as the deployment's
  `sale_ramp_ms`.
- **S11 — Purchases are never frozen by the fee.** The `launch` policy
  rejects a Settings treasury whose payment credential is the sale script:
  each purchase's fee output would otherwise be a second output at the sale
  script, which rule 6 rejects, and the sale could not sell until closed.

## Known limits

- **The team can buy.** See "What the sale guarantees" above: through other
  wallets, at the public price, after the opening delay, no faster than the
  ramp, with the price locked in its own vesting for the full proceeds
  duration and the fee lost. On-chain rules cannot tell who a buyer is.
- **One sale UTxO, chained purchases.** Every purchase spends the one sale
  UTxO, so concurrent buyers contend for it; a buyer whose transaction loses
  the race rebuilds it against the new sale UTxO. Purchases can chain inside
  one block (each spends the previous continuation), so whoever submits first
  can take everything the ramp has released so far, in capped purchases. The
  ramp bounds how much is available at any time, not who gets it: a buyer
  watching the chain, the team included, can keep buying what is released as
  it is released.
- **Nothing at the opening instant.** At `sale_start` the ramp has released
  nothing; the first unit becomes buyable `ceil(sale_ramp_ms / for_sale)` ms
  later (at most `sale_ramp_ms`), and a full capped purchase at the latest
  after `max_buy_bps / 10_000` of the ramp (exactly
  `ceil(floor(for_sale * max_buy_bps / 10_000) * sale_ramp_ms / for_sale)` ms
  after the opening; validity bounds advance one slot at a time).
- **A sale can be designed not to sell.** A launcher can set `sale_start` late,
  even after `close_after`, or a `close_after` before the ramp ends, and a
  deployment can choose a ramp that ends after `close_after`; the unsold
  tokens, released or not, then come back to the team at `close_after`,
  after its own lock has fully vested, which is no better for the team than
  locking them. The verifier shows the opening, ramp and close
  times.
- **Purchases after `close_after`.** Buying stays possible until the
  beneficiary closes the sale; such purchases still lock their proceeds for
  the full duration.
- **Copies of a sale are indistinguishable on-chain.** Anyone can
  create a UTxO at the sale script with the same datum. It can only sell the
  tokens its creator put in it, and its proceeds still go to the real team's
  vesting, but no rule of the `sale` script can tell it from the genuine one.
  The genuine sale is found off-chain by following continuations: it is the
  sale-script output of the mint transaction, then the continuation of each
  transaction that spent it with `Buy` (which has exactly one sale-script
  output, rule 6), up to the current UTxO. A transaction that spends it with
  `Close` ends the sale: it may create outputs at the sale script, even with
  the genuine datum, but they are not the sale. A buyer's wallet or the
  verifier must do this; searching the sale address for a matching datum is
  not enough.

## Implementation

- On-chain: [`on-chain/validators/sale.ak`](../on-chain/validators/sale.ak),
  [`on-chain/lib/sale_types.ak`](../on-chain/lib/sale_types.ak) (`SaleDatum`,
  `SaleRedeemer`, `max_buy_validity_ms`). The `launch` policy's rule that
  opens the sale is in
  [`on-chain/validators/launch.ak`](../on-chain/validators/launch.ak).
- Reused from the contracts-library: `VestingDatum` and `VestedAsset` (the
  proceeds lock), `authorization.is_authorized` (who may close), and the
  linear vesting validator itself for every proceeds lock.
