use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
  test_settings_token_name, test_token_name,
}
use launch_settings.{LaunchParams, LaunchSettings}
use sale_types.{SaleDatum, bps_denominator}

// The rugproof launch policy: a token can only come into existence if, in the
// very transaction that mints it, the team's share is locked in the
// contracts-library linear vesting contract, and every other unit is put up
// for public sale. The team cannot mint itself a free token.
//
// The policy is one-shot (bound to a UTxO that can be spent only once), so the
// whole supply is minted in a single transaction and can never grow. Whoever
// holds a token of this policy therefore knows, without trusting anyone, that
// at least `min_locked_bps` of the supply was locked for at least
// `min_vesting_ms` when the token was created, and that the rest went to a
// `sale` UTxO that raises at least `min_raise` if it sells out, opens no
// sooner than `min_sale_delay_ms` after the launch, releases its tokens
// linearly over `sale_ramp_ms` from its opening, sells at most `max_buy_bps` of
// them per transaction, and locks the proceeds of every purchase for the team
// for at least `min_vesting_ms` from that purchase.

/// `settings_policy` / `settings_token_name` identify the launchpad's Settings
/// instance (pause flag, fees and treasury). `vesting_hash` is the script hash
/// of the contracts-library linear vesting validator, and `sale_hash` the
/// script hash of the `sale` validator applied to that same `vesting_hash`.
/// `min_locked_bps`, `min_vesting_ms`, `min_raise`, `min_sale_delay_ms`,
/// `max_buy_bps` and `sale_ramp_ms` are the anti-rug floors; being parameters,
/// they are part of the policy id and nobody can change them afterwards.
/// `utxo_ref` makes the policy one-shot.
validator launch(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
  sale_hash: ScriptHash,
  min_locked_bps: Int,
  min_vesting_ms: Int,
  min_raise: Int,
  min_sale_delay_ms: Int,
  max_buy_bps: Int,
  sale_ramp_ms: Int,
  utxo_ref: OutputReference,
) {
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, outputs, mint, validity_range, .. } = tx
    let settings = launch_settings.read(
      tx,
      settings_policy,
      settings_token_name,
    )
    let LaunchParams { pause_protocol, launch_fee, treasury, .. } = settings
    // One asset name only: the launched token.
    expect [Pair(token_name, supply)] = mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    // Scripts cannot read a clock. The transaction is only valid before the
    // upper bound of its validity range, so that bound is the latest "now".
    expect Finite(valid_until) = validity_range.upper_bound.bound_type
    let fee_tag: Data = policy_id
    let ctx = LaunchContext {
      vesting_hash,
      sale_hash,
      policy_id,
      token_name,
      supply,
      min_locked_bps,
      min_vesting_ms,
      min_raise,
      min_sale_delay_ms,
      max_buy_bps,
      sale_ramp_ms,
      valid_until,
      settings,
    }
    // Every output that receives any token of this policy. No token of a
    // one-shot policy can exist before its mint, so these outputs hold the
    // whole supply between them.
    let holders = list.filter(
      outputs,
      fn(output) { !dict.is_empty(assets.tokens(output.value, policy_id)) },
    )
    and {
      !pause_protocol,
      // The deployment's sale floors are not degenerate, whether or not this
      // launch has a sale (a launchpad deployed otherwise launches nothing).
      // A purchase cap is a share of the sale: more than none, at most all.
      max_buy_bps >= 1,
      max_buy_bps <= bps_denominator,
      // A sale opens strictly after its launch, so no purchase can share the
      // launch's block, and selling out raises something.
      min_sale_delay_ms > 0,
      min_raise > 0,
      // The ramp has a length, so it releases the sale gradually and its
      // check never compares against zero.
      sale_ramp_ms > 0,
      // A treasury at the sale script would make every purchase's fee output a
      // second output there, which the `sale` validator rejects: the sale
      // would be frozen until it can be closed.
      settings.treasury.payment_credential != Script(sale_hash),
      list.any(inputs, fn(input) { input.output_reference == utxo_ref }),
      supply > 0,
      // The supply goes to the team lock and, unless the lock takes all of
      // it, to one sale. Nowhere else.
      when holders is {
        [lock] ->
          when team_lock(lock, ctx) is {
            Some(TeamLock { locked, .. }) -> locked == supply
            None -> False
          }
        [first, second] ->
          lock_and_sale(first, second, ctx) || lock_and_sale(second, first, ctx)
        _ -> False
      },
      // The fee output carries the policy id as its datum, so two launches in
      // one transaction cannot both count the same payment.
      list.any(
        outputs,
        fn(output) {
          and {
            output.address == treasury,
            assets.lovelace_of(output.value) >= launch_fee,
            output.datum == InlineDatum(fee_tag),
          }
        },
      ),
    }
  }

  else(_) {
    fail
  }
}

/// What the rules need to know about the launch being checked.
type LaunchContext {
  vesting_hash: ScriptHash,
  sale_hash: ScriptHash,
  policy_id: PolicyId,
  token_name: AssetName,
  supply: Int,
  min_locked_bps: Int,
  min_vesting_ms: Int,
  min_raise: Int,
  min_sale_delay_ms: Int,
  max_buy_bps: Int,
  sale_ramp_ms: Int,
  valid_until: Int,
  settings: LaunchParams,
}

