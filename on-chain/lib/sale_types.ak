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

/// Immutable state of a sale UTxO.
pub type SaleDatum {
  /// Policy id of the token on sale (the `launch` policy that minted it).
  policy_id: PolicyId,
  /// Asset name of the token on sale.
  asset_name: AssetName,
  /// Lovelace per unit of the token. Always positive.
  price: Int,
  /// Who receives the proceeds (through vesting) and may close the sale. The
  /// same credential as the team lock's beneficiary.
  beneficiary: Credential,
  /// The proceeds of every purchase vest linearly from `proceeds_start` to
  /// `proceeds_end` (POSIX milliseconds).
  proceeds_start: Int,
  proceeds_end: Int,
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
  /// After `proceeds_end`, the beneficiary takes whatever is left.
  Close
}
