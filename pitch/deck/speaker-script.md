# rugproof: speaker script (20 minutes)

Deck: [`rugproof-deck.pdf`](rugproof-deck.pdf), 15 slides. Plan: about 15 minutes of talk and 5 minutes of live demo. The demo goes between slide 12 (Live on preprod) and slide 13 (Business model).

| Part | Slides | Time | Clock at the end |
|---|---|---|---|
| Problem and idea | 1-4 | 3:45 | 3:45 |
| How it works | 5-8 | 4:15 | 8:00 |
| Security, limits, tools | 9-11 | 3:45 | 11:45 |
| Live on preprod | 12 | 0:45 | 12:30 |
| Live demo | (browser) | 5:00 | 17:30 |
| Business, roadmap, close | 13-15 | 2:30 | 20:00 |

Speak slowly. Each line below is one or two breaths. Text in *italics* is an action, not something to say.

If the slot turns out shorter, or questions start early: shorten slide 3 to one sentence, skip slide 8 (the screenshots are in the demo anyway), and cut the demo to the Verify part only (two minutes).

---

## Slide 1. Title (0:00-0:45)

Hello, and thank you for having me. My name is Leonardo Caliva. I am a software developer from Argentina, and I built rugproof alone, during this hackathon.

Rugproof is a token launchpad on Cardano with one idea: the team gets no free tokens, and anyone can check that from the chain.

It is live on preprod, at the address on the slide. I will show it working in a few minutes.

## Slide 2. The problem (0:45-1:45)

Let me start with the problem.

Most new tokens are launched by people who can walk away with the money the next morning.

A study by Solidus Labs looked at about seven million tokens launched on one large Solana launchpad. Ninety-eight point six percent of them showed rug-pull or pump-and-dump behaviour. Only ninety-seven thousand kept even a thousand dollars of liquidity.

Chainalysis estimates seventeen billion dollars stolen in crypto scams and fraud in 2025.

And the people who lose are rarely traders. They are students and first-time buyers, who trusted someone presenting as an expert. That is the reason I built this.

## Slide 3. Why current answers fail (1:45-2:45)

So what do buyers get today to protect themselves?

A badge on a website that says "liquidity locked". A PDF audit. Or a team that says "our tokens are vested".

The badge shows a lock that was set up after the token existed, by a service you have to trust. The audit reviews code; it says nothing about what the team does with its own tokens tomorrow. And "our tokens are vested" is a promise.

All three come after the token exists. None of them can be checked by the person putting money in.

## Slide 4. The rule (2:45-3:45)

Rugproof turns this around with one rule, enforced by the chain:

*Read the quote on the slide slowly.*

A token cannot be created unless, in the same transaction, the team's share is locked and every other token is put on a public sale.

So the team gets zero free tokens. The supply is minted once and can never grow.

The money is locked too: the ADA every buyer pays goes into a vesting contract for the team, and is released over months.

And the minimums, how much is locked, for how long, and the sale rules, are written into the token's policy id. Nobody can lower them later. Not the team, and not me.

## Slide 5. How a launch works (3:45-5:00)

Here is what a launch looks like on-chain. It is one transaction.

On the left, the launcher's wallet spends one chosen UTxO. That makes the policy one-shot: it can mint only once. The Settings UTxO from ContractsLibrary is read as a reference input. It holds the fees, the treasury and a pause flag.

In the middle, the transaction mints the whole supply, and our `launch` policy checks every output that receives the token.

On the right, the three outputs it requires. First, the team lock, in ContractsLibrary's linear vesting contract: at least twenty percent of the supply, released over at least one hundred and eighty days. Second, the public sale: every other token, at a fixed price, at our `sale` validator. Third, the launch fee to the treasury.

If any of this is missing or short, the token never exists. There is no "fix it later".

## Slide 6. How a purchase works (5:00-6:15)

Now a purchase.

A buyer spends the sale UTxO and pays ADA. The sale validator checks that the sale is open, that the purchase takes at most five percent of the sale, and that the total sold is within what a linear release ramp has released so far. It also checks that there is only one sale input, so one payment cannot be counted twice.

On the right: the sale continues with the same terms. The buyer gets the tokens. And the price, in ADA, does not go to the team. It goes into ContractsLibrary's vesting contract, for the team, released over one hundred and eighty days from this purchase. The one percent fee is paid on top, to the treasury.

The example at the bottom is real: on preprod, two thousand tokens at two thousandths of an ADA each. Four ADA locked for the team until June 2027.

## Slide 7. The verifier (6:15-7:15)

The rule is only useful if a buyer can check it. That is the verifier.

You paste a policy id. No wallet needed.

The verifier takes the transaction that minted the token, and recomputes the policy id from the launchpad's parameters and each input of that transaction. Only a match passes. There is no registry and no metadata to trust, so a fake token called "rugproof" cannot pass.

Then it reads the lock: how much, until when, how much has vested. And it shows the floors the token was launched under.