/// An accepted team lock: how much it locks, for whom, and when it has fully
/// vested.
type TeamLock {
  locked: Int,
  beneficiary: Credential,
  end_time: Int,
}

/// Is `lock` a team lock, and `sale` the sale of exactly the rest of the
/// supply, for the lock's beneficiary, closing no sooner than the lock ends?
/// (`sale` holds some of the token, so the rest is positive.)
fn lock_and_sale(lock: Output, sale: Output, ctx: LaunchContext) -> Bool {
  when team_lock(lock, ctx) is {
    Some(lock) -> is_sale(sale, ctx.supply - lock.locked, lock, ctx)
    None -> False
  }
}

/// If `output` locks enough of the launched token in the vesting contract, for
/// long enough, starting no earlier than the launch itself, the lock.
fn team_lock(output: Output, ctx: LaunchContext) -> Option<TeamLock> {
  let  
      LaunchContext {
        vesting_hash,
        policy_id,
        token_name,
        supply,
        min_locked_bps,
        min_vesting_ms,
        valid_until,
        ..
      }
    = ctx
  let held = assets.quantity_of(output.value, policy_id, token_name)
  if output.address.payment_credential == Script(vesting_hash) {
    when output.datum is {
      InlineDatum(data) ->
        if data
        is VestingDatum {
          beneficiary,
          vesting,
          start_time,
          end_time,
          recovery_time,
          ..
        }: VestingDatum {
          when vesting is {
            // The schedule covers the launched token and nothing else, and the
            // output holds exactly what the schedule releases: less would block
            // claims, more would not be protected by the schedule.
            [VestedAsset { policy, name, total: locked }] ->
              if and {
                policy == policy_id,
                name == token_name,
                held == locked,
                locked * bps_denominator >= supply * min_locked_bps,
                // Vesting cannot have started before the launch...
                start_time >= valid_until,
                // ...and lasts at least the minimum duration.
                end_time - start_time >= min_vesting_ms,
                // Whatever floors the policy was deployed with, the lock is
                // well-formed for the vesting contract: something is locked and
                // the schedule has a length, so it can be claimed, and the
                // locker can only recover what is left after it ends.
                locked > 0,
                end_time > start_time,
                recovery_time > end_time,
              } {
                Some(TeamLock { locked, beneficiary, end_time })
              } else {
                None
              }
            _ -> None
          }
        } else {
          None
        }
      _ -> None
    }
  } else {
    None
  }
}

