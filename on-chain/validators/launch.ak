use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Script, VerificationKey}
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

// The rugproof launch policy: a token can only come into existence if, in the
// very transaction that mints it, the team's share is locked in the
// contracts-library linear vesting contract.
//
// The policy is one-shot (bound to a UTxO that can be spent only once), so the
// whole supply is minted in a single transaction and can never grow. Whoever
// holds a token of this policy therefore knows, without trusting anyone, that
// at least `min_locked_bps` of the supply was locked for at least
// `min_vesting_ms` when the token was created.

/// Basis points denominator: 10_000 bps = 100%.
const bps_denominator = 10_000

/// `settings_policy` / `settings_token_name` identify the launchpad's Settings
/// instance (pause flag, fee and treasury). `vesting_hash` is the script hash
/// of the contracts-library linear vesting validator. `min_locked_bps` and
/// `min_vesting_ms` are the anti-rug floors; being parameters, they are part of
/// the policy id and nobody can change them afterwards. `utxo_ref` makes the
/// policy one-shot.
validator launch(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
  min_locked_bps: Int,
  min_vesting_ms: Int,
  utxo_ref: OutputReference,
) {
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, outputs, mint, validity_range, .. } = tx
    let LaunchParams { pause_protocol, launch_fee, treasury } = launch_settings.read(
      tx,
      settings_policy,
      settings_token_name,
    )
    // One asset name only: the launched token.
    expect [Pair(token_name, supply)] = mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    // Scripts cannot read a clock. The transaction is only valid before the
    // upper bound of its validity range, so that bound is the latest "now".
    expect Finite(valid_until) = validity_range.upper_bound.bound_type
    let fee_tag: Data = policy_id
    and {
      !pause_protocol,
      list.any(inputs, fn(input) { input.output_reference == utxo_ref }),
      supply > 0,
      list.any(
        outputs,
        fn(output) {
          is_team_lock(
            output,
            vesting_hash,
            policy_id,
            token_name,
            supply,
            min_locked_bps,
            min_vesting_ms,
            valid_until,
          )
        },
      ),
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

/// Does `output` lock enough of the launched token in the vesting contract,
/// for long enough, starting no earlier than the launch itself?
fn is_team_lock(
  output: Output,
  vesting_hash: ScriptHash,
  policy_id: PolicyId,
  token_name: AssetName,
  supply: Int,
  min_locked_bps: Int,
  min_vesting_ms: Int,
  valid_until: Int,
) -> Bool {
  if output.address.payment_credential == Script(vesting_hash) {
    when output.datum is {
      InlineDatum(data) ->
        if data
        is VestingDatum { vesting, start_time, end_time, recovery_time, .. }: VestingDatum {
          when vesting is {
            // The schedule covers the launched token and nothing else, and the
            // output holds exactly what the schedule releases: less would block
            // claims, more would not be protected by the schedule.
            [VestedAsset { policy, name, total: locked }] -> and {
                policy == policy_id,
                name == token_name,
                assets.quantity_of(output.value, policy_id, token_name) == locked,
                locked * bps_denominator >= supply * min_locked_bps,
                // Vesting cannot have started before the launch...
                start_time >= valid_until,
                // ...and lasts at least the minimum duration.
                end_time - start_time >= min_vesting_ms,
                // Whatever floors the policy was deployed with, the lock is
                // well-formed for the vesting contract: something is locked and the
                // schedule has a length, so it can be claimed, and the locker can
                // only recover what is left after it ends.
                locked > 0,
                end_time > start_time,
                recovery_time > end_time,
              }
            _ -> False
          }
        } else {
          False
        }
      _ -> False
    }
  } else {
    False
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

const test_supply = 1_000_000

/// 20% of the supply.
const test_min_locked_bps = 2_000

/// 180 days.
const test_min_vesting_ms = 15_552_000_000

const test_launch_fee = 5_000_000

/// Upper bound of the launch transaction's validity range.
const test_valid_until = 1_700_000_000_000

fn treasury() -> Address {
  address.from_verification_key(test_treasury_key)
}

fn settings_input(pause_protocol: Bool) -> Input {
  let current: Data = LaunchSettings {
    params: LaunchParams {
      pause_protocol,
      launch_fee: test_launch_fee,
      treasury: treasury(),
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
        beneficiary: VerificationKey(test_team_key),
        locker: VerificationKey(test_team_key),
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

fn run(tx: Transaction) -> Bool {
  run_with_floors(tx, test_min_locked_bps, test_min_vesting_ms)
}

fn run_with_floors(
  tx: Transaction,
  min_locked_bps: Int,
  min_vesting_ms: Int,
) -> Bool {
  let redeemer: Data = Void
  launch.mint(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    min_locked_bps,
    min_vesting_ms,
    mock_output_reference(0),
    redeemer,
    test_policy_id,
    tx,
  )
}

test success_launch_at_the_floors() {
  run(launch_tx([minimal_lock(), fee_output()]))
}

test fail_launch_without_param_utxo() fail {
  let tx = launch_tx([minimal_lock(), fee_output()])
  run(Transaction { ..tx, inputs: [mock_input(mock_output_reference(1))] })
}

test fail_launch_with_two_asset_names() fail {
  let tx = launch_tx([minimal_lock(), fee_output()])
  run(
    Transaction {
      ..tx,
      mint: tx.mint |> assets.add(test_policy_id, "second token", 1),
    },
  )
}

test fail_burn() fail {
  let tx = launch_tx([minimal_lock(), fee_output()])
  run(
    Transaction {
      ..tx,
      mint: assets.from_asset(test_policy_id, test_token_name, -1),
    },
  )
}

test fail_launch_without_lock() fail {
  run(launch_tx([fee_output()]))
}

test fail_launch_with_lock_below_minimum_share() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(199_999),
    199_999,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_lock_holding_less_than_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    199_999,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_lock_holding_more_than_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_001,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_vesting_too_short() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms - 1,
  )
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_backdated_vesting() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until - 1,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_without_validity_upper_bound() fail {
  let tx = launch_tx([minimal_lock(), fee_output()])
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
  run(launch_tx([lock, fee_output()]))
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
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_lock_without_datum() fail {
  let lock = Output { ..minimal_lock(), datum: NoDatum }
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_when_paused() fail {
  let tx = launch_tx([minimal_lock(), fee_output()])
  run(Transaction { ..tx, reference_inputs: [settings_input(True)] })
}

test fail_launch_without_settings_reference() fail {
  let tx = launch_tx([minimal_lock(), fee_output()])
  run(Transaction { ..tx, reference_inputs: [] })
}

test fail_launch_without_fee() fail {
  run(launch_tx([minimal_lock()]))
}

test fail_launch_with_fee_too_low() fail {
  let fee = Output {
    ..fee_output(),
    value: assets.from_lovelace(test_launch_fee - 1),
  }
  run(launch_tx([minimal_lock(), fee]))
}

test fail_launch_with_untagged_fee() fail {
  let fee = Output { ..fee_output(), datum: NoDatum }
  run(launch_tx([minimal_lock(), fee]))
}

test fail_launch_with_fee_to_another_address() fail {
  let fee = Output {
    ..fee_output(),
    address: address.from_verification_key(test_team_key),
  }
  run(launch_tx([minimal_lock(), fee]))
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
  run_with_floors(launch_tx([lock, fee_output()]), 0, test_min_vesting_ms)
}

test fail_launch_with_zero_length_vesting_even_without_duration_floor() fail {
  let lock = lock_output(
    test_vesting_hash,
    bundle(200_000),
    200_000,
    test_valid_until,
    test_valid_until,
  )
  run_with_floors(launch_tx([lock, fee_output()]), test_min_locked_bps, 0)
}

test fail_launch_with_recovery_not_after_vesting_ends() fail {
  let end = test_valid_until + test_min_vesting_ms
  let lock = Output {
    ..minimal_lock(),
    datum: InlineDatum(
      VestingDatum {
        beneficiary: VerificationKey(test_team_key),
        locker: VerificationKey(test_team_key),
        vesting: bundle(200_000),
        start_time: test_valid_until,
        end_time: end,
        recovery_time: end,
      },
    ),
  }
  run(launch_tx([lock, fee_output()]))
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
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_two_assets_scheduled() fail {
  let lock = lock_output(
    test_vesting_hash,
    [VestedAsset { policy: "", name: "", total: 2_000_000 }, ..bundle(200_000)],
    200_000,
    test_valid_until,
    test_valid_until + test_min_vesting_ms,
  )
  run(launch_tx([lock, fee_output()]))
}

test fail_launch_with_fee_tagged_for_another_launch() fail {
  let tag: Data = test_settings_policy
  let fee = Output { ..fee_output(), datum: InlineDatum(tag) }
  run(launch_tx([minimal_lock(), fee]))
}

test success_launch_with_the_smallest_lock_at_zero_floors() {
  let lock = lock_output(
    test_vesting_hash,
    bundle(1),
    1,
    test_valid_until,
    test_valid_until + 1,
  )
  run_with_floors(launch_tx([lock, fee_output()]), 0, 0)
}