On this screenshot, the answer for the demo token is "Yes": the team's share is locked until June 2027, and the team received no free tokens.

## Slide 8. The public sale (7:15-8:00)

The verifier also shows the sale: price, sold, what is released now, and every buyer.

On the left is the Buy view. It finds the real sale by following each purchase from the launch, so a copy of the sale is never offered.

And look at the buyers table. The second buyer is the team's own wallet. It happened during a test. It paid the public price, and that ADA is now locked for the team itself for one hundred and eighty days. Rugproof cannot prevent that. But it makes it visible, and it makes it slow and expensive.

## Slide 9. Security (8:00-9:30)

Security. The contracts were attacked before I shipped them.

Three rounds of adversarial review. In each round, two reviewers worked separately, trying to break the `launch` policy and the `sale` validator. These were independent AI review agents that I ran against the code and the specs, not an audit firm. Every finding had to be proven with a test that the old code accepted.

The table shows what they found and how it was fixed. The most serious: a team could set a dust price and buy the whole sale in the launch block. The fix is a minimum raise, an opening delay and a cap per purchase. Another one: purchases could be chained inside one block. The fix is the linear release ramp on the total sold.

Every fix is pinned by a test. In total, 187 on-chain tests in Aiken, and 186 off-chain tests, including an end-to-end run on a local Yaci devnet. In the final fix round, mutation testing killed 25 of 26 mutants; the one survivor is an equivalent mutant.

No reviewer found a way to steal or freeze funds, skip a fee, or redirect the proceeds. But this is not an audit, and I will not call it one.

## Slide 10. Honest limits (9:30-10:45)

I also want to be clear about what rugproof does not promise.

First: the team can still buy its own sale through other wallets. Nothing on-chain can tell who a buyer is. But it pays the public price, it waits for the opening, it cannot go faster than the ramp, and its money is locked for itself. Everyone can see it.

Second: there is one sale UTxO per token. If two buyers build against the same state, one goes through and the other signs again.

Third: the guarantees are only as strong as the floors. The floors are immutable and part of every policy id, and the verifier shows them.

And fourth: neither rugproof nor ContractsLibrary is audited yet. Rugproof checks the lock and the sale. It does not vouch for a project.

## Slide 11. Designated tools (10:45-11:45)

About the designated tools.

The first commit of the repository is the project generated by cardano-init, with the contracts-library option: Aiken, MeshJS and Yaci DevKit. I kept its structure. The on-chain build writes the blueprint, and the off-chain code and the web app read only that. `just build` and `just test` pass, including the devnet end-to-end test.

ContractsLibrary is used as published. Its linear vesting holds every team lock and every purchase's ADA. Its Settings hold the fees, the treasury and the pause flag. Its authorization module decides who may close a sale.

I wrote two validators: the `launch` policy and the `sale`. Everything else is the library, unmodified.

## Slide 12. Live on preprod (11:45-12:30)

Everything is deployed on preprod since the tenth of December. The addresses are here and in the README.

The demo token, RUGPROOF: one million minted once, two hundred thousand locked for the team for one hundred and eighty days, eight hundred thousand on public sale.

Let me show you.

*Switch to the browser. Start the demo runbook below.*

## Live demo (12:30-17:30)

See "Live-demo runbook" below.

## Slide 13. Business model (17:30-18:45)

*Back to the deck.*

How this makes money.

Two fees are already enforced on-chain. A launch fee: twenty-five ADA on preprod. On mainnet I propose one thousand ADA, about one hundred and twenty-eight dollars, which is below what Team Finance charges for a token lock alone. And a sale fee of one percent of each purchase, paid by the buyer on top. PinkSale, for comparison, takes five percent of the raise.

On top of that, two services: a hosted verification API with a badge for wallets and explorers, while the check itself stays free; and a partner tier for other launchpads.

The table is a model, and every input except the ADA price is an assumption. In the base case, two hundred launches a year, the operating result is about two hundred and thirty-eight thousand ADA, around thirty thousand dollars. Running costs are low, because there is no backend.

The one cost before mainnet is an audit, typically five to twenty thousand dollars for contracts this size. The base case pays that back in about eight months.

## Slide 14. Roadmap (18:45-19:30)

The roadmap starts with the audit.

Now: everything you saw is live on preprod. The app can also run locally on Koios with no key, which matters because Blockfrost is shutting down.

Next: an independent audit of the two validators, then mainnet, with stronger floors: a twenty-four-hour opening delay and a seven-day ramp. Then the first ten launches by hand, with teams from the Latin American Cardano community.

Later: locked liquidity under the same rule, the verification API in one wallet and one DEX, and a partner tier.

## Slide 15. Closing (19:30-20:00)

To close: a token launched through rugproof cannot exist without its team locked and the rest on public sale. And anyone can check it, before they buy.

The app, the code and the specs are on the slide. Thank you. I am happy to take questions.