/// Is `output` the sale of exactly `rest` units of the launched token, at a
/// price that raises at least `min_raise` if it sells out, opening no sooner
/// than `min_sale_delay_ms` after the launch, released over `sale_ramp_ms` and
/// capped at `max_buy_bps` per purchase, with the proceeds of every purchase
/// vesting for the team `lock`'s beneficiary at least as long as the floor
/// requires, closing only once the lock has fully vested, and with the fee and
/// treasury the Settings state now?
fn is_sale(
  output: Output,
  rest: Int,
  lock: TeamLock,
  ctx: LaunchContext,
) -> Bool {
  let  
      LaunchContext {
        sale_hash,
        policy_id,
        token_name,
        min_vesting_ms,
        min_raise,
        min_sale_delay_ms,
        max_buy_bps,
        sale_ramp_ms,
        valid_until,
        settings,
        ..
      }
    = ctx
  and {
    output.address.payment_credential == Script(sale_hash),
    // The sale holds the rest of the supply and nothing else but ada: the
    // `sale` validator carries every other token along unchanged, so anything
    // else here would only be stuck until the sale is closed.
    assets.without_lovelace(output.value) == assets.from_asset(
      policy_id,
      token_name,
      rest,
    ),
    output.reference_script == None,
    when output.datum is {
      InlineDatum(data) ->
        if data is sale: SaleDatum {
          and {
            sale.policy_id == policy_id,
            sale.asset_name == token_name,
            sale.price > 0,
            // The sale records what it was opened with: its purchase cap is a
            // share of this.
            sale.for_sale == rest,
            // Selling out raises at least the floor. A per-unit floor would
            // not do: the launcher chooses the supply.
            sale.price * sale.for_sale >= min_raise,
            // Nobody, the team included, can buy before the public has had
            // `min_sale_delay_ms` to see the sale...
            sale.sale_start >= valid_until + min_sale_delay_ms,
            // ...nor more than `max_buy_bps` of it in one transaction, and at
            // least one unit can be bought per transaction.
            sale.max_buy_bps == max_buy_bps,
            sale.for_sale * sale.max_buy_bps >= bps_denominator,
            // ...nor, in total, more than the elapsed share of the launchpad's
            // release ramp, however many purchases chain in one block.
            sale.sale_ramp_ms == sale_ramp_ms,
            sale.beneficiary == lock.beneficiary,
            // The proceeds of every purchase vest at least as long as the
            // team's own lock must (the `sale` validator starts each schedule
            // at the purchase), and for some time whatever the floor is.
            sale.proceeds_duration >= min_vesting_ms,
            sale.proceeds_duration > 0,
            // The sale can only be closed, freeing its unsold tokens, once the
            // team's own tokens have fully vested.
            sale.close_after >= lock.end_time,
            // The launchpad's terms at the time of the launch, fixed for the
            // life of the sale.
            sale.fee_bps == settings.sale_fee_bps,
            sale.treasury == settings.treasury,
            sale.fee_bps >= 0,
            sale.fee_bps <= bps_denominator,
          }
        } else {
          False
        }
      _ -> False
    },
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_vesting_hash =
  #"22222222222222222222222222222222222222222222222222222222"

const test_treasury_key =
  #"33333333333333333333333333333333333333333333333333333333"

const test_team_key =
  #"44444444444444444444444444444444444444444444444444444444"

const test_sale_hash =
  #"66666666666666666666666666666666666666666666666666666666"

const test_other_key =
  #"55555555555555555555555555555555555555555555555555555555"

const test_supply = 1_000_000

/// 20% of the supply.
const test_min_locked_bps = 2_000

/// 180 days.
const test_min_vesting_ms = 15_552_000_000

const test_launch_fee = 5_000_000

/// 1%.
const test_sale_fee_bps = 100

/// Lovelace per unit of the token on sale.
const test_price = 1_500

/// 1_000 ada: the default sale (800_000 units at 1_500) raises 1_200 ada.
const test_min_raise = 1_000_000_000

/// One hour.
const test_min_sale_delay_ms = 3_600_000

/// 1% of the sale per purchase.
const test_max_buy_bps = 100

/// The sale is released linearly over 7 days from its opening.
const test_sale_ramp_ms = 604_800_000

/// Upper bound of the launch transaction's validity range.
const test_valid_until = 1_700_000_000_000

/// The launchpad's floors: the `launch` parameters that are not identities.
type Floors {
  min_locked_bps: Int,
  min_vesting_ms: Int,
  min_raise: Int,
  min_sale_delay_ms: Int,
  max_buy_bps: Int,
  sale_ramp_ms: Int,
}

fn floors() -> Floors {
  Floors {
    min_locked_bps: test_min_locked_bps,
    min_vesting_ms: test_min_vesting_ms,
    min_raise: test_min_raise,
    min_sale_delay_ms: test_min_sale_delay_ms,
    max_buy_bps: test_max_buy_bps,
    sale_ramp_ms: test_sale_ramp_ms,
  }
}

fn treasury() -> Address {
  address.from_verification_key(test_treasury_key)
}

fn team() -> Credential {
  VerificationKey(test_team_key)
}

fn settings_with(pause_protocol: Bool, sale_fee_bps: Int) -> Input {
  let current: Data = LaunchSettings {
    params: LaunchParams {
      pause_protocol,
      launch_fee: test_launch_fee,
      treasury: treasury(),
      sale_fee_bps,
    },
  }
  Input {
    output_reference: mock_output_reference(9),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn settings_input(pause_protocol: Bool) -> Input {
  settings_with(pause_protocol, test_sale_fee_bps)
}

/// An output at `script` holding `held` of the launched token under a vesting
/// datum that schedules `bundle` between `start` and `end`.
fn lock_output(
  script: ScriptHash,
  bundle: List<VestedAsset>,
  held: Int,
  start: Int,
  end: Int,
) -> Output {
  Output {
    address: address.from_script(script),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(test_policy_id, test_token_name, held),
    datum: InlineDatum(
      VestingDatum {
        beneficiary: team(),
        locker: team(),
        vesting: bundle,
        start_time: start,
        end_time: end,
        recovery_time: end + 1,
      },
    ),
    reference_script: None,
  }
}

fn bundle(locked: Int) -> List<VestedAsset> {
  [VestedAsset { policy: test_policy_id, name: test_token_name, total: locked }]
}

/// The smallest lock the test floors accept: exactly 20% of the supply, vesting
/// for exactly 180 days from the upper bound of the validity range.
fn minimal_lock() -> Output {
  lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
}

/// The sale datum the policy expects for the test launch, next to
/// `minimal_lock`: 800_000 units, opening exactly the minimum delay after the
/// launch, proceeds vesting for exactly the minimum duration, closing exactly
/// when the team lock ends.
fn sale_datum() -> SaleDatum {
  SaleDatum {
    policy_id: test_policy_id,
    asset_name: test_token_name,
    price: test_price,
    for_sale: 800_000,
    max_buy_bps: test_max_buy_bps,
    sale_ramp_ms: test_sale_ramp_ms,
    sale_start: test_valid_until + test_min_sale_delay_ms,
    beneficiary: team(),
    proceeds_duration: test_min_vesting_ms,
    close_after: test_valid_until + test_min_vesting_ms,
    fee_bps: test_sale_fee_bps,
    treasury: treasury(),
  }
}

/// An output at the sale script holding `held` of the token under `datum`.
fn sale_output_with(datum: SaleDatum, held: Int) -> Output {
  Output {
    address: address.from_script(test_sale_hash),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(test_policy_id, test_token_name, held),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The sale of what a lock holding `locked` leaves of the supply.
fn sale_after(locked: Int) -> Output {
  let rest = test_supply - locked
  sale_output_with(SaleDatum { ..sale_datum(), for_sale: rest }, rest)
}

/// The sale of what `minimal_lock` leaves: 800_000 units.
fn sale() -> Output {
  sale_after(200_000)
}

/// A launch whose sale datum is `datum`, otherwise correct.
fn launch_with_sale(datum: SaleDatum) -> Transaction {
  launch_tx([minimal_lock(), sale_output_with(datum, 800_000), fee_output()])
}

fn fee_output() -> Output {
  let tag: Data = test_policy_id
  Output {
    address: treasury(),
    value: assets.from_lovelace(test_launch_fee),
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

/// A launch that mints the whole supply, spends the one-shot UTxO, reads live
/// settings and is valid until `test_valid_until`.
fn launch_tx(outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(0))],
    reference_inputs: [settings_input(False)],
    outputs,
    mint: assets.from_asset(test_policy_id, test_token_name, test_supply),
    validity_range: interval.before(test_valid_until),
  }
}

/// The correct launch at the floors: lock, sale of the rest, fee.
fn good_launch() -> Transaction {
  launch_tx([minimal_lock(), sale(), fee_output()])
}

fn run(tx: Transaction) -> Bool {
  run_with(tx, floors())
}

fn run_with_floors(
  tx: Transaction,
  min_locked_bps: Int,
  min_vesting_ms: Int,
) -> Bool {
  run_with(tx, Floors { ..floors(), min_locked_bps, min_vesting_ms })
}

fn run_with(tx: Transaction, floors: Floors) -> Bool {
  let redeemer: Data = Void
  launch.mint(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    test_sale_hash,
    floors.min_locked_bps,
    floors.min_vesting_ms,
    floors.min_raise,
    floors.min_sale_delay_ms,
    floors.max_buy_bps,
    floors.sale_ramp_ms,
    mock_output_reference(0),
    redeemer,
    test_policy_id,
    tx,
  )
}

test success_launch_at_the_floors() {
  run(good_launch())
}

test fail_launch_without_param_utxo() fail {
  let tx = good_launch()
  run(Transaction { ..tx, inputs: [mock_input(mock_output_reference(1))] })
}

test fail_launch_with_two_asset_names() fail {
  let tx = good_launch()
  run(
    Transaction {
      ..tx,
      mint: tx.mint |> assets.add(test_policy_id, "second token", 1),
    },
  )
}

test fail_burn() fail {
  let tx = good_launch()
  run(
    Transaction {
      ..tx,
      mint: assets.from_asset(test_policy_id, test_token_name, -1),
    },
  )
}

test fail_launch_without_lock() fail {
  run(launch_tx([sale_after(0), fee_output()]))
}

test fail_launch_with_lock_below_minimum_share() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(199_999),
    199_999,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, sale_after(199_999), fee_output()]))
}

test fail_launch_with_lock_holding_less_than_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    199_999,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  // The sale holds the rest of the scheduled quantity, which isolates this
  // rule (the ledger would also reject the unbalanced mint).
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_lock_holding_more_than_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_001,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  // The sale holds the rest of the scheduled quantity, which isolates this
  // rule (the ledger would also reject the unbalanced mint).
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_vesting_too_short() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms - 1,
  )
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_backdated_vesting() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until - 1,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_without_validity_upper_bound() fail {
  let tx = good_launch()
  run(Transaction { ..tx, validity_range: interval.after(test_valid_until) })
}

