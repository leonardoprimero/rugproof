---
title: "Rugproof"
subtitle: "Token launches where the team gets no free tokens, and anyone can check it"
author: "Leonardo Caliva · Cardano DevX Hackathon · December 2026"
---

## The problem

Most new tokens are launched by people who can walk away with the money the next
morning, and buyers have no practical way to tell which ones.

- Solidus Labs analysed about 7 million tokens launched on one large Solana
  launchpad and found that 98.6% showed rug-pull or pump-and-dump behaviour;
  only 97,000 kept at least USD 1,000 of liquidity [1].
- DappRadar reports fewer rug pulls in 2025 than in 2024, but larger ones, and
  mostly memecoins [2]. Chainalysis estimates USD 17 billion stolen in crypto
  scams and fraud in 2025 [3].

The people who lose are rarely traders. They are students and first-time buyers
who trusted someone presenting as an expert. Today the tools they are offered
are promises: a "locked liquidity" badge on a website, a PDF audit, a team that
says its tokens are vested. None of these can be checked by the buyer.

## The solution

Rugproof is a launchpad with one rule, enforced by the chain itself:

> **A token cannot be created unless, in the same transaction, the team's share
> is locked and every other token is put on a public sale.**

The `launch` minting policy refuses to mint unless a minimum share of the supply
goes straight into the linear vesting contract of IOG's ContractsLibrary, for a
minimum time, and the rest goes to one public sale at a fixed price. The team
gets **zero free tokens**. The supply is minted once and can never grow.

The sale is built so the team cannot quietly buy it out:

- it opens only after a delay, so it is public before anyone can buy;
- each purchase is capped, and the tokens are released on a linear ramp, so
  nobody can buy the sale in one go, however many purchases they chain;
- selling out must raise a minimum, so a dust price is impossible;
- **the ADA each buyer pays is itself locked for the team** in the same vesting
  contract, released over months from that purchase.

All of these minimums are part of the token's policy id. Nobody can lower them
afterwards: not the team, and not us.

For the buyer this becomes a single question with a yes-or-no answer. Paste a
policy id into the **Verifier** and it says whether the team is locked, how
much and until when, that the team got no free tokens, and how the sale is
going: price, sold, raised and every buyer. The verifier trusts no registry and
no metadata: it recomputes the policy id from the launch transaction, so a fake
"Rugproof" token cannot pass.

**Try it on preprod:** <https://leonardoprimero.github.io/rugproof/> (Verify
needs no wallet; Launch, Buy and Claim need a CIP-30 wallet such as Lace).

## What is built

| Piece | Status |
|------------------------------------------|------|
| `launch` minting policy and `sale` validator (Aiken), 187 tests | Done |
| Three rounds of independent adversarial review; every finding fixed and pinned by a test | Done |
| Launch, buy, claim and close transaction builders, CLI, end-to-end test on a local devnet | Done |
| Settings (pause, launch fee, sale fee, treasury) on ContractsLibrary Settings | Done |
| Verifier: recomputes the policy id, follows the sale purchase by purchase, no registry | Done |
| Web app: verify, launch, buy and claim; one command locally, hosted for preprod | Done |
| Deployed on preprod with a demo token whose sale is open | Done |

The project was generated with `cardano-init` and composes three ContractsLibrary
pieces as published: linear vesting, Settings and pluggable credentials. We
wrote two small validators: the policy that enforces the launch, and the sale.

## Why this is different

- **Checked by the chain, not by a website.** Existing "locks" are a claim made
  after the fact. Here the token does not exist unless the lock and the public
  sale do.
- **The money is locked too.** Presale platforms hand the raise to the team.
  Here every buyer's ADA vests for the team over months, so there is no pile
  of cash to run away with.
- **No trust in the launchpad.** The floors are immutable parameters. The admin
  can pause new launches or change the fees for future launches, and nothing
  else.
- **No registry to corrupt.** Verification is a hash recomputation from public
  data. Any wallet, DEX or explorer can run it.
- **Reviewed adversarially.** Three rounds of independent attack on the
  contracts closed a dust-price self-buy, purchases chained in one block and
  fast-vesting late purchases, each pinned by a test.
- **Honest about its limits.** Nothing on-chain can tell a team's wallet from a
  buyer's: a team can still buy its own sale through other wallets, but only at
  the public price, no faster than the ramp, in public, with that money locked
  for itself. Rugproof does not vouch for the project.

