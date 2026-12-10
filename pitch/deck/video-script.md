# rugproof: 2-minute demo video (shot list)

A screen recording of the hosted app on preprod, with Lace, narrated in English. Target length 2:00 (no more than 2:15). It doubles as the fallback for the live demo.

## Setup

- **Recorder:** QuickTime Player → File → New Screen Recording (or Cmd+Shift+5). Click *Options*: microphone = your headset or built-in microphone; *Show Mouse Clicks* on. Choose *Record Selected Portion* and select the browser window only.
- **Browser:** a clean profile, bookmarks bar hidden, notifications off (Focus mode on), zoom 125%, window about 1440 x 900.
- **Wallet:** Lace on **Preprod**, a wallet that is not the team's, with at least 20 test ADA. Unlock it before recording.
- **Tabs, in order:**
  1. <https://leonardoprimero.github.io/rugproof/> on **Verify**.
  2. The same app on **Buy**.
- **Clipboard:** the demo token's policy id, `0e0827586d260a762456a5eb82ec8536e67388a3777feb1964040eb2`.
- **Before recording:** run one Verify check, so you know today's numbers. Read numbers from the screen; they change over time.
- **Editing:** the chain waits (Verify loading, the purchase confirming) are longer than the narration. Either keep talking over them as written, or cut them: in QuickTime, View → Show Clips, put the playhead at the start of the wait, Edit → Split Clip, do the same at the end, select the middle clip and press Delete. Export with File → Export As → 1080p.

Speak slowly; leave a one-second pause between shots so cuts are clean. Button labels below are those of the hosted app on 10 Dec 2026; if the app is updated, rehearse once and adjust.

## Shots

| # | Time | On screen (exact actions) | Narration |
|---|---|---|---|
| 1 | 0:00-0:12 | Tab 1, Verify view, empty. Mouse still. | "This is rugproof, a token launchpad on Cardano where the team gets no free tokens, and anyone can check it from the chain. It's live on preprod." |
| 2 | 0:12-0:22 | Click the **Policy id** field, paste the policy id, click **Check token**. | "Verify needs no wallet. I paste the policy id of our demo token and check it." |
| 3 | 0:22-0:40 | Wait for the green verdict (cut the wait if long). Move the mouse slowly under the verdict. | "The verifier recomputes the policy id from the transaction that minted the token. The answer: the team's share is locked until June 2027, and the team received no free tokens at launch." |
| 4 | 0:40-0:52 | Scroll down to **Public sale**, then to the **Buyers** table. | "Every other token is on a public sale, at one price for everyone. Here is what's sold, what's released, and every buyer." |
| 5 | 0:52-1:02 | Tab 2, **Buy**. Paste the policy id, click **Find the sale**. | "Now I buy, like any user. The app finds the real sale by following every purchase from the launch." |
| 6 | 1:02-1:12 | Under "Connect a wallet on preprod", click **Lace**; approve in the Lace pop-up. In Lace itself, check that the network is Preprod. | "I connect Lace, on preprod." |
| 7 | 1:12-1:24 | Type **1000** in "How many RUGPROOF". Hover over the cost, fee and lock lines. | "I buy a thousand tokens. The price doesn't go to the team: it's locked for the team in ContractsLibrary's vesting contract, released over a hundred and eighty days. The one percent fee is paid on top." |
| 8 | 1:24-1:34 | Click **Buy**. In Lace, review and click **Confirm** / sign. | "I sign. The sale validator checks the opening time, the five percent cap and the release ramp." |
| 9 | 1:34-1:46 | The confirmation message (cut the wait). | "Confirmed. My tokens are in my wallet, and the ADA is in a lock the team can only claim as it vests." |
| 10 | 1:46-1:56 | Tab 1, click **Check token** again; scroll to **Buyers** and point at the new row. | "Back in the verifier, the new purchase is in the buyers table. Every purchase is public, the team's too." |
| 11 | 1:56-2:05 | Scroll back to the top of the page and stop. | "The code, the specs and the tests are at github.com/leonardoprimero/rugproof. Rugproof checks the lock and the sale; it doesn't vouch for a project. Thanks for watching." |

## If something goes wrong while recording

- **Verify or Find the sale shows a provider error:** wait a minute and retry; the free API tier limits bursts. Cut the failed take.
- **The purchase is rejected because someone else bought first:** click **Find the sale** again and repeat shots 7-8. Cut the failed take.
- **Lace shows the wrong network:** switch Lace to Preprod, reload the page, start again from shot 5.
- **The purchase does not confirm within two minutes:** stop, check the transaction later in Verify, and record shots 9-11 once it appears.