test fail_launch_with_lock_at_another_script() fail {
  let lock = lock_output(
    #"55555555555555555555555555555555555555555555555555555555",
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_another_asset_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    [
      VestedAsset {
        policy: test_policy_id,
        name: "second token",
        total: 200_000,
      },
    ],
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_lock_without_datum() fail {
  let lock = Output { ..minimal_lock(), datum: NoDatum }
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_when_paused() fail {
  let tx = good_launch()
  run(Transaction { ..tx, reference_inputs: [settings_input(True)] })
}

test fail_launch_without_settings_reference() fail {
  let tx = good_launch()
  run(Transaction { ..tx, reference_inputs: [] })
}

test fail_launch_without_fee() fail {
  run(launch_tx([minimal_lock(), sale()]))
}

test fail_launch_with_fee_too_low() fail {
  let fee = Output {
    ..fee_output(),
    value: assets.from_lovelace(test_launch_fee - 1),
  }
  run(launch_tx([minimal_lock(), sale(), fee]))
}

test fail_launch_with_untagged_fee() fail {
  let fee = Output { ..fee_output(), datum: NoDatum }
  run(launch_tx([minimal_lock(), sale(), fee]))
}

test fail_launch_with_fee_to_another_address() fail {
  let fee = Output {
    ..fee_output(),
    address: address.from_verification_key(test_team_key),
  }
  run(launch_tx([minimal_lock(), sale(), fee]))
}

// The lock must be claimable whatever floors the policy was deployed with.

test fail_launch_with_empty_lock_even_without_share_floor() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(0),
    0,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run_with_floors(
    launch_tx([lock, sale_after(0), fee_output()]),
    0,
    test_min_vesting_ms,
  )
}

test fail_launch_with_zero_length_vesting_even_without_duration_floor() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until,
  )
  run_with_floors(
    launch_tx([lock, sale(), fee_output()]),
    test_min_locked_bps,
    0,
  )
}