## Market

Cardano has passed 11 million token policies [4], and launch tooling already
earns money on it: Snek.fun, a memecoin launchpad, reported more than 78 million
ADA of trading volume in its first year [5], on which it charges a 1% platform
fee [6], plus 25 ADA for each token created [7].

The market is real, but memecoin activity is falling. A third-party dashboard
counts 23,584 Snek.fun launches since August 2024 [8], yet Cardano's app directory records only 864
Snek.fun transactions in the 30 days to 5 December 2026 [9]. Solada, another
Cardano launchpad, had launched 886 coins by 7 December 2026 [10]. This is why
the plan below targets teams, verification and integrations rather than
memecoin volume.

### Pricing benchmarks

Teams already pay to make their allocation credible:

| Service | What it charges | Who pays | Source |
|-------------|------------------------|------------------|----|
| Team Finance | USD 150 per token lock, paid in the chain's native token | Teams locking an allocation | [11] |
| UNCX (Ethereum) | 0.05 ETH + 0.1% of the vested tokens | Teams vesting an allocation | [12] |
| PinkSale | 1 BNB + 5% of the funds raised | Teams running a presale | [13] |
| Snek.fun (Cardano) | 25 ADA per memecoin created | Memecoin creators | [7] |

Rugproof's customer is a team with a real allocation that wants to be believed:
the segment that pays Team Finance and UNCX today. It is not the memecoin
creator, whose launch by design has no team allocation to lock. The difference
from the lock services is that they hold tokens after the token exists; with
Rugproof the lock is a condition for the token to exist at all, and anyone can
check it.

## Business model

Four revenue lines. The first two are already enforced on-chain.

1. **Launch fee.** A flat fee per launch, paid on-chain to the treasury and
   enforced by the policy. The preprod deployment charges 25 ADA for testing.
   The fee lives in the Settings UTxO, not in the policy, so the admin sets the
   mainnet fee without touching the policy or its floors. Proposed mainnet fee:
   **1,000 ADA, about USD 128** at ADA = USD 0.128 on 10 December 2026 [14],
   below Team Finance's USD 150 for a lock alone [11]. For that price a team
   gets the token, the lock, the public sale and a public proof in one
   transaction.
2. **Sale fee.** **1% of every purchase**, paid by the buyer on top of the
   price and enforced by the `sale` validator. It is live on preprod. PinkSale
   takes 5% of the funds raised [13]; ours is a fifth of that, and the team
   keeps the whole raise.
3. **Verification API and badge.** Wallets, DEXs, aggregators and explorers
   query "is this token Rugproof, and what is locked?" and show a badge. The
   check itself stays free and open; what is sold is a hosted, indexed,
   always-on answer with an SLA.
4. **Launch partner tier.** Existing launchpads add a "team locked" option built
   on the `launch` policy, with a revenue share per launch.

### Unit economics

Costs are low by design: no backend is needed to launch, buy or verify, and the
web app is static.

| Assumption | Conservative | Base | Ambitious |
|------------------------------|----------:|----------:|----------:|
| Launches per year | 50 | 200 | 800 |
| Launch fee revenue (1,000 ADA each) | 50,000 ADA | 200,000 ADA | 800,000 ADA |
| Sale fee revenue (1% of 10,000 ADA raised per launch) | 5,000 ADA | 20,000 ADA | 80,000 ADA |
| API customers (500 ADA a month each) | 0 | 2 | 6 |
| API revenue per year | 0 ADA | 12,000 ADA | 36,000 ADA |
| Partner launches (250 ADA revenue share each) | 0 | 50 | 200 |
| Partner revenue per year | 0 ADA | 12,500 ADA | 50,000 ADA |
| **Total revenue per year** | **55,000 ADA** | **244,500 ADA** | **966,000 ADA** |
| Running costs per year (hosting, indexer, domain) | 3,000 ADA | 6,000 ADA | 15,000 ADA |
| **Operating result per year** | **52,000 ADA** | **238,500 ADA** | **951,000 ADA** |
| Total revenue in USD | USD 7,040 | USD 31,296 | USD 123,648 |
| Running costs in USD | USD 384 | USD 768 | USD 1,920 |
| **Operating result in USD** | **USD 6,656** | **USD 30,528** | **USD 121,728** |

USD figures use ADA = USD 0.128 [14] and move with the ADA price. Only the price
is a measurement; every other row is an assumption:

