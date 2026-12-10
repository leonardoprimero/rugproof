# rugproof: likely questions and short answers

Short, honest answers, each grounded in the repository. The full statements are in [`spec/launch.md`](../../spec/launch.md) and [`spec/sale.md`](../../spec/sale.md); the numbers match the [README](../../README.md) and the [pitch](../rugproof-pitch.pdf). If a question goes beyond these, say "I don't know yet" rather than guess.

## Guarantees and security

### 1. In one sentence, what does the chain guarantee?

For any token whose policy id is a `launch` policy of this launchpad: the whole supply was minted once, at least 20% was locked in ContractsLibrary's linear vesting for at least 180 days in that same transaction, and every other token went to one public sale whose proceeds vest for the team. The team received no free tokens at launch. The floors are those of the preprod deployment, and they are part of the policy id.

### 2. So the team cannot dump?

Not its locked share: the vesting contract has no early release, for the team or for us. But the team can buy its own sale through other wallets, because nothing on-chain can tell who a buyer is. It pays the public price, only after the opening delay, no faster than the release ramp, at most 5% per purchase, with that money locked for itself for 180 days, plus a fee it does not get back. Every purchase is in the verifier's buyers table. Rugproof makes that slow, expensive and visible; it does not make it impossible. The demo token shows exactly this: one buyer in the table is the team's own wallet, from a test.

### 3. Who reviewed the contracts? Is it audited?

It is not audited, and neither is ContractsLibrary. The contracts went through three rounds of adversarial review. In each round two reviewers worked separately; they were independent AI review agents run against the code and the specs, not an audit firm. Every finding had to be proven by a test the old code accepted. The findings and fixes are in the README's "Security review" table: a dust-price self-buy in the launch block, late purchases vesting at once, purchases chained inside one block, a treasury that would freeze sales, and degenerate floors. No reviewer found a way to steal or freeze funds, bypass a fee, redirect proceeds or satisfy one purchase twice. An external audit is the first step before mainnet.

### 4. How is it tested?

`just test` builds the blueprint and runs 187 Aiken tests (93 for `launch`, 94 for `sale`) and 186 off-chain tests. One of the off-chain tests is an end-to-end test on a local Yaci devnet that submits real transactions: a launch at the floors, purchases before the opening and beyond the ramp refused, bad purchases (underpaid proceeds, missing fee, changed datum, above the cap) rejected by the node, claims, the close, and the verifier. Mutation testing was run on the fixes; in the final fix round 25 of 26 mutants were killed, and the survivor is equivalent (`price > 0` already follows from `min_raise > 0` and `for_sale > 0`).

### 5. Can you, as the launchpad admin, change the rules or freeze funds?

No. The floors (lock share, vesting, minimum raise, opening delay, cap, ramp) are parameters of the `launch` policy, so they are part of every policy id. The admin owns the Settings UTxO and can pause new launches, and change the launch fee, the sale fee and the treasury for future launches. A running sale keeps the fee it was launched with. Pausing never stops purchases or claims. The `sale` validator reads no Settings and has no admin path.

### 6. What stops a fake token from claiming to be a rugproof launch?

The verifier trusts no name, metadata or registry. It takes the transaction that minted the token and recomputes the `launch` policy id from the launchpad's published parameters and each input of that transaction. Only a match passes. A token minted any other way, or on a launchpad with weaker floors, has a different policy id.

### 7. Could someone copy the sale UTxO and trick buyers?

Anyone can create a UTxO at the sale script with the same datum, and no on-chain rule can tell it from the real one. It can only sell the tokens its creator put in, and its proceeds still go to the real team's vesting. The app and the verifier find the genuine sale by following it from the mint transaction through every purchase, so a copy is never offered.

### 8. What happens to tokens nobody buys?

They stay in the sale. The team can close the sale and take them back only after `close_after`, which the policy requires to be no earlier than the end of the team's own lock. So they are never free before the locked share has fully vested. On the demo token that is after 8 June 2027.

### 9. Can a launcher game the floors, for example with a price so low that the sale is worthless?

The launch requires `price * for_sale >= min_raise`, 1,000 ADA on preprod, so a dust price is refused. A launcher can design a sale that does not sell (a late opening or a high price), but then the tokens come back only after its lock has fully vested, which is no better for the team than locking them. The guarantees are only as strong as the deployment's floors: the policy rejects degenerate ones, and the command-line tool refuses weak floors on preprod and mainnet.

### 10. Why are the preprod floors so short (10-minute delay, 3-day ramp)?

So that the judges and anyone else can try a full launch and purchase during the hackathon. The proposal for mainnet is a 24-hour opening delay and a 7-day ramp. A deployment with different floors is a different launchpad with different policy ids, and the verifier shows the floors of every token.

### 11. The demo verdict says 19.99% locked, but the rule is "at least 20%". Is the rule broken?

No. 200,000 of 1,000,000 (20%) were locked at launch, which is what the policy checks. Since then the team claimed 26 tokens that had vested, so a little under 20% is still locked. The verifier shows both: "Locked at launch: 200,000 (20%)" and "Taken out of the lock: 26".

## Design choices

