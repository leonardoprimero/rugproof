use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// The launchpad's operational settings, stored in the contracts-library
// Settings UTxO and read by the `launch` policy as a reference input.
//
// Only operational values live here. The anti-rug floors (minimum locked share
// and minimum vesting duration) are parameters of the `launch` policy instead,
// so the Settings owner can pause the launchpad or change its fees but can never
// weaken the guarantee a launched token carries.

/// The value of the Settings datum's `current` field. The library's
/// `settings_typed` validator requires a single-field record, so the actual
/// settings are wrapped in `params`.
pub type LaunchSettings {
  params: LaunchParams,
}

pub type LaunchParams {
  /// While `True`, no new token can be launched.
  pause_protocol: Bool,
  /// Lovelace every launch pays to `treasury`.
  launch_fee: Int,
  /// Where the launch fee and the sale fees go.
  treasury: Address,
  /// Fee on every purchase from a public sale, in basis points of the
  /// purchase's cost. Copied into each sale's datum at launch, so changing it
  /// only affects later launches.
  sale_fee_bps: Int,
}

/// Read the launchpad settings from the reference input that holds the
/// settings NFT. Fails if that reference input is missing or malformed.
/// `settings_policy` and `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> LaunchParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect LaunchSettings { params }: LaunchSettings = datum.current
  params
}
