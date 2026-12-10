use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/authorization
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use helpers.{mock_output_reference, test_policy_id, test_token_name}
use sale_types.{
  Buy, Close, SaleDatum, SaleRedeemer, bps_denominator, max_buy_validity_ms,
}

// The rugproof public sale: the part of a launched token's supply that the team
// does not lock is sold from one script UTxO at a fixed price, from a public
// opening time on, released linearly over a ramp, in capped purchases. The
// ada buyers pay never reaches the
// team directly: every purchase locks it in the contracts-library linear
// vesting contract, for the team, for the full proceeds duration counted from
// the purchase. Nobody, including the launchpad's admin, can change a sale.

/// `vesting_hash` is the script hash of the contracts-library linear vesting
/// validator, where purchases lock their proceeds.
validator sale(vesting_hash: ScriptHash) {
  spend(
    datum: Option<SaleDatum>,
    redeemer: SaleRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(terms) = datum
    expect Some(Input { output: own_input, .. }) = find_input(
      tx.inputs,
      own_ref,
    )
    when redeemer is {
      Buy { amount } -> validate_buy(terms, amount, own_input, vesting_hash, tx)
      Close -> validate_close(terms, tx)
    }
  }

  else(_) {
    fail
  }
}

/// A purchase of `amount` units from the sale UTxO `own_input`.
fn validate_buy(
  terms: SaleDatum,
  amount: Int,
  own_input: Output,
  vesting_hash: ScriptHash,
  tx: Transaction,
) -> Bool {
  let Transaction { inputs, outputs, validity_range, .. } = tx
  // Scripts cannot read a clock. The transaction can only be included inside
  // its validity range, so its lower bound is the earliest "now" and its upper
  // bound the latest.
  expect Finite(now_from) = validity_range.lower_bound.bound_type
  expect Finite(now_to) = validity_range.upper_bound.bound_type
  let own_address = own_input.address
  let at_sale_script = fn(output: Output) {
    output.address.payment_credential == own_address.payment_credential
  }
  let remaining = assets.quantity_of(
    own_input.value,
    terms.policy_id,
    terms.asset_name,
  )
  let cost = amount * terms.price
  // Units sold since the launch once this purchase is made: what was put up
  // for sale less what the continuation keeps.
  let sold_after = terms.for_sale - ( remaining - amount )
  // Time since the opening, at the earliest the purchase can be included.
  let elapsed = now_from - terms.sale_start
  // The sale state is stored once, inline, and never changes.
  expect InlineDatum(_) = own_input.datum
  // One sale UTxO per transaction, whatever its stake credential. A second
  // one could otherwise be "paid" with the same proceeds and fee outputs
  // (double satisfaction).
  expect [_] = list.filter(inputs, fn(input) { at_sale_script(input.output) })
  // Exactly one output goes back to the sale script: the continuation.
  expect [continuation] = list.filter(outputs, at_sale_script)
  and {
    terms.price > 0,
    amount > 0,
    amount <= remaining,
    // The sale is open: the transaction cannot be included before
    // `sale_start`.
    now_from >= terms.sale_start,
    // Released so far: whatever the number of purchases (they can chain in
    // one block), at most the elapsed share of the ramp has been sold in
    // total, counting this purchase. `now_from` is the buyer's choice, but
    // the transaction cannot be included before it. Without division:
    // sold_after / for_sale <= elapsed / sale_ramp_ms.
    sold_after * terms.sale_ramp_ms <= terms.for_sale * elapsed,
    // At most `max_buy_bps` of what was put up for sale, per transaction.
    amount * bps_denominator <= terms.for_sale * terms.max_buy_bps,
    // The continuation is the same sale: same full address (payment and stake
    // credential), same inline datum, no reference script...
    continuation.address == own_address,
    continuation.datum == own_input.datum,
    continuation.reference_script == None,
    // ...holding every token it held, less exactly the units bought, and at
    // least its ada.
    assets.without_lovelace(continuation.value) == (
      assets.without_lovelace(own_input.value)
        |> assets.add(terms.policy_id, terms.asset_name, -amount)
    ),
    assets.lovelace_of(continuation.value) >= assets.lovelace_of(
      own_input.value,
    ),
    // The buyer locks the price for the team, vesting for the full proceeds
    // duration from the purchase.
    list.any(
      outputs,
      fn(output) {
        is_proceeds_lock(
          output,
          terms,
          cost,
          Window { now_from, now_to },
          own_address,
          vesting_hash,
          inputs,
        )
      },
    ),
    // The buyer pays the launchpad's fee on top, rounded up.
    pays_fee(outputs, terms, cost),
  }
}

/// The finite bounds of a purchase's validity range.
type Window {
  now_from: Int,
  now_to: Int,
}

