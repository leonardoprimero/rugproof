---
title: "Rugproof"
subtitle: "Token launches where the team cannot sell on day one, and anyone can check it"
author: "Leonardo Caliva · Cardano DevX Hackathon · December 2026"
---

## The problem

Most new tokens are launched by people who can walk away with the money the next
morning, and buyers have no practical way to tell which ones.

- Solidus Labs analysed about 7 million tokens launched on Pump.fun and found
  that 98.6% showed rug-pull or pump-and-dump behaviour; only 97,000 kept at
  least USD 1,000 of liquidity [1].
- In February 2025 the LIBRA token, promoted by Argentina's president, lost
  about 94% of its value within hours after insiders cashed out roughly
  USD 107 million [2].
- DappRadar reports fewer rug pulls in 2025 than in 2024, but larger ones, and
  mostly memecoins [3]. Chainalysis estimates USD 17 billion stolen in crypto
  scams and fraud in 2025 [4].

The people who lose are rarely traders. They are students and first-time buyers
who trusted someone presenting as an expert. Today the tools they are offered
are promises: a "locked liquidity" badge on a website, a PDF audit, a team that
says its tokens are vested. None of these can be checked by the buyer.

## The solution

Rugproof is a launchpad with one rule, enforced by the chain itself:

> **A token cannot be created unless the team's share is locked in the same
> transaction that creates it.**

The `launch` minting policy refuses to mint unless a minimum share of the supply
goes straight into the linear vesting contract of IOG's ContractsLibrary, for a
minimum time. The supply is minted once and can never grow. The vesting contract
has no path that releases locked tokens early, to the team or to anyone else.

The minimums are part of the token's policy id. Nobody can lower them afterwards:
not the team, and not us.

For the buyer this becomes a single question with a yes-or-no answer. Paste a
policy id into the **Verifier** and it says whether the team is locked, how
much, until when, how much has already vested, and where the rest of the supply
went at launch. The verifier trusts no registry and no metadata: it recomputes
the policy id from the launch transaction, so a fake "Rugproof" token cannot
pass.

## What is built

| Piece | Status |
|---|---|
| `launch` minting policy (Aiken), 27 tests, independently verified against the real vesting validator | Done |
| Launch and claim transaction builders, CLI, end-to-end test on a local devnet | Done |
| Settings (pause, fee, treasury) on ContractsLibrary Settings | Done |
| Verifier: recomputes the policy id from the launch transaction, no registry | Done |
| Web app: verify, launch and claim, started with one command | Done |

The project was generated with `cardano-init` and composes three ContractsLibrary
pieces as published: linear vesting, Settings and pluggable credentials. We wrote
one validator, about 100 lines of logic.

## Why this is different

- **Checked by the chain, not by a website.** Existing "locks" are a claim made
  after the fact. Here the token does not exist unless the lock does.
- **No trust in the launchpad.** The floors are immutable parameters. The admin
  can pause new launches or change the fee, and nothing else.
- **No registry to corrupt.** Verification is a hash recomputation from public
  data. Any wallet, DEX or explorer can run it.
- **Honest about its limits.** Rugproof proves one fact: the team's share is
  locked. It does not vouch for the project, and the verifier shows where the
  unlocked supply went so buyers can judge it.

## Market

Cardano has passed 11 million token policies [5]. Demand for launch tooling on
Cardano pays: Snek.fun, a memecoin launchpad, reported more than 78 million ADA
of trading volume in its first year [6], on which it charges a 1% platform fee
[7]. Launch tooling earns money on Cardano today, and none of it gives the buyer
a guarantee about the team.

Our customers are the teams that want to be believed: projects that intend to
stay and need a way to prove it that costs less than an audit and says more than
a promise.

## Business model

Three revenue lines, in the order we will turn them on.

1. **Launch fee.** A flat fee per launch, paid on-chain to the treasury and
   enforced by the policy. It is already implemented. Proposed: 25 ADA.
2. **Verification API and badge.** Wallets, DEXs, aggregators and explorers
   query "is this token Rugproof, and what is locked?" and show a badge. The
   check itself stays free and open; what is sold is a hosted, indexed,
   always-on answer with an SLA.
3. **Launch partner tier.** Existing launchpads add a "team locked" option built
   on the `launch` policy, with a revenue share per launch.

### Unit economics

Costs are low by design: no backend is needed to launch or to verify, and the
web app is static.

| | Conservative | Base | Ambitious |
|---|---:|---:|---:|
| Launches per year | 150 | 600 | 2,400 |
| Launch fee revenue (25 ADA each) | 3,750 ADA | 15,000 ADA | 60,000 ADA |
| API customers (at 400 ADA per month) | 2 | 8 | 20 |
| API revenue per year | 9,600 ADA | 38,400 ADA | 96,000 ADA |
| Partner launches (rev share 10 ADA each) | 0 | 1,000 | 6,000 |
| Partner revenue per year | 0 | 10,000 ADA | 60,000 ADA |
| **Total revenue per year** | **13,350 ADA** | **63,400 ADA** | **216,000 ADA** |
| Running costs per year (hosting, indexer, domain) | 3,000 ADA | 6,000 ADA | 15,000 ADA |
| **Operating result per year** | **10,350 ADA** | **57,400 ADA** | **201,000 ADA** |

Every figure in this table is an assumption, not a measurement. The one-off cost
before mainnet is a security audit of a single small validator; we treat it as
the first use of prize or grant money, and the base case repays an audit of
30,000 ADA in about six months.

The business does not depend on token speculation. It earns when honest teams
launch and when platforms want to show their users which teams are locked.

## Go to market

1. **Mainnet, audited.** One validator to audit; the rest is ContractsLibrary.
2. **First ten launches by hand**, with teams from the Latin American Cardano
   community, where the LIBRA case made the problem concrete for everyone.
3. **Verifier first.** The verifier is useful before a single token launches
   through us: it tells a buyer that a token is *not* locked. That brings the
   buyers, and buyers are what teams follow.
4. **Integrations.** One wallet and one DEX showing the badge.

## Roadmap

- **Now:** policy, builders, verifier and web app on preprod.
- **Next:** audit, mainnet deploy, multiple team beneficiaries per launch,
  cliff schedules when ContractsLibrary supports them.
- **Later:** locked liquidity with the same rule, verification API, partner tier.

## Team

Leonardo Caliva, software developer, Argentina. Built solo during the hackathon.

## Sources

1. Solidus Labs, "Solana Rug Pulls & Pump-and-Dumps", May 2025, as reported by
   CoinDesk: coindesk.com/business/2025/05/07/98-of-tokens-on-pump-fun-have-been-rug-pulls-or-an-act-of-fraud-new-report-says
2. Cointelegraph, 15 Feb 2025: cointelegraph.com/news/milei-libra-token-scandal-107m-rug-pull
3. DappRadar, as reported by Cointelegraph, 18 Apr 2025: cointelegraph.com/news/2025-shaping-up-fewer-but-more-impactful-rugpulls-dapp-radar
4. Chainalysis, "2026 Crypto Crime Report: Scams", 13 Jan 2026: chainalysis.com/blog/crypto-scams-2026
5. Blocknews, 29 Nov 2025: blocknews.com/cardano-crosses-11-million-token-policies-here-is-why-this-milestone-matters-for-its-next-phase-of-growth
6. Weekly Cardano Digest #91, 15 Sep 2025: cardanonewsletter.com/p/91
7. Snek.fun documentation, "Trading fees": docs.snek.fun/how-it-works/trading-fees
