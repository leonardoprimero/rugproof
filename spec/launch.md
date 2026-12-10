# Launch protocol

## Overview

Rugproof is a token launchpad with one rule: **a token cannot be created unless
the team's share is locked in the same transaction that creates it, and the
team cannot mint itself free tokens.**

A **launcher** mints the whole supply of a new token in a single transaction.
The `launch` minting policy only accepts that transaction if part of the supply
goes straight into the linear vesting contract of the
[contracts-library](https://github.com/input-output-hk/contracts-library), for
at least a minimum share of the supply and a minimum duration, and every other
unit goes to a single public sale (see [`sale.md`](sale.md)), whose proceeds
are themselves locked in the same vesting contract for the team. The policy is
one-shot, so no more tokens can ever be minted afterwards.

The result is a property anyone can check from the chain alone, without
trusting the team, an auditor or the launchpad: if a token's policy id is a
`launch` policy, at least `min_locked_bps` of its supply was locked for at
least `min_vesting_ms` at the moment it came into existence, and the rest of
the supply was put up for sale at a fixed price raising at least `min_raise` if
it sells out. Any token beyond the locked share is either bought at that
public price, no sooner than `min_sale_delay_ms` after the launch, no faster
than the sale's linear release over `sale_ramp_ms`, in purchases of at most
`max_buy_bps` of the sale, with the money locked for the team for the full
proceeds duration (at least `min_vesting_ms`) from each purchase; or, if
nobody buys it, returns to the team only after the sale's `close_after`,
which is no earlier than the end of the team's own lock. The launcher chooses
the sale's opening and close times, so it may make the ramp end after
`close_after`; the units not yet released then return to the team at close.
The vesting contract has no way to release locked funds early, to the team or
to anyone else. So the team cannot dump its locked tokens or take the raise at
once.

Each of these guarantees is only as strong as the launchpad's floors, which
are fixed when it is deployed (see "Deployment floors" below).

What this does **not** promise: the team can still buy its own sale through
other wallets, at the public price, at the ramp's pace, with the money locked
for itself (see [`sale.md`](sale.md), "What the sale guarantees"). It cannot
get those tokens for free, before the public can buy, or faster than the ramp
releases them. Every purchase is on-chain, but nothing on-chain says which
buyer is the team.

## Actors

| Actor       | Role                                                                                   |
|-------------|----------------------------------------------------------------------------------------|
| Launcher    | Mints the token, locks the team's share, opens the sale of the rest and pays the launch fee. |
| Beneficiary | Claims the locked share, and the sale's proceeds, as they vest. Chosen by the launcher.      |
| Admin       | Owns the Settings instance: can pause new launches and change the fees and the treasury.     |
| Buyer       | Buys from the sale (see [`sale.md`](sale.md)).                                               |
| Holder      | Anyone holding or considering the token. Verifies it; has no on-chain role.                  |

## Assets

- **Launched token**: one asset name under a `launch` policy. Its policy id is
  the hash of `launch` applied to its parameters, so each launch has its own
  policy, and the policy id commits to the floors it was launched under.
- **Settings NFT**: identifies the launchpad's Settings UTxO (contracts-library).
- **Sale UTxO**: the one output at the `sale` script that holds the rest of the
  supply (see [`sale.md`](sale.md)).

## Validators

### `launch` (minting policy)

Parameters:

| Parameter             | Meaning                                                                    |
|-----------------------|----------------------------------------------------------------------------|
| `settings_policy`     | Policy id of the Settings NFT.                                             |
| `settings_token_name` | Asset name of the Settings NFT.                                            |
| `vesting_hash`        | Script hash of the contracts-library linear vesting validator.             |
| `sale_hash`           | Script hash of the `sale` validator applied to `vesting_hash`.             |
| `min_locked_bps`      | Minimum share of the supply that must be locked, in basis points.          |
| `min_vesting_ms`      | Minimum vesting duration of the team lock and of every proceeds lock, in ms. |
| `min_raise`           | Minimum lovelace the sale raises if it sells out (`price * for_sale`).     |
| `min_sale_delay_ms`   | Minimum time between the launch and the sale's opening, in milliseconds.  |
| `max_buy_bps`         | Largest purchase per transaction, in basis points of the units for sale. Must be in `1..10_000`. |
| `sale_ramp_ms`        | The sale is released linearly over this many ms from its opening. Must be positive. |
| `utxo_ref`            | The UTxO that must be spent to mint. Makes the policy one-shot.            |

Parameters are applied in the order of this table.

Redeemer: ignored.

A mint is accepted only if all of these hold:

1. **Live.** The Settings UTxO is a reference input and `pause_protocol` is
   `False`. The deployment and Settings are not degenerate (a launchpad
   deployed otherwise launches nothing, even a token whose whole supply is
   locked):
   - `1 <= max_buy_bps <= 10_000`;
   - `min_sale_delay_ms > 0`: a sale opens strictly after its launch, so no
     purchase can share the launch's block;
   - `min_raise > 0`: selling out raises something;
   - `sale_ramp_ms > 0`: the release ramp has a length;
   - the payment credential of the Settings `treasury` is not
     `Script(sale_hash)`: otherwise each purchase's fee output would be a
     second output at the sale script, which the `sale` validator rejects, and
     the sale would be frozen until it can be closed.
2. **One-shot.** `utxo_ref` is spent by the transaction.
3. **One token.** Exactly one asset name is minted under the policy, with a
   positive quantity (the `supply`). Burning is not possible.
4. **Team lock.** Some output:
   - sits at the vesting script (`vesting_hash`) with an inline
     `VestingDatum`;
   - schedules exactly one asset, the launched token, for a quantity `locked`;
   - holds exactly `locked` of the token;
   - satisfies `locked * 10_000 >= supply * min_locked_bps`;
   - has `start_time >=` the upper bound of the transaction's validity range,
     which must be finite;
   - has `end_time - start_time >= min_vesting_ms`;
   - has `locked > 0`, `end_time > start_time` and `recovery_time > end_time`,
     whatever the floors are.
5. **Fee.** Some output pays at least `launch_fee` lovelace to `treasury`, with
   the policy id as its inline datum.
6. **No free tokens.** The outputs that receive any token of the policy are
   exactly the team lock and, when the lock does not take the whole supply,
   one sale output. With `rest = supply - locked`:
   - `rest = 0`: the team lock is the only such output.
   - `rest > 0`: one output sits at the sale script (`sale_hash`, any stake
     credential), holds exactly `rest` of the token and nothing else but ada,
     has no reference script, and has an inline `SaleDatum` with:
     - `policy_id` = the policy id and `asset_name` = the minted name;
     - `price > 0`;
     - `for_sale = rest`;
     - `price * for_sale >= min_raise` (a floor on the whole raise: a per-unit
       floor would not do, since the launcher chooses the supply);
     - `sale_start >=` the upper bound of the validity range
       `+ min_sale_delay_ms`;
     - `max_buy_bps` = the `max_buy_bps` parameter, and
       `for_sale * max_buy_bps >= 10_000` (at least one unit can be bought
       per purchase);
     - `sale_ramp_ms` = the `sale_ramp_ms` parameter;
     - `beneficiary` = the team lock's beneficiary;
     - `proceeds_duration >= min_vesting_ms`, and `proceeds_duration > 0`
       whatever the floor is;
     - `close_after >=` the team lock's `end_time`;
     - `fee_bps` = Settings `sale_fee_bps`, with `0 <= fee_bps <= 10_000`;
     - `treasury` = Settings `treasury`.

   No minted token may go anywhere else: not to the launcher, not to a second
   lock, not to a second sale.

Anything other than minting fails.

### Linear vesting (contracts-library)

Used as published, not modified. It releases the locked quantity linearly
between `start_time` and `end_time` to the `beneficiary`. The `locker` can only
recover what is left **after** `recovery_time`, which the contract requires to
be later than `end_time`, so there is no path that returns unvested tokens to
anyone before they vest. See the library's `docs/vesting/spec.md`.

### Settings (contracts-library)

Holds `LaunchSettings { params: LaunchParams }`, where `LaunchParams` is, in
this order, `pause_protocol: Bool`, `launch_fee: Int`, `treasury: Address` and
`sale_fee_bps: Int`. The `launch` policy only reads it. The sale fee and the
treasury are copied into each sale's datum at launch, so a later change of
Settings never touches a running sale.

## Transactions

### Launch

| | |
|---|---|
| **Inputs** | The `utxo_ref` UTxO, plus the launcher's UTxOs for the fee and min-ada. |
| **Reference inputs** | The Settings UTxO. |
| **Mint** | `supply` of one asset name under the `launch` policy. |
| **Outputs** | The team lock at the vesting script; the sale of the rest of the supply at the sale script (unless the lock takes it all); the fee at `treasury`. |
| **Validity range** | Finite upper bound, no later than the lock's `start_time`, and at least `min_sale_delay_ms` before the sale's `sale_start`. |

### Claim / Cancel

The vesting contract's own transactions, unchanged.

### Buy / Close

The sale's transactions; see [`sale.md`](sale.md).

## Invariants

- **I1 — Fixed supply.** The supply of a launched token is minted in one
  transaction and never changes: minting needs `utxo_ref`, which can be spent
  only once, and the policy rejects negative quantities.
- **I2 — Locked at birth.** For every launched token, at least
  `min_locked_bps` of the supply was at the vesting script, under a schedule of
  at least `min_vesting_ms`, in the transaction that created it.
- **I3 — No backdating.** The schedule cannot have started before the launch.
  A script cannot read a clock, only the validity range, and a launcher could
  set the lower bound far in the past. The transaction is only valid before the
  upper bound, so requiring `start_time` at or after it means vesting starts
  after the launch.
- **I4 — Exact lock.** The lock holds exactly the scheduled quantity. Less
  would make the vesting contract reject claims; more would sit outside the
  schedule, where the beneficiary can take it at the first claim.
- **I5 — Floors are immutable.** `min_locked_bps`, `min_vesting_ms`,
  `min_raise`, `min_sale_delay_ms`, `max_buy_bps` and `sale_ramp_ms` are
  parameters, so they are part of the policy id. The admin cannot weaken them for a deployed
  launchpad; the Settings instance carries only the pause flag, the launch and
  sale fees and the treasury.
- **I6 — One fee per launch.** The fee output is tagged with the policy id, so
  when several launches share a transaction each one needs its own payment.
- **I7 — Well-formed lock.** Every accepted lock has a positive quantity and a
  schedule with a length, so the beneficiary can claim it, and a recovery time
  after the schedule ends, so the locker's recovery path is valid. This holds
  even for a launchpad deployed with zero floors.
- **I8 — No free tokens at birth.** Every unit of the supply is either in the
  team lock or in the one sale UTxO, which records how many units it holds
  (`for_sale`). A one-shot policy's tokens cannot exist
  before its mint, so the outputs of the mint transaction hold the whole
  supply, and the policy checks every output that holds any of it.
- **I9 — The sale works for the team only through vesting.** The sale's
  beneficiary is the team lock's beneficiary, the proceeds of every purchase
  vest for at least `min_vesting_ms` from that purchase, and its fee and
  treasury are the launchpad's at launch time. The `sale` validator keeps
  these terms for the life of the sale.
- **I10 — Unsold tokens are never freed before the team lock.** The sale can
  only be closed after `close_after`, which is no earlier than the team lock's
  `end_time`. Whatever the team gets back from the sale, it gets once its own
  locked tokens have fully vested, not before.
- **I11 — No dust sale.** Selling out raises at least `min_raise`, which must
  be positive, so buying the whole rest, by anyone, locks at least that much
  for the team. How much is a dust price is the deployment's choice of
  `min_raise`.
- **I12 — No buying in the dark.** The sale opens at least
  `min_sale_delay_ms > 0` after the launch's upper bound, so no purchase, the
  team's included, can be chained onto the launch before the sale is public,
  and no purchase takes more than `max_buy_bps` of it. How long the sale is
  public before it opens is only as long as the deployment's
  `min_sale_delay_ms`.
- **I13 — No sell-out before the ramp ends.** The sale's `sale_ramp_ms` is
  the launchpad's, and positive: the `sale` validator lets at most the elapsed
  share of the ramp be sold in total, so chained purchases take at most what
  has been released, and the whole sale cannot be bought before
  `sale_start + sale_ramp_ms`. Released units that nobody buys stay buyable:
  they can be bought later all together, in one block (in capped purchases).
  The protection is only as strong as the deployment's `sale_ramp_ms`: a ramp
  of a millisecond releases the whole sale at once.
- **I14 — Purchases cannot be frozen by Settings.** The Settings treasury
  cannot be at the sale script, so a purchase's fee output is never taken for
  a second sale output.

## Deployment floors

Every guarantee above holds only as strongly as the launchpad's six floors,
which are immutable once it is deployed: `min_locked_bps`, `min_vesting_ms`,
`min_raise`, `min_sale_delay_ms`, `max_buy_bps` and `sale_ramp_ms`. The chain
does not judge whether they are meaningful; the `launch` policy only rejects
degenerate ones (rule 1): `min_raise`, `min_sale_delay_ms` and `sale_ramp_ms`
must be positive and `max_buy_bps` in `1..10_000`. `min_locked_bps` and
`min_vesting_ms` have no on-chain floor of their own (every lock is still
positive and has a length, rule 4), and `min_vesting_ms` alone also bounds
when the sale can be closed, since `close_after` only has to be no earlier
than the end of the team lock. So a deployment whose floors are 1 ms or
1 lovelace is accepted and guarantees nothing meaningful: its tokens can be
locked for a millisecond, sold out a millisecond after opening, and the sale
closed right after.

The floors are parameters of the `launch` policy, so they are part of every
token's policy id (I5). A token launched on a different deployment, with
weaker floors, has a policy id that this launchpad's parameters do not
recompute: it is not a launch of this launchpad, and the verifier rejects it
(see "Verifying a token"). The command-line tool refuses weak floors on a
public network.

The preprod deployment uses:

| Floor or setting                     | Value                                   |
|--------------------------------------|-----------------------------------------|
| `min_locked_bps`                     | 2000 (20% of the supply)                |
| `min_vesting_ms`                     | 180 days                                |
| `min_raise`                          | 1,000 ADA                               |
| `min_sale_delay_ms`                  | 10 minutes                              |
| `max_buy_bps`                        | 500 (5% of the sale per purchase)       |
| `sale_ramp_ms`                       | 3 days                                  |
| Sale fee (Settings `sale_fee_bps`)   | 100 (1% of each purchase, paid on top)  |
| Launch fee (Settings `launch_fee`)   | 25 ADA                                  |

The two fees are Settings, not floors: the admin can change them for new
launches, and each sale keeps the sale fee it was launched with.

## Verifying a token

Given a policy id, anyone can check that it is a `launch` policy without a
registry: take the transaction that minted the token, and for each of its
inputs apply the launchpad's published parameters and that input's reference to
the `launch` script. If one of the resulting hashes equals the policy id, the
token was launched under those floors. The lock and its schedule are then read
from that transaction's output at the vesting script, and what is left of the
lock from the vesting script's current UTxOs at the same address and with the
same datum. The sale, if any, is that transaction's output at the sale script.
Its `SaleDatum` never changes, but anyone can create a copy with the same datum
, so the live sale is found by following continuations: from the
mint transaction's sale output, follow each transaction that spent it with
`Buy`, which has exactly one sale-script output, its continuation, up to the
current UTxO. A transaction that spends it with `Close` ends the sale: it may
create outputs at the sale script, even with the same datum, but they are not
the sale (see [`sale.md`](sale.md)). The price,
`for_sale`, cap, release ramp, opening and close times are read from that
datum, and the purchases from those transactions.

A policy id is not a `launch` policy when nothing was minted under it, when
more than one asset name or more than one mint or burn exists under it (a
launch mints one asset name, once), or when no input of its mint transaction
recomputes it.

## Out of scope

- **That `sale_hash` is really the `sale` validator.** A parameter cannot prove
  what script it names. It is checked once per deployment, off-chain: anyone
  can apply the published `vesting_hash` to the `sale` blueprint and compare
  the hash. Since `sale_hash` is a parameter, the policy id commits to it.
- **The lock's stake credential and extra value.** The policy does not
  constrain either. The vesting contract keeps every continuation at the same
  full address, and value beyond the scheduled quantity is outside the
  schedule by definition.
- **Who the beneficiary is.** Any credential the vesting contract accepts,
  including a multisig or a smart wallet.
- **The quality of the project.** Rugproof makes one claim checkable; it does
  not vouch for a team.

## Implementation

- On-chain: [`on-chain/validators/launch.ak`](../on-chain/validators/launch.ak),
  [`on-chain/lib/launch_settings.ak`](../on-chain/lib/launch_settings.ak),
  [`on-chain/lib/sale_types.ak`](../on-chain/lib/sale_types.ak) (`SaleDatum`).
- Off-chain: [`off-chain/src/contract.ts`](../off-chain/src/contract.ts) (launch
  and claim), [`off-chain/src/settings.ts`](../off-chain/src/settings.ts)
  (Settings), [`off-chain/src/verify.ts`](../off-chain/src/verify.ts)
  (`verifyLaunch`, the verifier). The launch builder ends the validity range
  `LAUNCH_TTL_MS` after the chain's latest block and starts the schedule there,
  or within a second after it when that time is not on a slot boundary. It makes the
  beneficiary the lock's `locker` too, with `recovery_time = end_time + 1`, so
  nobody else can ever take the locked share. The floors are deployment
  configuration (`launchpad.json`, written by `just settings-init`), not code
  constants; the sale floors (`min_raise`, `min_sale_delay_ms`,
  `max_buy_bps`, `sale_ramp_ms`) are launch parameters too and belong in the
  same configuration.
