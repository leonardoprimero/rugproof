use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/authorization
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use helpers.{mock_output_reference, test_policy_id, test_token_name}
use sale_types.{Buy, Close, SaleDatum, SaleRedeemer, bps_denominator}

// The rugproof public sale: the part of a launched token's supply that the team
// does not lock is sold from one script UTxO at a fixed price. The ada buyers
// pay never reaches the team directly: every purchase locks it in the
// contracts-library linear vesting contract, for the team, on the schedule the
// launch fixed. Nobody, including the launchpad's admin, can change a sale.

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
  let Transaction { inputs, outputs, .. } = tx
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
    // The buyer locks the price for the team, on the sale's schedule.
    list.any(
      outputs,
      fn(output) {
        is_proceeds_lock(output, terms, cost, own_address, vesting_hash, inputs)
      },
    ),
    // The buyer pays the launchpad's fee on top, rounded up.
    pays_fee(outputs, terms, cost),
  }
}

/// Does `output` lock at least `cost` lovelace, and nothing else, in the
/// contracts-library linear vesting for the sale's beneficiary, from
/// `proceeds_start` to `proceeds_end`?
fn is_proceeds_lock(
  output: Output,
  terms: SaleDatum,
  cost: Int,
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
                start_time == terms.proceeds_start,
                end_time == terms.proceeds_end,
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

/// After the proceeds have fully vested, the beneficiary takes what is left.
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
    interval.is_entirely_after(validity_range, terms.proceeds_end),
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

const test_proceeds_start = 1_700_000_000_000

/// 180 days.
const test_proceeds_end = 1_715_552_000_000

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
    beneficiary: team(),
    proceeds_start: test_proceeds_start,
    proceeds_end: test_proceeds_end,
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
  Input {
    output_reference: mock_output_reference(1),
    output: Output {
      address,
      value: sale_value(test_remaining, test_sale_lovelace),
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

fn proceeds_datum(total: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: team(),
    locker: team(),
    vesting: [VestedAsset { policy: "", name: "", total }],
    start_time: test_proceeds_start,
    end_time: test_proceeds_end,
    recovery_time: test_proceeds_end + 1,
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

fn buy_tx(inputs: List<Input>, outputs: List<Output>) -> Transaction {
  Transaction { ..placeholder, inputs, outputs }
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

test success_buy_the_last_unit() {
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [
      continuation(test_remaining),
      proceeds(test_remaining),
      // 1% of 1_200_000_000.
      fee_output(12_000_000),
    ],
  )
  buy(test_remaining, tx)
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
  let amount = test_remaining + 1
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [
      // Not a value the ledger allows in an output; it isolates the rule.
      continuation(amount),
      proceeds(amount),
      fee_output(amount * test_price),
    ],
  )
  buy(amount, tx)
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

test fail_buy_with_proceeds_starting_early() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum { ..proceeds_datum(cost), start_time: test_proceeds_start - 1 },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_ending_early() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum { ..proceeds_datum(cost), end_time: test_proceeds_end - 1 },
    cost,
  )
  let tx = buy_tx(
    [buyer_input(), sale_input()],
    [continuation(test_amount), lock, fee()],
  )
  buy(test_amount, tx)
}

test fail_buy_with_proceeds_recovery_not_after_end() fail {
  let cost = test_amount * test_price
  let lock = proceeds_output(
    VestingDatum { ..proceeds_datum(cost), recovery_time: test_proceeds_end },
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

test success_close_after_the_proceeds_end() {
  close(close_tx(interval.after(test_proceeds_end + 1), [test_team_key]))
}

test success_close_by_a_script_beneficiary() {
  let datum = SaleDatum { ..sale_datum(), beneficiary: Script(test_other_key) }
  let tx = Transaction {
    ..close_tx(interval.after(test_proceeds_end + 1), []),
    inputs: [sale_input_at(sale_address(), datum)],
    withdrawals: [Pair(Script(test_other_key), 0)],
  }
  run_with(datum, Close, tx)
}

test fail_close_at_the_proceeds_end() fail {
  close(close_tx(interval.after(test_proceeds_end), [test_team_key]))
}

test fail_close_before_the_proceeds_end() fail {
  close(close_tx(interval.after(test_proceeds_start), [test_team_key]))
}

test fail_close_without_a_lower_bound() fail {
  close(close_tx(interval.before(test_proceeds_end + 10), [test_team_key]))
}

test fail_close_without_the_beneficiary_signature() fail {
  close(close_tx(interval.after(test_proceeds_end + 1), [test_other_key]))
}

test fail_close_by_a_script_beneficiary_that_did_not_run() fail {
  let datum = SaleDatum { ..sale_datum(), beneficiary: Script(test_other_key) }
  let tx = Transaction {
    ..close_tx(interval.after(test_proceeds_end + 1), [test_other_key]),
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
    close_tx(interval.after(test_proceeds_end + 1), [test_team_key]),
  )
}