/// Does `output` lock at least `cost` lovelace, and nothing else, in the
/// contracts-library linear vesting for the sale's beneficiary, vesting over
/// exactly `proceeds_duration` from no earlier than the purchase?
fn is_proceeds_lock(
  output: Output,
  terms: SaleDatum,
  cost: Int,
  window: Window,
  sale_address: Address,
  vesting_hash: ScriptHash,
  inputs: List<Input>,
) -> Bool {
  and {
    // At the vesting script, staked like the sale UTxO: the launcher chose
    // that, the buyer does not get to.
    output.address == Address {
      payment_credential: Script(vesting_hash),
      stake_credential: sale_address.stake_credential,
    },
    // Only ada, all of it under the schedule: lovelace beyond the scheduled
    // total could be claimed at once by the beneficiary.
    assets.without_lovelace(output.value) == assets.zero,
    output.reference_script == None,
    // Not the continuation of a vesting UTxO spent in the same transaction:
    // ada that was already locked cannot pay for new tokens.
    !list.any(
      inputs,
      fn(input) {
        and {
          input.output.address == output.address,
          input.output.datum == output.datum,
        }
      },
    ),
    when output.datum is {
      InlineDatum(data) ->
        if data
        is VestingDatum {
          beneficiary,
          locker,
          vesting,
          start_time,
          end_time,
          recovery_time,
        }: VestingDatum {
          when vesting is {
            [VestedAsset { policy, name, total }] -> and {
                policy == assets.ada_policy_id,
                name == assets.ada_asset_name,
                total >= cost,
                assets.lovelace_of(output.value) == total,
                beneficiary == terms.beneficiary,
                // The team is the locker too, so nobody else can ever take the
                // proceeds back.
                locker == terms.beneficiary,
                // Nothing vests before the purchase can have happened...
                start_time >= window.now_to,
                // ...nor starts later than a day after it could have (which
                // also bounds the validity range), so a buyer cannot push the
                // team's proceeds into the far future...
                start_time <= window.now_from + max_buy_validity_ms,
                // ...and every purchase vests over the full duration.
                end_time - start_time == terms.proceeds_duration,
                recovery_time > end_time,
              }
            _ -> False
          }
        } else {
          False
        }
      _ -> False
    },
  }
}

/// Is the purchase fee, `cost * fee_bps / 10_000` rounded up, paid to the
/// treasury, tagged with the token's policy id?
fn pays_fee(outputs: List<Output>, terms: SaleDatum, cost: Int) -> Bool {
  if terms.fee_bps > 0 {
    let tag: Data = terms.policy_id
    list.any(
      outputs,
      fn(output) {
        let paid = assets.lovelace_of(output.value)
        and {
          output.address == terms.treasury,
          // paid >= ceil(cost * fee_bps / 10_000), without dividing.
          paid * bps_denominator >= cost * terms.fee_bps,
          output.datum == InlineDatum(tag),
        }
      },
    )
  } else {
    True
  }
}