---

## Live-demo runbook (5 minutes)

### Before the call (the day before and 30 minutes before)

- Browser with Lace, network set to **Preprod**. Use a wallet that is **not** the team wallet, with at least 20 test ADA, so the purchase appears as a new buyer. If you have to use the team wallet, say so on camera.
- Open three tabs in this order:
  1. <https://leonardoprimero.github.io/rugproof/> on **Verify**.
  2. The same app on **Buy**.
  3. The demo launch on Cardanoscan: <https://preprod.cardanoscan.io/transaction/9a07b7a9eed633a876c37dcec4e3c595f91b2fa263c4811b2eca758cd9a97ccc>.
- Keep the policy id on the clipboard: `0e0827586d260a762456a5eb82ec8536e67388a3777feb1964040eb2`.
- Run one Verify check 30 minutes before, to warm up and to see today's numbers. The numbers change over time: the release ramp ended on 13 Dec 2026 at 20:26 UTC, so the whole sale is released and "buyable now" is the 5% cap (40,000). Read numbers from the screen; do not quote the screenshots.
- Browser zoom 125%, bookmarks bar hidden, notifications off.
- Have the deck PDF open in another window for the fallback, and the recorded demo video ready to play.

### Steps

| Time | Click | Say |
|---|---|---|
| 0:00 | Tab 1, **Verify**. Paste the policy id. Click **Check token**. | "This is the hosted app, on preprod. Verify needs no wallet. I paste the policy id of the demo token." |
| 0:10-0:40 | Wait for the answer. | While waiting: "It reads the chain one request at a time, because free API tiers limit bursts. It is fetching the mint transaction and recomputing the policy id from its inputs. Nothing comes from a database of ours." |
| 0:40 | Point at the green verdict. | "Yes: the team's share is locked until June 2027, and the team received no free tokens at launch." |
| 0:55 | Open the rules box ("This launchpad's rules"). | "These are the floors, fixed when the launchpad was deployed: twenty percent locked, a hundred and eighty days, a minimum raise, a ten-minute delay, five percent per purchase, a three-day ramp." |
| 1:15 | Scroll to **Public sale** and **Buyers**. | "Here is the sale: the price, what is sold, what is still for sale, and every buyer. You can see the team's own test purchase here. Visible." |
| 1:40 | Tab 2, **Buy**. Paste the policy id. Click **Find the sale**. | "Now I buy, as any user would. The app finds the real sale by following each purchase from the launch." |
| 2:00 | Under "Connect a wallet on preprod", click **Lace**; approve in the pop-up. | "I connect Lace, on preprod." |
| 2:15 | Type **1000** in "How many RUGPROOF". | "I buy one thousand tokens. The screen shows the price, the fee, the total, and that this ADA is locked for the team for one hundred and eighty days." Read the numbers from the screen. If the fee looks higher than one percent: "On a purchase this small, the fee and the lock are raised to the ledger's minimum UTxO, about one ADA each. At real sizes it is one percent." |
| 2:40 | Click **Buy**. Sign in Lace. | "I sign." |
| 2:50-3:50 | Wait for confirmation (usually 20 to 60 seconds on preprod). | Say, in order, while waiting: "This transaction has four outputs: the sale continues with the same terms; I get my tokens; the price goes to the ContractsLibrary vesting contract, for the team, starting from this purchase; and the one percent fee goes to the treasury." Then: "If I tried to buy more than five percent, or before the sale opened, or tried to send the ADA to the team directly, the sale validator would reject the transaction. Those are tests in the repository, and the devnet end-to-end test submits several of them to a real node and checks that the node rejects them." |
| 3:50 | Tab 1, **Verify**, click **Check token** again. | "Back to the verifier. The new purchase is in the buyers table, and the amount sold went up." |
| 4:30 | Optional, if time: tab 3, Cardanoscan, the launch transaction's outputs. | "And this is the launch transaction on an independent explorer: the vesting output, the sale output and the fee." |
| 5:00 | Back to the deck, slide 13. | "So that is the product. Now, how it makes money." |

### If something goes wrong

- **Verify takes more than 60 seconds, or shows a provider error (for example a rate limit):** say "Preprod's public API is slow right now; let me show you the same screens I captured earlier," and go to slides 7 and 8. Then try **Check token** once more at the end of the demo.
- **Lace does not connect, or the purchase does not confirm within about 90 seconds:** say "Preprod is slow today, so I will show the recorded version of this purchase," and play the 2-minute demo video. The purchase transaction may still confirm later; if it does, show it in Verify at the end.
- **The purchase fails because another purchase spent the sale first:** say "Someone bought in the same block. That is the one-sale-UTxO limit I mentioned. The app rebuilds against the new sale," then click **Find the sale** again and repeat the purchase.
- **Nothing works (network down):** stay on the deck. Slides 7 and 8 are real screenshots of the hosted app, and every transaction on slide 12 is on Cardanoscan.