- **Launch fee:** 1,000 ADA, set just below the Team Finance benchmark [11].
- **Sale fee:** 1% of what buyers pay, on top of the price, a fifth of
  PinkSale's 5% [13]. **Assumed average raise: 10,000 ADA per launch**
  (about USD 1,280), so 100 ADA of sale fee per launch. Counted on our own
  launches only, not on partner launches.
- **Launches:** the base case needs about 17 team launches a month, a small
  share of the launch activity Cardano has already shown [8]-[10].
- **API:** 500 ADA (about USD 64) a month per customer; none in the
  conservative case.
- **Partners:** 250 ADA (about USD 32) per partner launch, a quarter of our
  own fee.
- **Running costs:** a static site, a paid chain-indexer plan and a domain.

The one-off cost before mainnet is a security audit. Rugproof adds two small
validators, already reviewed adversarially in three rounds; simple
smart-contract audits typically cost USD 5,000-20,000 [15]. The base case earns
about USD 2,544 a month, so it repays the upper end (USD 20,000, about 156,250
ADA) in about 8 months; the conservative case earns about USD 555 a month and
repays the lower end (USD 5,000) in about 9 months. We treat the audit as the
first use of prize or grant money.

The business does not depend on token speculation. It earns when honest teams
launch, when buyers trust those launches enough to buy, and when platforms want
to show their users which teams are locked.

## Go to market

1. **Mainnet, audited.** Two small validators to audit; the rest is
   ContractsLibrary. Mainnet floors: a 24-hour opening delay and a 7-day ramp.
2. **First ten launches by hand**, with teams from the Latin American Cardano
   community.
3. **Verifier first.** The verifier is useful before a single token launches
   through us: it tells a buyer that a token is *not* locked. That brings the
   buyers, and buyers are what teams follow.
4. **Integrations.** One wallet and one DEX showing the badge.

## Roadmap

- **Now:** launch policy, public sale, builders, verifier and web app, live
  on preprod.
- **Next:** audit, mainnet deploy, multiple team beneficiaries per launch,
  cliff schedules when ContractsLibrary supports them.
- **Later:** locked liquidity with the same rule, verification API, partner tier.

## Team

Leonardo Caliva, software developer, Argentina. Built solo during the hackathon.

## Sources

1. Solidus Labs study on Solana rug pulls and pump-and-dumps, May 2025, as
   reported by CoinDesk, 7 May 2025:
   <https://coindesk.com/business/2025/05/07/98-of-tokens-on-pump-fun-have-been-rug-pulls-or-an-act-of-fraud-new-report-says>
2. DappRadar, as reported by Cointelegraph, 18 Apr 2025:
   <https://cointelegraph.com/news/2025-shaping-up-fewer-but-more-impactful-rugpulls-dapp-radar>
3. Chainalysis, "2026 Crypto Crime Report: Scams", 13 Jan 2026:
   <https://chainalysis.com/blog/crypto-scams-2026/>
4. Blocknews, 29 Nov 2025:
   <https://blocknews.com/cardano-crosses-11-million-token-policies-here-is-why-this-milestone-matters-for-its-next-phase-of-growth>
5. Weekly Cardano Digest #91, 15 Sep 2025: <https://cardanonewsletter.com/p/91>
6. Snek.fun documentation, "Trading fees":
   <https://docs.snek.fun/how-it-works/trading-fees>
7. BeInCrypto, 7 Sep 2024, Snek.fun token creation fee:
   <https://beincrypto.com/snek-fun-triggers-cardano-record-volume/>
8. RealTap, Snek.fun statistics, December 2026: <https://realtap.app/snekfun>
9. Cardano.org app directory, Snek.fun, snapshot 5 Dec 2026:
   <https://cardano.org/apps/snek-fun/>
10. Solada, "How it works", 7 Dec 2026: <https://solada.fun/how-it-works>
11. Team Finance documentation, "Pricing":
    <https://docs.team.finance/team-finance-pricing>
12. UNCX documentation, "Token vesting" fees:
    <https://docs.uncx.network/availability-and-fees/fees/token-vesting/>
13. PinkSale documentation, "Service fees":
    <https://docs.pinksale.finance/service-fees>
14. CoinGecko, Cardano (ADA) price, 10 Dec 2026:
    <https://coingecko.com/en/coins/cardano>
15. Web3 Security, "Audit pricing guide":
    <https://web3security.ai/learn/audit-pricing-guide/>