test fail_launch_with_recovery_not_after_vesting_ends() fail {
  let end = test_valid_until + test_min_vesting_ms
  let lock = Output {
    ..minimal_lock(),
    datum: InlineDatum(
      VestingDatum {
        beneficiary: team(),
        locker: team(),
        vesting: bundle(200_000),
        start_time: test_valid_until,
        end_time: end,
        recovery_time: end,
      },
    ),
  }
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_another_policy_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    [
      VestedAsset {
        policy: test_settings_policy,
        name: test_token_name,
        total: 200_000,
      },
    ],
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_two_assets_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    [VestedAsset { policy: "", name: "", total: 2_000_000 }, ..bundle(200_000)],
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, sale(), fee_output()]))
}

test fail_launch_with_fee_tagged_for_another_launch() fail {
  let tag: Data = test_settings_policy
  let fee = Output { ..fee_output(), datum: InlineDatum(tag) }
  run(launch_tx([minimal_lock(), sale(), fee]))
}

/// The lowest floors a launchpad can be deployed with: no share or duration
/// floor for the lock, and the smallest positive raise floor, opening delay
/// and ramp.
test success_launch_with_the_smallest_lock_at_the_lowest_floors() {
  let lock = lock_output(
    test_vesting_hash,
    bundle(1),
    1,
    test_valid_until,
    test_valid_until + 1,
  )
  let sale = sale_output_with(
    SaleDatum {
      ..sale_datum(),
      for_sale: test_supply - 1,
      max_buy_bps: bps_denominator,
      sale_ramp_ms: 1,
      sale_start: test_valid_until + 1,
      proceeds_duration: 1,
      close_after: test_valid_until + 1,
    },
    test_supply - 1,
  )
  run_with(
    launch_tx([lock, sale, fee_output()]),
    Floors {
      min_locked_bps: 0,
      min_vesting_ms: 0,
      min_raise: 1,
      min_sale_delay_ms: 1,
      max_buy_bps: bps_denominator,
      sale_ramp_ms: 1,
    },
  )
}

// ---- The rest of the supply: all of it at one sale, nowhere else

test success_launch_locking_the_whole_supply_without_sale() {
  let lock = lock_output(
    test_vesting_hash,
    bundle(test_supply),
    test_supply,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, fee_output()]))
}

test success_launch_with_the_sale_before_the_lock() {
  run(launch_tx([fee_output(), sale(), minimal_lock()]))
}

test success_launch_with_a_staked_sale() {
  let staked = Output {
    ..sale(),
    address: address.from_script(test_sale_hash)
      |> address.with_delegation_key(test_other_key),
  }
  run(launch_tx([minimal_lock(), staked, fee_output()]))
}

test fail_launch_with_the_rest_kept_by_the_team() fail {
  let free = Output {
    ..sale(),
    address: address.from_verification_key(test_team_key),
    datum: NoDatum,
  }
  run(launch_tx([minimal_lock(), free, fee_output()]))
}

test fail_launch_with_the_rest_not_sent_anywhere() fail {
  run(launch_tx([minimal_lock(), fee_output()]))
}

test fail_launch_with_part_of_the_rest_kept_by_the_team() fail {
  let sale = sale_output_with(sale_datum(), 799_999)
  let free = Output {
    address: address.from_verification_key(test_team_key),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(test_policy_id, test_token_name, 1),
    datum: NoDatum,
    reference_script: None,
  }
  run(launch_tx([minimal_lock(), sale, free, fee_output()]))
}

test fail_launch_with_the_rest_split_between_two_sales() fail {
  let first = sale_output_with(sale_datum(), 400_000)
  let second = sale_output_with(sale_datum(), 400_000)
  run(launch_tx([minimal_lock(), first, second, fee_output()]))
}

test fail_launch_with_the_rest_in_a_second_lock() fail {
  let second = lock_output(
    test_vesting_hash,
    bundle(800_000),
    800_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([minimal_lock(), second, fee_output()]))
}

test fail_launch_with_sale_holding_less_than_the_rest() fail {
  // The datum still records the rest (800_000): only the holding is short.
  let sale = sale_output_with(sale_datum(), 799_999)
  run(launch_tx([minimal_lock(), sale, fee_output()]))
}

test fail_launch_with_sale_at_another_script() fail {
  let elsewhere = Output {
    ..sale(),
    address: address.from_script(
      #"55555555555555555555555555555555555555555555555555555555",
    ),
  }
  run(launch_tx([minimal_lock(), elsewhere, fee_output()]))
}

test fail_launch_with_sale_without_datum() fail {
  run(
    launch_tx(
      [minimal_lock(), Output { ..sale(), datum: NoDatum }, fee_output()],
    ),
  )
}

