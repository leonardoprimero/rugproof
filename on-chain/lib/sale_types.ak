use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}

// The public sale of a launched token: the part of the supply the team does
// not lock is put up for sale at a fixed price, and the ada buyers pay is
// itself locked in the contracts-library linear vesting for the team.
//
// The `launch` policy writes the `SaleDatum` once, in the mint transaction, and
// the `sale` validator keeps it unchanged for the life of the sale.

/// Basis points denominator: 10_000 bps = 100%.
pub const bps_denominator = 10_000

/// The widest validity range a purchase may have, in milliseconds (one day).
/// A purchase's proceeds start vesting no earlier than the end of its validity
/// range and no later than this long after its start, so a buyer cannot push
/// the team's proceeds into the far future.
pub const max_buy_validity_ms = 86_400_000

/// Immutable state of a sale UTxO.
pub type SaleDatum {
  /// Policy id of the token on sale (the `launch` policy that minted it).
  policy_id: PolicyId,
  /// Asset name of the token on sale.
  asset_name: AssetName,
  /// Lovelace per unit of the token. Always positive, and
  /// `price * for_sale` is at least the launchpad's `min_raise`.
  price: Int,
  /// Units put up for sale at launch: the whole supply less the team lock.
  for_sale: Int,
  /// Largest purchase per transaction, in basis points of `for_sale`. The
  /// launchpad's `max_buy_bps`, copied at launch.
  max_buy_bps: Int,
  /// The sale is released linearly over this many milliseconds from
  /// `sale_start`: at any time, at most the elapsed share of `for_sale` can
  /// have been sold in total, and all of it once the ramp has elapsed. The
  /// launchpad's `sale_ramp_ms`, copied at launch. Always positive.
  sale_ramp_ms: Int,
  /// No purchase before this time (POSIX milliseconds). At least the
  /// launchpad's `min_sale_delay_ms` after the launch.
  sale_start: Int,
  /// Who receives the proceeds (through vesting) and may close the sale. The
  /// same credential as the team lock's beneficiary.
  beneficiary: Credential,
  /// The proceeds of every purchase vest linearly over exactly this many
  /// milliseconds, starting when the purchase is made.
  proceeds_duration: Int,
  /// The beneficiary may close the sale, taking the unsold tokens, only after
  /// this time (POSIX milliseconds): no earlier than the end of the team lock.
  close_after: Int,
  /// The launchpad's fee on each purchase, in basis points of its cost, paid
  /// by the buyer on top of the price. Copied from Settings at launch.
  fee_bps: Int,
  /// Where the purchase fee goes. Copied from Settings at launch.
  treasury: Address,
}

/// Actions on a sale UTxO.
pub type SaleRedeemer {
  /// Buy `amount` units of the token at `price`.
  Buy { amount: Int }
  /// After `close_after`, the beneficiary takes whatever is left.
  Close
}
