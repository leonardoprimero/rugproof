import { deserializeAddress } from "@meshsdk/core";
import { vestedQuantity } from "@contracts-library/meshjs";

import {
  assertDeployableFloors,
  assertValidFloors,
  decodeVestingDatum,
  hasBundledBlueprint,
  type LaunchFloors,
  saleValidator,
} from "./contract.js";
import {
  createLaunchpadFromEnv,
  createWalletFromEnv,
  type ChainEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { saleUnit } from "./sale.js";
import { assertValidSaleFee, assertValidTreasury, chainTime, launchSettings } from "./settings.js";
import { verifyLaunch } from "./verify.js";

// Runnable entry point for `just dev` / `npm start` and the launchpad commands.
// It submits real transactions when the blueprint is bundled and the required
// environment variables are present, and degrades to guidance otherwise. The
// blueprint is bundled from ../blueprint/plutus.json before this runs (the npm
// "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                   # status: blueprint + env + settings
//   npx tsx src/cli.ts settings-init <launchFee> <treasury> <saleFeeBps> <minLockedBps> <minVestingMs> <minRaise> <minSaleDelayMs> <maxBuyBps> <saleRampMs> [applyDelayMs] [--allow-weak-floors]
//   npx tsx src/cli.ts pause | unpause           # propose + apply the pause flag
//   npx tsx src/cli.ts launch <tokenName> <supply> <locked> <vestingMs> <price>
//   npx tsx src/cli.ts claim <txHash>            # claim what a lock has vested
//   npx tsx src/cli.ts buy <policyId> <amount>   # buy from a token's public sale (once it opens)
//   npx tsx src/cli.ts claim-proceeds <policyId> # claim the sale's vested ada
//   npx tsx src/cli.ts close <policyId>          # after the close time: take the unsold tokens

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }
  console.log("Bundled on-chain blueprint: launch (mint), sale (spend).");
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No launchpad yet; deploy one with:");
    console.log(
      "  npx tsx src/cli.ts settings-init <launchFee> <treasury> <saleFeeBps> <minLockedBps> <minVestingMs> <minRaise> <minSaleDelayMs> <maxBuyBps> <saleRampMs>",
    );
    return;
  }
  const { floors } = deployment;
  console.log(
    `Floors: lock >= ${floors.minLockedBps} bps of the supply for >= ${floors.minVestingMs} ms`,
  );
  console.log(
    `  sale: raises >= ${floors.minRaise} lovelace if sold out, opens >= ${floors.minSaleDelayMs} ms ` +
      `after the launch, <= ${floors.maxBuyBps} bps of it per purchase, released over ` +
      `${floors.saleRampMs} ms`,
  );
  const { settings } = await createLaunchpadFromEnv({ env: env.env, deployment });
  try {
    const { current, pending } = await settings.read();
    console.log(`Settings: pause_protocol = ${current.paused}`);
    console.log(`  launch fee: ${current.launchFee} lovelace to ${current.treasury}`);
    console.log(`  sale fee: ${current.saleFeeBps} bps of every purchase`);
    if (pending) {
      const at = new Date(pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${pending.value.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): ChainEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No launchpad (${DEPLOYMENT_FILE} missing). Deploy one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createLaunchpadFromEnv({ env, deployment });
}

/** A non-negative whole number argument. */
function wholeNumber(name: string, value: string | undefined): bigint {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(`${name} must be a whole number, got "${value ?? ""}"`);
  }
  return BigInt(value);
}

/** A non-negative whole number argument that fits a JS number. */
function safeNumber(name: string, value: string | undefined): number {
  const n = Number(wholeNumber(name, value));
  if (!Number.isSafeInteger(n)) throw new Error(`${name} is too large`);
  return n;
}

async function settingsInit(
  launchFee: bigint,
  treasury: string,
  saleFeeBps: number,
  floors: LaunchFloors,
  applyDelay: number,
): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    launchFee,
    treasury,
    saleFeeBps,
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment({ settings: deployment, floors, saleHash: saleValidator().hash });

  console.log(
    `Settings launched: fee ${launchFee} lovelace to ${treasury}, ` +
      `sale fee ${saleFeeBps} bps, not paused.`,
  );
  console.log(`  tx: ${txHash}`);
  console.log(
    `  floors: ${floors.minLockedBps} bps locked for ${floors.minVestingMs} ms; ` +
      `sale raising >= ${floors.minRaise} lovelace, opening >= ${floors.minSaleDelayMs} ms ` +
      `after launch, <= ${floors.maxBuyBps} bps per purchase, released over ${floors.saleRampMs} ms; ` +
      `saved to ${DEPLOYMENT_FILE}.`,
  );
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.current.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.value.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function launch(
  tokenName: string,
  supply: bigint,
  locked: bigint,
  vestingMs: number,
  price: bigint,
): Promise<void> {
  const { launchpad, wallet, provider } = await connect();

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  // The wallet's own key is the beneficiary of the lock and of the sale.
  const { pubKeyHash } = deserializeAddress(address);
  const { built, policyId } = await launchpad.launch({
    tokenName,
    supply,
    locked,
    vestingMs,
    beneficiary: { kind: "key", hash: pubKeyHash },
    price,
  });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log(`Launched "${tokenName}": ${supply} minted, ${locked} locked for ${vestingMs} ms.`);
  if (supply > locked) {
    const sale = await launchpad.getSaleUtxo(txHash);
    console.log(`  on sale: ${supply - locked} at ${price} lovelace each`);
    if (sale !== undefined) {
      const { saleStart, closeAfter, maxBuyBps, saleRampMs } = sale.datum;
      console.log(`  opens: ${new Date(saleStart).toISOString()}, at most ${maxBuyBps} bps per purchase`);
      console.log(
        `  released gradually until: ${new Date(saleStart + saleRampMs).toISOString()} (${saleRampMs} ms ramp)`,
      );
      console.log(`  closable by you after: ${new Date(closeAfter).toISOString()}`);
    }
  }
  console.log(`  policy id: ${policyId}`);
  console.log(`  tx: ${txHash}`);
  console.log("Claim what has vested with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
  if (supply > locked) {
    console.log("Claim the sale's vested proceeds with:");
    console.log(`  npx tsx src/cli.ts claim-proceeds ${policyId}`);
  }
}

async function claim(txHash: string): Promise<void> {
  const { launchpad, provider, wallet } = await connect();

  const lockUtxo = await launchpad.getLockUtxo(txHash);
  if (lockUtxo === undefined) {
    throw new Error(`No unspent vesting UTxO found in tx ${txHash}.`);
  }

  const built = await launchpad.claim(lockUtxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());

  console.log("Claimed what has vested to your wallet.");
  console.log(`  tx: ${built.txHash}`);
  console.log("Claim the rest later from this transaction's remainder.");
}

async function buy(policyId: string, amount: bigint): Promise<void> {
  const { launchpad, provider, wallet, chain } = await connect();
  const deployment = loadDeployment()!;

  // Buy only from a token this launchpad launched.
  const report = await verifyLaunch(chain, deployment, policyId);
  if (!report.launched) {
    throw new Error(`${policyId} is not a token launched by this launchpad (${report.reason}).`);
  }

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000");
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  // Refuses before the sale opens, naming the opening time.
  const { built, quote, schedule, sale } = await launchpad.buy(policyId, amount);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);

  console.log(`Bought ${amount} units at ${sale.datum.price} lovelace each.`);
  console.log(
    `  locked for the team: ${quote.proceeds} lovelace, vesting from ` +
      `${new Date(schedule.startTime).toISOString()} to ${new Date(schedule.endTime).toISOString()}`,
  );
  console.log(`  fee to the launchpad: ${quote.fee} lovelace`);
  console.log(`  tx: ${built.txHash}`);
}

async function claimProceeds(policyId: string): Promise<void> {
  const { launchpad, provider, wallet } = await connect();
  const minted = await launchpad.getMintedSale(policyId);
  if (minted === undefined) throw new Error(`Token ${policyId} opened no sale.`);

  const now = await chainTime(provider);
  const locks = await launchpad.getProceedsLocks(minted);
  const address = await wallet.getChangeAddress();
  let claimed = 0;
  for (const lock of locks) {
    // Skip a lock with nothing new to release: what has vested by now is
    // already out of it.
    const datum = decodeVestingDatum(lock.output.plutusData!);
    const total = datum.vesting[0]!.total;
    const stillLocked = total - vestedQuantity(total, datum.startTime, datum.endTime, now);
    const held = BigInt(lock.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
    if (held <= stillLocked) continue;
    const built = await launchpad.claim(lock, now);
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    claimed += 1;
    console.log(`Claimed the vested ada of ${lock.input.txHash}#${lock.input.outputIndex}.`);
    console.log(`  tx: ${built.txHash}`);
  }
  console.log(
    claimed === 0
      ? `Nothing to claim yet from ${locks.length} proceeds lock(s).`
      : `Claimed from ${claimed} of ${locks.length} proceeds lock(s).`,
  );
}

async function close(policyId: string): Promise<void> {
  const { launchpad, provider, wallet } = await connect();
  const { built, sale } = await launchpad.close(policyId);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());

  const unsold = sale.utxo.output.amount.find((a) => a.unit === saleUnit(sale.datum))?.quantity ?? "0";
  console.log(`Closed the sale: ${unsold} unsold units returned to your wallet.`);
  console.log(`  tx: ${built.txHash}`);
}

/** Lets `settings-init` deploy floors below `MIN_PUBLIC_FLOORS` on preprod or mainnet. */
const ALLOW_WEAK_FLOORS = "--allow-weak-floors";

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      // The flag may come anywhere (the Justfile passes it after the delay).
      const allowWeak = args.includes(ALLOW_WEAK_FLOORS);
      const positional = args.filter((a) => a !== ALLOW_WEAK_FLOORS);
      args.splice(0, args.length, ...positional);
      if (args.length < 9) {
        throw new Error(
          `usage: settings-init <launchFee> <treasury> <saleFeeBps> <minLockedBps> <minVestingMs> <minRaise> <minSaleDelayMs> <maxBuyBps> <saleRampMs> [applyDelayMs] [${ALLOW_WEAK_FLOORS}]`,
        );
      }
      const saleFeeBps = safeNumber("saleFeeBps", args[2]);
      // The floors, in the order the launch policy takes them.
      const floors: LaunchFloors = {
        minLockedBps: safeNumber("minLockedBps", args[3]),
        minVestingMs: safeNumber("minVestingMs", args[4]),
        minRaise: safeNumber("minRaise", args[5]),
        minSaleDelayMs: safeNumber("minSaleDelayMs", args[6]),
        maxBuyBps: safeNumber("maxBuyBps", args[7]),
        saleRampMs: safeNumber("saleRampMs", args[8]),
      };
      // Refuse values no launch could use before paying to deploy them.
      assertValidSaleFee(saleFeeBps);
      assertValidFloors(floors);
      assertValidTreasury(args[1]!, saleValidator().hash);
      // On preprod or mainnet, refuse floors too weak to mean anything
      // (they are immutable), unless explicitly allowed. A devnet takes any.
      const env = requireEnv();
      assertDeployableFloors(
        floors,
        { network: env.network, devnet: env.provider.kind === "yaci" },
        allowWeak,
      );
      await settingsInit(
        wholeNumber("launchFee", args[0]),
        args[1]!,
        saleFeeBps,
        floors,
        safeNumber("applyDelayMs", args[9] ?? "0"),
      );
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "launch":
      if (args.length < 5) {
        throw new Error("usage: launch <tokenName> <supply> <locked> <vestingMs> <price>");
      }
      await launch(
        args[0]!,
        wholeNumber("supply", args[1]),
        wholeNumber("locked", args[2]),
        safeNumber("vestingMs", args[3]),
        wholeNumber("price", args[4]),
      );
      break;
    case "claim":
      if (args.length < 1) {
        throw new Error("usage: claim <txHash>");
      }
      await claim(args[0]!);
      break;
    case "buy":
      if (args.length < 2) {
        throw new Error("usage: buy <policyId> <amount>");
      }
      await buy(args[0]!, wholeNumber("amount", args[1]));
      break;
    case "claim-proceeds":
      if (args.length < 1) {
        throw new Error("usage: claim-proceeds <policyId>");
      }
      await claimProceeds(args[0]!);
      break;
    case "close":
      if (args.length < 1) {
        throw new Error("usage: close <policyId>");
      }
      await close(args[0]!);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | launch | claim | buy | claim-proceeds | close",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