test fail_launch_with_a_foreign_token_in_the_sale() fail {
  let junk = Output {
    ..sale(),
    value: sale().value |> assets.add(test_settings_policy, "junk", 1),
  }
  run(launch_tx([minimal_lock(), junk, fee_output()]))
}

test fail_launch_with_reference_script_on_the_sale() fail {
  run(
    launch_tx(
      [
        minimal_lock(),
        Output { ..sale(), reference_script: Some(test_sale_hash) },
        fee_output(),
      ],
    ),
  )
}

// ---- The sale datum

test fail_launch_with_sale_of_another_policy() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), policy_id: test_settings_policy },
    ),
  )
}

test fail_launch_with_sale_of_another_asset_name() fail {
  run(
    launch_with_sale(SaleDatum { ..sale_datum(), asset_name: "second token" }),
  )
}

// At the lowest raise floor (1 lovelace). Since the raise floor must be
// positive, a price of zero or less also fails it: `price > 0` is kept as an
// explicit guard.

test fail_launch_with_zero_price() fail {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), price: 0 }),
    Floors { ..floors(), min_raise: 1 },
  )
}

test fail_launch_with_negative_price() fail {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), price: -1 }),
    Floors { ..floors(), min_raise: 1 },
  )
}

/// The raise floor is the deployment's choice: at 1 lovelace, a price of 1 is
/// accepted. The policy only rejects a floor of zero or less.
test success_launch_with_the_smallest_price_at_the_lowest_raise_floor() {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), price: 1 }),
    Floors { ..floors(), min_raise: 1 },
  )
}

test fail_launch_with_proceeds_to_another_beneficiary() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), beneficiary: VerificationKey(test_other_key) },
    ),
  )
}

// ---- What a sale raises (JD-A-001 / JD-B-001)

/// The judges' exploit: a dust price lets the team buy the whole rest itself
/// for about nothing.
test fail_launch_with_a_dust_price() fail {
  run(launch_with_sale(SaleDatum { ..sale_datum(), price: 1 }))
}

/// 800_000 units at 1_500 raise exactly 1_200 ada.
test success_launch_raising_exactly_the_minimum() {
  run_with(good_launch(), Floors { ..floors(), min_raise: 1_200_000_000 })
}

test fail_launch_raising_one_lovelace_less_than_the_minimum() fail {
  run_with(good_launch(), Floors { ..floors(), min_raise: 1_200_000_001 })
}

/// The floor is on the whole raise, not per unit: with a per-unit floor, a
/// launcher would mint a tiny supply. 8 units at 1_500 raise 12_000 lovelace.
test fail_launch_selling_a_tiny_supply() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(2),
    2,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  let sale = sale_output_with(
    SaleDatum { ..sale_datum(), for_sale: 8, max_buy_bps: bps_denominator },
    8,
  )
  let tx = launch_tx([lock, sale, fee_output()])
  run_with(
    Transaction {
      ..tx,
      mint: assets.from_asset(test_policy_id, test_token_name, 10),
    },
    Floors { ..floors(), max_buy_bps: bps_denominator },
  )
}

/// The same tiny launch is accepted where the floor allows it.
test success_launch_selling_a_tiny_supply_without_raise_floor() {
  let lock = lock_output(
    test_vesting_hash,
    bundle(2),
    2,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  let sale = sale_output_with(
    SaleDatum { ..sale_datum(), for_sale: 8, max_buy_bps: bps_denominator },
    8,
  )
  let tx = launch_tx([lock, sale, fee_output()])
  run_with(
    Transaction {
      ..tx,
      mint: assets.from_asset(test_policy_id, test_token_name, 10),
    },
    Floors { ..floors(), max_buy_bps: bps_denominator, min_raise: 12_000 },
  )
}

// ---- What the sale records it was opened with

test fail_launch_with_sale_recording_more_than_the_rest() fail {
  run(launch_with_sale(SaleDatum { ..sale_datum(), for_sale: 800_001 }))
}

test fail_launch_with_sale_recording_less_than_the_rest() fail {
  run(launch_with_sale(SaleDatum { ..sale_datum(), for_sale: 799_999 }))
}

// ---- The opening delay

/// Opens exactly `min_sale_delay_ms` after the launch's upper bound.
test success_launch_with_the_sale_opening_at_the_delay() {
  run(good_launch())
}

test success_launch_with_the_sale_opening_after_the_delay() {
  run(
    launch_with_sale(
      SaleDatum {
        ..sale_datum(),
        sale_start: test_valid_until + test_min_sale_delay_ms + 1,
      },
    ),
  )
}

test fail_launch_with_the_sale_opening_before_the_delay() fail {
  run(
    launch_with_sale(
      SaleDatum {
        ..sale_datum(),
        sale_start: test_valid_until + test_min_sale_delay_ms - 1,
      },
    ),
  )
}

/// The judges' chained self-buy needs a sale open in the launch's own block.
test fail_launch_with_the_sale_open_at_launch() fail {
  run(launch_with_sale(SaleDatum { ..sale_datum(), sale_start: 0 }))
}

// ---- The purchase cap

test fail_launch_with_sale_cap_above_the_launchpads() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), max_buy_bps: test_max_buy_bps + 1 },
    ),
  )
}