### 12. Why not just lock liquidity on a DEX, like existing tools?

Locked liquidity protects the pool, not the allocation: a team with a large free allocation can still sell it into the pool. Rugproof attacks the allocation itself. The team never holds free tokens, and the raise vests too. Locked liquidity under the same rule is on the roadmap, as an addition.

### 13. Why a fixed-price sale instead of a bonding curve or a DEX listing?

A fixed price is the simplest thing that can be checked on-chain and explained to a first-time buyer: one price, the same for everyone, the team included. The release ramp and the per-purchase cap spread the sale over time. Price discovery happens afterwards, on any DEX.

### 14. One sale UTxO per token: doesn't that limit throughput?

Purchases can chain inside one block, each spending the previous purchase's output, so it is not one purchase per block. The real limit is concurrency: when two buyers build against the same sale state, only one goes through, and the other has to rebuild and sign again. The ramp bounds how much is available at any time, not who gets it. A batching design could remove the contention later; it is not built.

### 15. Why are the team's tokens and the raise in ContractsLibrary's vesting, and not your own contract?

Because it already does exactly this, used as published: linear release to a beneficiary, no early release, recovery only after the schedule ends. Reusing it means less new code to audit. We wrote only two validators: the `launch` policy and the `sale`.

### 16. ContractsLibrary is pre-release and unaudited. Isn't that a risk?

Yes, and the README says so. The Aiken package (v0.1.0) and the npm package `@contracts-library/meshjs` (0.2.0) are pinned and must be bumped together, because a new version can change the script hashes. Before mainnet, both rugproof and the library parts it uses need an audit.

### 17. What if the team loses its key?

The beneficiary is a credential chosen at launch. In the web app it is the connected wallet's key; the contracts accept any credential the vesting contract accepts, including a multisig or a script. A lost key means the tokens and the proceeds stay locked, as with any self-custody. For a real launch we would recommend a multisig beneficiary.

### 18. Small purchases seem to cost more than 1% in fees. Why?

The ledger needs a minimum amount of ADA in every output. On a tiny purchase, the fee output and the proceeds lock are raised to that minimum, about 1 ADA each. The demo purchase of 2,000 tokens (4 ADA) paid 1.13784 ADA of fee for that reason. At real purchase sizes the fee is 1%.

## Product and business

### 19. Who pays 1,000 ADA to launch here, and why?

A team with a real allocation that wants to be believed: the segment that pays Team Finance (USD 150 per lock) or UNCX today. For about USD 128 at today's price it gets the token, the lock, the public sale and a public proof in one transaction. It is not aimed at memecoin creators, whose launches have no team allocation to lock. The 1,000 ADA fee is a proposal; preprod charges 25 ADA.

### 20. Is the market big enough, given that memecoin launches are falling?

The pitch says it plainly: memecoin activity on Cardano is falling (864 Snek.fun transactions in the 30 days to 5 December 2026). That is why the plan targets teams, verification and integrations, not memecoin volume. The model's base case is 200 launches a year; every input except the ADA price is an assumption, and the conservative case (50 launches) still covers running costs.

### 21. What is the path to mainnet, and how much does the audit cost?

Audit first: simple smart-contract audits typically cost USD 5,000-20,000 (a general benchmark, not a quote). Then deploy with mainnet floors (24-hour delay, 7-day ramp), do the first ten launches by hand with Latin American Cardano teams, and get the badge into one wallet and one DEX. In the base case the upper end of the audit is repaid in about eight months. Prize or grant money would go to the audit first.

### 22. Why Cardano?

The rule needs a minting policy that sees every output of the transaction that creates the token. On Cardano that is natural: tokens are native assets, the policy runs in the same transaction as the lock and the sale, and validation is deterministic: a wallet can evaluate the scripts before submitting, and a launch that breaks a rule is never accepted, so the token never exists. ContractsLibrary and cardano-init also gave us vesting, Settings and a tested project layout to build on.

## The hackathon

### 23. What did you build during the hackathon, and what existed before?

Nothing existed before. The first commit (`d21acff`, 10 December 2026) is the project generated by cardano-init with `--contracts-library`. Everything after it, the two validators, the tests, the off-chain library and CLI, the verifier, the web app and the preprod deployment, was built during the hackathon.

### 24. Did you use AI tools?

Yes, and I say so openly. I built rugproof with AI coding agents. I chose the product and the trade-offs, tested it on preprod with a real wallet, and signed the transactions. The adversarial reviewers were AI agents too, which is why I do not call that review an audit.

### 25. Blockfrost is shutting down. Does the app still work?

Yes. Blockfrost stopped accepting new accounts and ends preprod access on 30 December 2026. The verifier needs only eight read endpoints, which any Blockfrost-compatible API serves. The hosted app uses a Demeter key made only for it; `just frontend` runs locally on Koios's public tier with no key, through a small proxy; a Blockfrost key still works while it lasts.

### 26. Does the verifier depend on your server?

No. There is no backend. The verifier is a function in the off-chain library (`verifyLaunch`) that reads public chain data, and the web app is static. Any wallet, DEX or explorer could run the same check. What we would sell later is a hosted, indexed, always-on answer, not the check itself.