/// After `close_after` (no earlier than the end of the team lock), the
/// beneficiary takes what is left.
fn validate_close(terms: SaleDatum, tx: Transaction) -> Bool {
  let Transaction { validity_range, extra_signatories, withdrawals, .. } = tx
  and {
    authorization.is_authorized(
      terms.beneficiary,
      extra_signatories,
      withdrawals,
    ),
    // `now` is the validity range's finite lower bound: the transaction
    // cannot be included before it, so the sale is over.
    interval.is_entirely_after(validity_range, terms.close_after),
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

const test_other_key =
  #"55555555555555555555555555555555555555555555555555555555"

const test_sale_hash =
  #"66666666666666666666666666666666666666666666666666666666"

const test_stake_key =
  #"77777777777777777777777777777777777777777777777777777777"

const test_foreign_policy =
  #"88888888888888888888888888888888888888888888888888888888"

/// When the sale opens: one hour after a launch valid until 1_700_000_000_000.
const test_sale_start = 1_700_003_600_000

/// The sale is released linearly over 7 days from its opening: 800_000 units
/// over 604_800_000 ms, one unit every 756 ms, a capped purchase (1%) every
/// 6_048_000 ms.
const test_sale_ramp_ms = 604_800_000

/// 180 days.
const test_proceeds_duration = 15_552_000_000

/// When the sale may be closed: when a 180-day team lock from the launch ends.
const test_close_after = 1_715_552_000_000

/// The default purchase's validity range: from a minute after the ramp has
/// released the whole sale (`test_sale_start + test_sale_ramp_ms + 60_000`),
/// for ten minutes, so the rules other than the ramp are tested on their own.
/// The ramp has its own tests below.
const test_buy_from = 1_700_608_460_000

const test_buy_to = 1_700_609_060_000

/// Units put up for sale at launch.
const test_for_sale = 800_000

/// 1% of the sale per purchase: at most 8_000 units.
const test_max_buy_bps = 100

const test_cap = 8_000

/// Lovelace per unit.
const test_price = 1_500

/// 1%.
const test_fee_bps = 100

/// Units left in the sale UTxO before the purchase.
const test_remaining = 800_000

/// Lovelace in the sale UTxO.
const test_sale_lovelace = 2_000_000

/// Units bought by the default purchase: costs 1_500_000 lovelace, fee 15_000.
const test_amount = 1_000

fn treasury() -> Address {
  address.from_verification_key(test_treasury_key)
}

fn team() -> Credential {
  VerificationKey(test_team_key)
}

fn sale_datum() -> SaleDatum {
  SaleDatum {
    policy_id: test_policy_id,
    asset_name: test_token_name,
    price: test_price,
    for_sale: test_for_sale,
    max_buy_bps: test_max_buy_bps,
    sale_ramp_ms: test_sale_ramp_ms,
    sale_start: test_sale_start,
    beneficiary: team(),
    proceeds_duration: test_proceeds_duration,
    close_after: test_close_after,
    fee_bps: test_fee_bps,
    treasury: treasury(),
  }
}

fn sale_address() -> Address {
  address.from_script(test_sale_hash)
}

fn sale_value(tokens: Int, lovelace: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(test_policy_id, test_token_name, tokens)
}

/// The sale UTxO being spent, at output reference index 1.
fn sale_input_at(address: Address, datum: SaleDatum) -> Input {
  sale_input_holding(address, datum, test_remaining)
}

/// The sale UTxO being spent, holding `remaining` units.
fn sale_input_holding(
  address: Address,
  datum: SaleDatum,
  remaining: Int,
) -> Input {
  Input {
    output_reference: mock_output_reference(1),
    output: Output {
      address,
      value: sale_value(remaining, test_sale_lovelace),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn sale_input() -> Input {
  sale_input_at(sale_address(), sale_datum())
}

/// What a correct purchase of `amount` leaves at the sale script.
fn continuation(amount: Int) -> Output {
  Output {
    address: sale_address(),
    value: sale_value(test_remaining - amount, test_sale_lovelace),
    datum: InlineDatum(sale_datum()),
    reference_script: None,
  }
}

/// The proceeds of a purchase valid until `test_buy_to`: vesting for exactly
/// the proceeds duration from then.
fn proceeds_datum(total: Int) -> VestingDatum {
  proceeds_datum_from(total, test_buy_to)
}

fn proceeds_datum_from(total: Int, start: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: team(),
    locker: team(),
    vesting: [VestedAsset { policy: "", name: "", total }],
    start_time: start,
    end_time: start + test_proceeds_duration,
    recovery_time: start + test_proceeds_duration + 1,
  }
}

/// A vesting lock at the library script holding `held` lovelace under `datum`.
fn proceeds_output(datum: VestingDatum, held: Int) -> Output {
  Output {
    address: address.from_script(test_vesting_hash),
    value: assets.from_lovelace(held),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The proceeds of a correct purchase of `amount` at `test_price`.
fn proceeds(amount: Int) -> Output {
  proceeds_output(proceeds_datum(amount * test_price), amount * test_price)
}

fn fee_output(lovelace: Int) -> Output {
  let tag: Data = test_policy_id
  Output {
    address: treasury(),
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

/// The fee of the default purchase: 1% of 1_500_000.
fn fee() -> Output {
  fee_output(15_000)
}

/// A buyer's own UTxO, paying for the purchase.
fn buyer_input() -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address.from_verification_key(test_other_key),
      value: assets.from_lovelace(10_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// A purchase valid from `test_buy_from` to `test_buy_to`.
fn buy_tx(inputs: List<Input>, outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.between(test_buy_from, test_buy_to),
  }
}

/// The default, correct purchase of `test_amount` units.
fn good_buy() -> Transaction {
  buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), proceeds(test_amount), fee()],
  )
}

fn run_with(datum: SaleDatum, redeemer: SaleRedeemer, tx: Transaction) -> Bool {
  sale.spend(
    test_vesting_hash,
    Some(datum),
    redeemer,
    mock_output_reference(1),
    tx,
  )
}

fn buy(amount: Int, tx: Transaction) -> Bool {
  run_with(sale_datum(), Buy { amount }, tx)
}

fn close(tx: Transaction) -> Bool {
  run_with(sale_datum(), Close, tx)
}

// ---- Buy: accepted

test success_buy() {
  buy(test_amount, good_buy())
}

/// The last 5_000 units, under the cap.
test success_buy_the_last_units() {
  let input = sale_input_holding(sale_address(), sale_datum(), 5_000)
  let cont = Output {
    ..continuation(0),
    value: sale_value(0, test_sale_lovelace),
  }
  let tx = buy_tx(
    [buyer_input(), input],
    [
      cont,
      proceeds(5_000),
      // 1% of 7_500_000.
      fee_output(75_000),
    ],
  )
  buy(5_000, tx)
}

test success_buy_with_outputs_in_any_order() {
  let tx = buy_tx(
    [sale_input(), buyer_input()],
    [fee(), proceeds(test_amount), continuation(test_amount)],
  )
  buy(test_amount, tx)
}

test success_buy_adding_lovelace_to_the_sale() {
  let more = Output {
    ..continuation(test_amount),
    value: sale_value(test_remaining - test_amount, test_sale_lovelace + 1),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [more, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test success_buy_locking_more_than_the_price() {
  let lock = proceeds_output(proceeds_datum(2_000_000), 2_000_000)
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

/// 1% of 1_501 lovelace is 15.01: the buyer pays 16.
test success_buy_with_the_fee_rounded_up() {
  let datum = SaleDatum { ..sale_datum(), price: 1_501 }
  let cont = Output { ..continuation(1), datum: InlineDatum(datum) }
  let input = sale_input_at(sale_address(), datum)
  let lock = proceeds_output(proceeds_datum(1_501), 1_501)
  let tx = buy_tx([buyer_input(), input], [cont, lock, fee_output(16)])
  run_with(datum, Buy { amount: 1 }, tx)
}

test success_buy_from_a_sale_without_fee() {
  let datum = SaleDatum { ..sale_datum(), fee_bps: 0 }
  let cont = Output { ..continuation(test_amount), datum: InlineDatum(datum) }
  let input = sale_input_at(sale_address(), datum)
  let tx = buy_tx([buyer_input(), input], [cont, proceeds(test_amount)])
  run_with(datum, Buy { amount: test_amount }, tx)
}

/// The proceeds are staked like the sale UTxO, which the launcher chose.
test success_buy_from_a_staked_sale() {
  let staked = sale_address() |> address.with_delegation_key(test_stake_key)
  let input = sale_input_at(staked, sale_datum())
  let cont = Output { ..continuation(test_amount), address: staked }
  let lock = Output {
    ..proceeds(test_amount),
    address: address.from_script(test_vesting_hash)
      |> address.with_delegation_key(test_stake_key),
  }
  let tx = buy_tx([buyer_input(), input], [cont, lock, fee()])
  buy(test_amount, tx)
}

// ---- Buy: one sale input (double satisfaction)

/// The classic double satisfaction: two identical sale UTxOs, one
/// continuation, one payment. Each spend would see its own conditions met, and
/// the buyer would walk away with a whole UTxO's tokens for free.
test fail_buy_with_two_sale_inputs() fail {
  let copy = Input {
    ..sale_input(),
    output_reference: mock_output_reference(2),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input(), copy],
    [continuation(test_amount), proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_a_second_sale_input_under_another_stake_credential() fail {
  let staked = sale_address() |> address.with_delegation_key(test_stake_key)
  let other = Input {
    ..sale_input_at(staked, sale_datum()),
    output_reference: mock_output_reference(2),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input(), other],
    [
      continuation(test_amount),
      Output { ..continuation(test_amount), address: staked },
      proceeds(test_amount),
      fee(),
    ],
  )
  buy(test_amount, tx)
}

// ---- Buy: the continuing output

test fail_buy_without_continuation() fail {
  let tx = buy_tx([buyer_input(), sale_input()], [proceeds(test_amount), fee()])
  buy(test_amount, tx)
}

test fail_buy_with_two_outputs_at_the_sale() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [
      continuation(test_amount),
      Output {
        ..continuation(test_amount),
        value: assets.from_lovelace(2_000_000),
      },
      proceeds(test_amount),
      fee(),
    ],
  )
  buy(test_amount, tx)
}

test fail_buy_with_changed_datum() fail {
  let cheaper = SaleDatum { ..sale_datum(), price: 1 }
  let cont = Output { ..continuation(test_amount), datum: InlineDatum(cheaper) }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_continuation_datum_by_hash() fail {
  let cont = Output { ..continuation(test_amount), datum: DatumHash(#"00") }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_continuation_under_another_stake_credential() fail {
  let cont = Output {
    ..continuation(test_amount),
    address: sale_address() |> address.with_delegation_key(test_stake_key),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_continuation_at_another_address() fail {
  let cont = Output {
    ..continuation(test_amount),
    address: address.from_verification_key(test_other_key),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_taking_more_tokens_than_bought() fail {
  let cont = continuation(test_amount + 1)
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_taking_lovelace_from_the_sale() fail {
  let cont = Output {
    ..continuation(test_amount),
    value: sale_value(test_remaining - test_amount, test_sale_lovelace - 1),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_smuggling_a_token_into_the_sale() fail {
  let cont = Output {
    ..continuation(test_amount),
    value: continuation(test_amount).value
      |> assets.add(test_foreign_policy, "junk", 1),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_reference_script_on_the_sale() fail {
  let cont = Output {
    ..continuation(test_amount),
    reference_script: Some(test_sale_hash),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [cont, proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

// ---- Buy: the amount

test fail_buy_nothing() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(0), proceeds_output(proceeds_datum(1), 1), fee_output(1)],
  )
  buy(0, tx)
}

test fail_buy_a_negative_amount() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(-1), proceeds_output(proceeds_datum(1), 1), fee_output(1)],
  )
  buy(-1, tx)
}

test fail_buy_more_than_remains() fail {
  // 5_001 units from a sale holding 5_000: under the cap.
  let input = sale_input_holding(sale_address(), sale_datum(), 5_000)
  let cont = Output {
    ..continuation(0),
    // Not a value the ledger allows in an output; it isolates the rule.
    value: sale_value(-1, test_sale_lovelace),
  }
  let tx = buy_tx(
    [buyer_input(), input],
    [cont, proceeds(5_001), fee_output(5_001 * test_price)],
  )
  buy(5_001, tx)
}

test fail_buy_from_a_sale_without_price() fail {
  let datum = SaleDatum { ..sale_datum(), price: 0 }
  let cont = Output { ..continuation(test_amount), datum: InlineDatum(datum) }
  let input = sale_input_at(sale_address(), datum)
  let tx = buy_tx(
    [buyer_input(), input],
    [cont, proceeds_output(proceeds_datum(2_000_000), 2_000_000), fee()],
  )
  run_with(datum, Buy { amount: test_amount }, tx)
}

test fail_buy_from_a_sale_with_datum_by_hash() fail {
  let input = Input {
    ..sale_input(),
    output: Output { ..sale_input().output, datum: DatumHash(#"00") },
  }
  let cont = Output { ..continuation(test_amount), datum: DatumHash(#"00") }
  let tx = buy_tx([buyer_input(), input], [cont, proceeds(test_amount), fee()])
  buy(test_amount, tx)
}

// ---- Buy: the opening time (JD-A-001 / JD-B-001)

/// The default purchase with validity range `validity`, its proceeds starting
/// at `start`.
fn buy_during(validity: interval.Interval, start: Int) -> Bool {
  let cost = test_amount * test_price
  let tx = Transaction {
    ..buy_tx(
      [buyer_input(), sale_input()],
      [
        continuation(test_amount),
        proceeds_output(proceeds_datum_from(cost, start), cost),
        fee(),
      ],
    ),
    validity_range: validity,
  }
  buy(test_amount, tx)
}

/// The judges' exploit: the team chains a purchase onto its launch, in the
/// launch's block (valid until 1_700_000_000_000), before the public can see
/// the sale.
test fail_buy_chained_into_the_launch_block() fail {
  buy_during(
    interval.between(1_699_999_980_000, 1_700_000_000_000),
    1_700_000_000_000,
  )
}

test fail_buy_before_the_sale_opens() fail {
  buy_during(
    interval.between(test_sale_start - 1, test_sale_start + 600_000),
    test_sale_start + 600_000,
  )
}

/// At the opening itself the ramp has released nothing yet: the first unit
/// can be bought once `sale_ramp_ms / for_sale` has elapsed (see "the release
/// ramp" below).
test fail_buy_as_the_sale_opens() fail {
  buy_during(
    interval.between(test_sale_start, test_sale_start + 600_000),
    test_sale_start + 600_000,
  )
}

/// A purchase from a UTxO at the sale script holding `held` units under the
/// genuine datum, valid from `from` for ten minutes. Anyone can create such a
/// copy; it sells only the tokens its creator put in it (JD-A-003).
fn buy_from_a_copy(held: Int, from: Int) -> Bool {
  let to = from + 600_000
  let cost = test_amount * test_price
  let input = sale_input_holding(sale_address(), sale_datum(), held)
  let cont = Output {
    ..continuation(0),
    value: sale_value(held - test_amount, test_sale_lovelace),
  }
  let tx = Transaction {
    ..buy_tx(
      [buyer_input(), input],
      [cont, proceeds_output(proceeds_datum_from(cost, to), cost), fee()],
    ),
    validity_range: interval.between(from, to),
  }
  buy(test_amount, tx)
}

/// A copy holding more than `for_sale` units is never "sold" in the ramp's
/// sense, so only the opening rule stops it before `sale_start`...
test fail_buy_from_a_copy_before_the_sale_opens() fail {
  buy_from_a_copy(test_for_sale + 10_000, test_sale_start - 1)
}

/// ...and from `sale_start` on it sells its creator's extra units.
test success_buy_from_a_copy_as_the_sale_opens() {
  buy_from_a_copy(test_for_sale + 10_000, test_sale_start)
}

test fail_buy_without_a_lower_bound() fail {
  buy_during(interval.before(test_buy_to), test_buy_to)
}

test fail_buy_without_an_upper_bound() fail {
  buy_during(interval.after(test_buy_from), test_buy_to)
}

/// A validity range wider than a day: the proceeds cannot both start after it
/// ends and within a day of its start.
test fail_buy_valid_for_more_than_a_day() fail {
  let to = test_buy_from + max_buy_validity_ms + 1
  buy_during(interval.between(test_buy_from, to), to)
}

test success_buy_valid_for_exactly_a_day() {
  let to = test_buy_from + max_buy_validity_ms
  buy_during(interval.between(test_buy_from, to), to)
}

// ---- Buy: the cap

/// `amount` units from the full sale, with matching proceeds and fee.
fn buy_units(amount: Int) -> Bool {
  let cost = amount * test_price
  // The fee rounded up.
  let fee = ( cost * test_fee_bps + bps_denominator - 1 ) / bps_denominator
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(amount), proceeds(amount), fee_output(fee)],
  )
  buy(amount, tx)
}

/// The judges' exploit: the whole sale in one purchase.
test fail_buy_the_whole_sale_at_once() fail {
  buy_units(test_remaining)
}

test success_buy_exactly_the_cap() {
  buy_units(test_cap)
}

test fail_buy_one_unit_above_the_cap() fail {
  buy_units(test_cap + 1)
}

/// The cap is a share of what was put up for sale, not of what is left: a
/// nearly sold-out sale still sells up to 8_000 units at once.
test success_buy_the_cap_from_a_nearly_sold_out_sale() {
  let input = sale_input_holding(sale_address(), sale_datum(), 10_000)
  let cont = Output {
    ..continuation(0),
    value: sale_value(10_000 - test_cap, test_sale_lovelace),
  }
  let tx = buy_tx(
    [buyer_input(), input],
    [cont, proceeds(test_cap), fee_output(120_000)],
  )
  buy(test_cap, tx)
}

/// A sale without a cap sells out in one purchase.
test success_buy_the_whole_sale_without_cap() {
  let datum = SaleDatum { ..sale_datum(), max_buy_bps: bps_denominator }
  let input = sale_input_at(sale_address(), datum)
  let cont = Output {
    ..continuation(test_remaining),
    datum: InlineDatum(datum),
  }
  let tx = buy_tx(
    [buyer_input(), input],
    [cont, proceeds(test_remaining), fee_output(12_000_000)],
  )
  run_with(datum, Buy { amount: test_remaining }, tx)
}

// ---- Buy: the release ramp (round 2, JD-A-001 / JD-B-001)

/// A capped purchase from a sale holding `remaining`, valid from `from` for 20
/// seconds, with its proceeds starting when that window ends.
fn capped_buy_from(remaining: Int, from: Int) -> Bool {
  let to = from + 20_000
  let cost = test_cap * test_price
  let input = sale_input_holding(sale_address(), sale_datum(), remaining)
  let cont = Output {
    ..continuation(0),
    value: sale_value(remaining - test_cap, test_sale_lovelace),
  }
  let tx = Transaction {
    ..buy_tx(
      [buyer_input(), input],
      [
        cont,
        proceeds_output(proceeds_datum_from(cost, to), cost),
        // 1% of 12_000_000.
        fee_output(120_000),
      ],
    ),
    validity_range: interval.between(from, to),
  }
  buy(test_cap, tx)
}

/// The judges' second-round exploit: purchases chain inside one block, each
/// spending the previous one's continuation, so 100 capped purchases 20
/// seconds after the opening sell the whole sale out before the public can
/// react.
test fail_sell_out_with_100_chained_capped_buys_right_after_opening() fail {
  list.all(
    list.range(0, 99),
    fn(k) {
      capped_buy_from(test_for_sale - k * test_cap, test_sale_start + 20_000)
    },
  )
}

/// A purchase of `amount` from a sale under `datum` holding `remaining`, valid
/// from `from` for ten minutes, with matching proceeds and fee.
fn buy_released(
  datum: SaleDatum,
  remaining: Int,
  amount: Int,
  from: Int,
) -> Bool {
  let to = from + 600_000
  let cost = amount * datum.price
  // The fee rounded up.
  let fee = ( cost * datum.fee_bps + bps_denominator - 1 ) / bps_denominator
  let input = sale_input_holding(sale_address(), datum, remaining)
  let cont = Output {
    address: sale_address(),
    value: sale_value(remaining - amount, test_sale_lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
  let tx = Transaction {
    ..buy_tx(
      [buyer_input(), input],
      [
        cont,
        proceeds_output(proceeds_datum_from(cost, to), cost),
        fee_output(fee),
      ],
    ),
    validity_range: interval.between(from, to),
  }
  run_with(datum, Buy { amount }, tx)
}

/// `amount` units of the default sale, `elapsed` ms after its opening, when
/// `sold` units have already been sold.
fn buy_after(elapsed: Int, sold: Int, amount: Int) -> Bool {
  buy_released(
    sale_datum(),
    test_for_sale - sold,
    amount,
    test_sale_start + elapsed,
  )
}

/// 20 seconds after the opening, the ramp has released
/// 800_000 * 20_000 / 604_800_000 = 26.4 units: 26 can be bought...
test success_buy_what_20_seconds_have_released() {
  buy_after(20_000, 0, 26)
}

/// ...27 cannot...
test fail_buy_more_than_20_seconds_have_released() fail {
  buy_after(20_000, 0, 27)
}

/// ...and once 26 are sold, not even one more in the same block.
test fail_chain_one_more_unit_than_20_seconds_have_released() fail {
  buy_after(20_000, 26, 1)
}

/// The first unit is released `sale_ramp_ms / for_sale` = 756 ms after the
/// opening...
test success_buy_the_first_unit_as_soon_as_it_is_released() {
  buy_after(756, 0, 1)
}

/// ...not a millisecond earlier.
test fail_buy_the_first_unit_before_it_is_released() fail {
  buy_after(755, 0, 1)
}

/// A capped purchase (8_000 units, 1%) is released after 1% of the ramp,
/// 6_048_000 ms...
test success_buy_the_cap_as_soon_as_it_is_released() {
  buy_after(6_048_000, 0, test_cap)
}

/// ...not a millisecond earlier.
test fail_buy_the_cap_before_it_is_released() fail {
  buy_after(6_047_999, 0, test_cap)
}

/// The ramp bounds the total sold, not each purchase: after 2% of the ramp
/// (16_000 units released), a second capped purchase is accepted after a first
/// one...
test success_chain_purchases_up_to_what_is_released() {
  buy_after(12_096_000, test_cap, test_cap)
}

/// ...but not when one more unit has already been sold.
test fail_chain_purchases_beyond_what_is_released() fail {
  buy_after(12_096_000, test_cap + 1, test_cap)
}

/// Without a cap, the whole sale can be bought once the ramp has elapsed...
test success_buy_the_whole_sale_when_the_ramp_ends() {
  let datum = SaleDatum { ..sale_datum(), max_buy_bps: bps_denominator }
  buy_released(
    datum,
    test_for_sale,
    test_for_sale,
    test_sale_start + test_sale_ramp_ms,
  )
}

/// ...not a millisecond earlier, even the last unit.
test fail_buy_the_last_unit_before_the_ramp_ends() fail {
  buy_after(test_sale_ramp_ms - 1, test_for_sale - 1, 1)
}

/// The largest supply the ledger allows (2^63 - 1 units for sale) releases
/// its first unit a millisecond after the opening: integers are unbounded, so
/// the products cannot overflow.
test success_buy_from_the_largest_sale_a_millisecond_after_opening() {
  let datum = SaleDatum { ..sale_datum(), for_sale: 9_223_372_036_854_775_807 }
  buy_released(datum, datum.for_sale, 1, test_sale_start + 1)
}

/// At the opening itself, even the largest sale has released nothing.
test fail_buy_from_the_largest_sale_at_the_opening() fail {
  let datum = SaleDatum { ..sale_datum(), for_sale: 9_223_372_036_854_775_807 }
  buy_released(datum, datum.for_sale, 1, test_sale_start)
}

// ---- Buy: the proceeds

test fail_buy_without_proceeds() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_underpaying_the_proceeds() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(proceeds_datum(cost - 1), cost - 1)
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_holding_less_than_scheduled() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(proceeds_datum(cost), cost - 1)
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

/// Lovelace beyond the schedule would be free for the team at the first claim.
test fail_buy_with_proceeds_holding_more_than_scheduled() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(proceeds_datum(1), cost)
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_to_another_beneficiary() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      beneficiary: VerificationKey(test_other_key),
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

/// A locker other than the team could take back what the team has not claimed.
test fail_buy_with_proceeds_recoverable_by_another_locker() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      locker: VerificationKey(test_other_key),
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

/// The default purchase with its proceeds lock replaced by `datum`.
fn buy_with_proceeds(datum: VestingDatum) -> Bool {
  let cost = test_amount * test_price
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), proceeds_output(datum, cost), fee()],
  )
  buy(test_amount, tx)
}

/// Starting before the end of the validity range, part of the lock could be
/// vested when the purchase is included.
test fail_buy_with_proceeds_starting_before_the_purchase() fail {
  buy_with_proceeds(
    proceeds_datum_from(test_amount * test_price, test_buy_to - 1),
  )
}

test success_buy_with_proceeds_starting_after_the_purchase() {
  buy_with_proceeds(
    proceeds_datum_from(test_amount * test_price, test_buy_to + 1),
  )
}

/// As late as a buyer may start them: a day after the range's start.
test success_buy_with_proceeds_starting_a_day_after_the_purchase() {
  buy_with_proceeds(
    proceeds_datum_from(
      test_amount * test_price,
      test_buy_from + max_buy_validity_ms,
    ),
  )
}

/// A buyer cannot push the team's proceeds into the future.
test fail_buy_with_proceeds_starting_later_than_a_day_after_the_purchase() fail {
  buy_with_proceeds(
    proceeds_datum_from(
      test_amount * test_price,
      test_buy_from + max_buy_validity_ms + 1,
    ),
  )
}

test fail_buy_with_proceeds_ending_early() fail {
  let cost = test_amount * test_price
  buy_with_proceeds(
    VestingDatum {
      ..proceeds_datum(cost),
      end_time: test_buy_to + test_proceeds_duration - 1,
    },
  )
}

/// A buyer cannot stretch the team's schedule either.
test fail_buy_with_proceeds_ending_late() fail {
  let cost = test_amount * test_price
  buy_with_proceeds(
    VestingDatum {
      ..proceeds_datum(cost),
      end_time: test_buy_to + test_proceeds_duration + 1,
      // Still after the end, so only the length is wrong.
      recovery_time: test_buy_to + test_proceeds_duration + 2,
    },
  )
}

/// The judges' second finding: with the schedule fixed at launch, a purchase
/// near its end was mostly vested at once. A purchase 170 days into the sale
/// that locks its proceeds on a schedule starting at the opening is rejected...
test fail_late_buy_with_proceeds_mostly_vested() fail {
  let late = test_sale_start + 14_688_000_000
  let cost = test_amount * test_price
  let tx = Transaction {
    ..buy_tx(
      [buyer_input(), sale_input()],
      [
        continuation(test_amount),
        proceeds_output(proceeds_datum_from(cost, test_sale_start), cost),
        fee(),
      ],
    ),
    validity_range: interval.between(late, late + 600_000),
  }
  buy(test_amount, tx)
}

/// ...and the same purchase vesting for the full duration from itself is
/// accepted.
test success_late_buy_with_proceeds_vesting_from_the_purchase() {
  let late = test_sale_start + 14_688_000_000
  let cost = test_amount * test_price
  let tx = Transaction {
    ..buy_tx(
      [buyer_input(), sale_input()],
      [
        continuation(test_amount),
        proceeds_output(proceeds_datum_from(cost, late + 600_000), cost),
        fee(),
      ],
    ),
    validity_range: interval.between(late, late + 600_000),
  }
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_recovery_not_after_end() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      recovery_time: test_buy_to + test_proceeds_duration,
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_at_another_script() fail {
  let lock = Output {
    ..proceeds(test_amount),
    address: address.from_script(test_sale_hash),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

/// The buyer cannot pick who stakes the team's proceeds.
test fail_buy_with_proceeds_under_another_stake_credential() fail {
  let lock = Output {
    ..proceeds(test_amount),
    address: address.from_script(test_vesting_hash)
      |> address.with_delegation_key(test_stake_key),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_without_inline_datum() fail {
  let lock = Output { ..proceeds(test_amount), datum: NoDatum }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_smuggling_a_token_into_the_proceeds() fail {
  let lock = Output {
    ..proceeds(test_amount),
    value: proceeds(test_amount).value
      |> assets.add(test_foreign_policy, "junk", 1),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_scheduling_a_token() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      vesting: [
        VestedAsset { policy: test_foreign_policy, name: "junk", total: cost },
      ],
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_scheduling_another_policy() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      vesting: [
        VestedAsset { policy: test_foreign_policy, name: "", total: cost },
      ],
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_scheduling_another_asset_name() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      vesting: [VestedAsset { policy: "", name: "junk", total: cost }],
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_reference_script_on_the_proceeds() fail {
  let lock = Output {
    ..proceeds(test_amount),
    reference_script: Some(test_sale_hash),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_scheduling_two_assets() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum {
      ..proceeds_datum(cost),
      vesting: [
        VestedAsset { policy: "", name: "", total: cost },
        VestedAsset { policy: test_foreign_policy, name: "junk", total: 0 },
      ],
    },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

/// The team buys from its own sale and "pays" with the continuation of a
/// proceeds lock it already has: no new ada would be locked.
test fail_buy_reusing_an_existing_proceeds_lock() fail {
  let cost = test_amount * test_price
  let old = Input {
    output_reference: mock_output_reference(3),
    output: proceeds_output(proceeds_datum(cost), cost),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input(), old],
    [continuation(test_amount), proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

/// A vesting UTxO spent alongside, with another datum (here the team's token
/// lock being claimed), does not stop a purchase...
test success_buy_alongside_another_vesting_utxo() {
  let cost = test_amount * test_price
  let other = Input {
    output_reference: mock_output_reference(3),
    output: proceeds_output(proceeds_datum_from(cost, test_sale_start), cost),
  }
  let tx = buy_tx(
    [buyer_input(), sale_input(), other],
    [continuation(test_amount), proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

/// ...nor does an input carrying the same datum at another address.
test success_buy_alongside_the_same_datum_elsewhere() {
  let cost = test_amount * test_price
  let other = Input {
    output_reference: mock_output_reference(3),
    output: Output {
      ..proceeds_output(proceeds_datum(cost), cost),
      address: address.from_verification_key(test_other_key),
    },
  }
  let tx = buy_tx(
    [buyer_input(), sale_input(), other],
    [continuation(test_amount), proceeds(test_amount), fee()],
  )
  buy(test_amount, tx)
}

// ---- Buy: the fee

test fail_buy_without_fee() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), proceeds(test_amount)],
  )
  buy(test_amount, tx)
}

test fail_buy_with_fee_too_low() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), proceeds(test_amount), fee_output(14_999)],
  )
  buy(test_amount, tx)
}

/// 1% of 1_501 lovelace is 15.01: 15 is not enough.
test fail_buy_with_the_fee_rounded_down() fail {
  let datum = SaleDatum { ..sale_datum(), price: 1_501 }
  let cont = Output { ..continuation(1), datum: InlineDatum(datum) }
  let input = sale_input_at(sale_address(), datum)
  let lock = proceeds_output(proceeds_datum(1_501), 1_501)
  let tx = buy_tx([buyer_input(), input], [cont, lock, fee_output(15)])
  run_with(datum, Buy { amount: 1 }, tx)
}

test fail_buy_with_untagged_fee() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [
      continuation(test_amount),
      proceeds(test_amount),
      Output { ..fee(), datum: NoDatum },
    ],
  )
  buy(test_amount, tx)
}

/// A launch fee paid in the same transaction is tagged with another policy id.
test fail_buy_with_fee_tagged_for_another_token() fail {
  let tag: Data = test_foreign_policy
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [
      continuation(test_amount),
      proceeds(test_amount),
      Output { ..fee(), datum: InlineDatum(tag) },
    ],
  )
  buy(test_amount, tx)
}

test fail_buy_with_fee_to_another_address() fail {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [
      continuation(test_amount),
      proceeds(test_amount),
      Output { ..fee(), address: address.from_verification_key(test_other_key) },
    ],
  )
  buy(test_amount, tx)
}

// ---- Close

fn close_tx(
  validity: interval.Interval,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [sale_input()],
    outputs: [],
    validity_range: validity,
    extra_signatories: signers,
  }
}

test success_close_after_the_close_time() {
  close(close_tx(interval.after(test_close_after + 1), [test_team_key]))
}

test success_close_by_a_script_beneficiary() {
  let datum = SaleDatum { ..sale_datum(), beneficiary: Script(test_other_key) }
  let tx = Transaction {
    ..close_tx(interval.after(test_close_after + 1), []),
    inputs: [sale_input_at(sale_address(), datum)],
    withdrawals: [Pair(Script(test_other_key), 0)],
  }
  run_with(datum, Close, tx)
}

test fail_close_at_the_close_time() fail {
  close(close_tx(interval.after(test_close_after), [test_team_key]))
}

test fail_close_before_the_close_time() fail {
  close(close_tx(interval.after(test_sale_start), [test_team_key]))
}

test fail_close_without_a_lower_bound() fail {
  close(close_tx(interval.before(test_close_after + 10), [test_team_key]))
}

test fail_close_without_the_beneficiary_signature() fail {
  close(close_tx(interval.after(test_close_after + 1), [test_other_key]))
}

test fail_close_by_a_script_beneficiary_that_did_not_run() fail {
  let datum = SaleDatum { ..sale_datum(), beneficiary: Script(test_other_key) }
  let tx = Transaction {
    ..close_tx(interval.after(test_close_after + 1), [test_other_key]),
    inputs: [sale_input_at(sale_address(), datum)],
  }
  run_with(datum, Close, tx)
}

// ---- Anything else

test fail_spend_without_datum() fail {
  sale.spend(
    test_vesting_hash,
    None,
    Close,
    mock_output_reference(1),
    close_tx(interval.after(test_close_after + 1), [test_team_key]),
  )
}