test fail_launch_with_sale_cap_below_the_launchpads() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), max_buy_bps: test_max_buy_bps - 1 },
    ),
  )
}

fn launch_with_cap(cap: Int) -> Bool {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), max_buy_bps: cap }),
    Floors { ..floors(), max_buy_bps: cap },
  )
}

test success_launch_with_a_one_bps_cap() {
  launch_with_cap(1)
}

test success_launch_without_cap() {
  launch_with_cap(bps_denominator)
}

test fail_launch_with_a_zero_cap() fail {
  launch_with_cap(0)
}

test fail_launch_with_a_cap_above_100_percent() fail {
  launch_with_cap(bps_denominator + 1)
}

/// A launchpad deployed with a zero cap is broken: it launches nothing, even
/// a token whose whole supply is locked.
test fail_launch_locking_the_whole_supply_under_a_zero_cap_floor() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(test_supply),
    test_supply,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run_with(
    launch_tx([lock, fee_output()]),
    Floors { ..floors(), max_buy_bps: 0 },
  )
}

/// A team lock leaving `rest` units, sold at `price`.
fn launch_selling(rest: Int, price: Int) -> Transaction {
  let locked = test_supply - rest
  let lock = lock_output(
    test_vesting_hash,
    bundle(locked),
    locked,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  let sale = sale_output_with(
    SaleDatum { ..sale_datum(), price, for_sale: rest },
    rest,
  )
  launch_tx([lock, sale, fee_output()])
}

/// 1% of 100 units is one unit per purchase; the raise is exactly 1_000 ada.
test success_launch_with_one_unit_buyable_per_purchase() {
  run(launch_selling(100, 10_000_000))
}

/// 1% of 99 units is less than one: nobody could ever buy.
test fail_launch_with_no_unit_buyable_per_purchase() fail {
  run(launch_selling(99, 10_101_011))
}

// ---- The proceeds duration

test success_launch_with_proceeds_vesting_longer_than_the_floor() {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), proceeds_duration: test_min_vesting_ms + 1 },
    ),
  )
}

test fail_launch_with_proceeds_vesting_too_short() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), proceeds_duration: test_min_vesting_ms - 1 },
    ),
  )
}

test fail_launch_with_zero_length_proceeds_even_without_duration_floor() fail {
  let tx = launch_with_sale(SaleDatum { ..sale_datum(), proceeds_duration: 0 })
  run_with_floors(tx, test_min_locked_bps, 0)
}

// ---- Unsold tokens cannot be freed before the team's own tokens vest

/// A team lock 10 ms longer than the floor.
fn long_lock() -> Output {
  lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms + 10,
  )
}

fn launch_with_long_lock(close_after: Int) -> Transaction {
  let sale = sale_output_with(
    SaleDatum { ..sale_datum(), close_after },
    800_000,
  )
  launch_tx([long_lock(), sale, fee_output()])
}

/// The sale could be closed, and its unsold tokens taken, 1 ms before the
/// team lock has fully vested.
test fail_launch_with_close_before_the_team_lock_ends() fail {
  run(launch_with_long_lock(test_valid_until + test_min_vesting_ms + 9))
}

test success_launch_with_close_when_the_team_lock_ends() {
  run(launch_with_long_lock(test_valid_until + test_min_vesting_ms + 10))
}

test success_launch_with_close_after_the_team_lock_ends() {
  run(launch_with_long_lock(test_valid_until + test_min_vesting_ms + 11))
}

test fail_launch_with_sale_fee_below_settings() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), fee_bps: test_sale_fee_bps - 1 },
    ),
  )
}

test fail_launch_with_sale_fee_above_settings() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), fee_bps: test_sale_fee_bps + 1 },
    ),
  )
}

test fail_launch_with_sale_fee_to_another_treasury() fail {
  run(
    launch_with_sale(
      SaleDatum {
        ..sale_datum(),
        treasury: address.from_verification_key(test_other_key),
      },
    ),
  )
}

test success_launch_with_a_free_sale_when_settings_say_so() {
  let tx = launch_with_sale(SaleDatum { ..sale_datum(), fee_bps: 0 })
  run(Transaction { ..tx, reference_inputs: [settings_with(False, 0)] })
}

/// A misconfigured Settings instance cannot impose a fee above 100%.
test fail_launch_with_sale_fee_above_100_percent() fail {
  let tx = launch_with_sale(SaleDatum { ..sale_datum(), fee_bps: 10_001 })
  run(Transaction { ..tx, reference_inputs: [settings_with(False, 10_001)] })
}

test fail_launch_with_negative_sale_fee() fail {
  let tx = launch_with_sale(SaleDatum { ..sale_datum(), fee_bps: -1 })
  run(Transaction { ..tx, reference_inputs: [settings_with(False, -1)] })
}

// ---- Deployments that would undo the floors (round 2)

/// The judges' exploit (JD-A-003 / JD-B-002): a launchpad deployed with a
/// negative opening delay accepts a sale that opens before the launch's upper
/// bound, so the team can chain a purchase into its own launch block again.
test fail_launch_on_a_launchpad_with_a_negative_opening_delay() fail {
  run_with(
    launch_with_sale(
      SaleDatum { ..sale_datum(), sale_start: test_valid_until - 20_000 },
    ),
    Floors { ..floors(), min_sale_delay_ms: -20_000 },
  )
}

/// The judges' exploit (JD-A-003 / JD-B-002): a launchpad deployed without a
/// raise floor accepts a dust price, and the team buys the rest for nothing.
test fail_launch_with_a_dust_price_on_a_launchpad_without_raise_floor() fail {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), price: 1 }),
    Floors { ..floors(), min_raise: 0 },
  )
}

/// Live settings paying the launch and sale fees to `treasury`.
fn settings_paying(treasury: Address) -> Input {
  let current: Data = LaunchSettings {
    params: LaunchParams {
      pause_protocol: False,
      launch_fee: test_launch_fee,
      treasury,
      sale_fee_bps: test_sale_fee_bps,
    },
  }
  Input {
    ..settings_input(False),
    output: Output {
      ..settings_input(False).output,
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
    },
  }
}

/// A launch under Settings whose treasury is `treasury`, paying its fee there.
fn launch_paying(treasury: Address) -> Transaction {
  let sale = sale_output_with(SaleDatum { ..sale_datum(), treasury }, 800_000)
  let fee = Output { ..fee_output(), address: treasury }
  Transaction {
    ..launch_tx([minimal_lock(), sale, fee]),
    reference_inputs: [settings_paying(treasury)],
  }
}

/// The judges' exploit (JD-A-002): with the treasury at the sale script, the
/// fee output of every purchase is a second output at the sale script, so no
/// purchase can ever pass and the sale is frozen until `close_after`.
test fail_launch_with_the_treasury_at_the_sale_script() fail {
  run(launch_paying(address.from_script(test_sale_hash)))
}

/// A deployment with the shortest opening delay (1 ms) still launches.
test success_launch_on_a_launchpad_with_the_shortest_opening_delay() {
  run_with(
    launch_with_sale(
      SaleDatum { ..sale_datum(), sale_start: test_valid_until + 1 },
    ),
    Floors { ..floors(), min_sale_delay_ms: 1 },
  )
}

test fail_launch_on_a_launchpad_without_opening_delay() fail {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), sale_start: test_valid_until }),
    Floors { ..floors(), min_sale_delay_ms: 0 },
  )
}

/// The floors are checked whatever the launch: a launchpad deployed without
/// a raise floor launches nothing, even a token whose whole supply is locked.
test fail_launch_locking_the_whole_supply_on_a_launchpad_without_raise_floor() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(test_supply),
    test_supply,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run_with(launch_tx([lock, fee_output()]), Floors { ..floors(), min_raise: 0 })
}

/// A treasury at the sale script under a stake credential is still at the
/// sale script.
test fail_launch_with_the_treasury_at_the_staked_sale_script() fail {
  run(
    launch_paying(
      address.from_script(test_sale_hash)
        |> address.with_delegation_key(test_other_key),
    ),
  )
}

/// A treasury at another script, or staked with the sale script's hash, is
/// fine.
test success_launch_with_the_treasury_at_another_script() {
  run(launch_paying(address.from_script(test_other_key)))
}

test success_launch_with_the_treasury_staked_with_the_sale_script() {
  run(
    launch_paying(
      address.from_verification_key(test_treasury_key)
        |> address.with_delegation_script(test_sale_hash),
    ),
  )
}

// ---- The release ramp

/// A launch whose sale datum and launchpad both have the ramp `ramp`.
fn launch_with_ramp(ramp: Int) -> Bool {
  run_with(
    launch_with_sale(SaleDatum { ..sale_datum(), sale_ramp_ms: ramp }),
    Floors { ..floors(), sale_ramp_ms: ramp },
  )
}

test success_launch_with_the_shortest_ramp() {
  launch_with_ramp(1)
}

/// Without a ramp, the sale could sell out in one block again.
test fail_launch_without_ramp() fail {
  launch_with_ramp(0)
}

test fail_launch_with_a_negative_ramp() fail {
  launch_with_ramp(-1)
}

test fail_launch_with_sale_ramp_shorter_than_the_launchpads() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), sale_ramp_ms: test_sale_ramp_ms - 1 },
    ),
  )
}

test fail_launch_with_sale_ramp_longer_than_the_launchpads() fail {
  run(
    launch_with_sale(
      SaleDatum { ..sale_datum(), sale_ramp_ms: test_sale_ramp_ms + 1 },
    ),
  )
}

/// A launchpad deployed without a ramp launches nothing, even a token whose
/// whole supply is locked.
test fail_launch_locking_the_whole_supply_on_a_launchpad_without_ramp() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(test_supply),
    test_supply,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run_with(
    launch_tx([lock, fee_output()]),
    Floors { ..floors(), sale_ramp_ms: 0 },
  )
}
