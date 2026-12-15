# Laya trial (27 Nov 2026)

Question: can Laya, a free model running on our own machine, find tenders that our keywords miss?
Test company: a food supplier (sugar, spices, pulses, jaggery, grains, edible oil). Not part of the product.

## Result over 2,771 tender headlines

| Method | Flagged | Of the 9 known relevant |
|---|---|---|
| Keywords | 6 | 6 |
| Laya, 7-choice question | 67 | 9 |
| Laya, 2-choice question | 62 | 4 |
| Laya, yes/no question | 362 | 9 |

- Of the 67: 9 known relevant, 5 food items the company still has to confirm, 53 others.
  Of the 53, three more are almonds or eggs. No new confirmed match for the listed products was found.
- Five promising or unclear new finds had their documents or website details checked without paid AI.
  Flower decoration, general consumables and almonds are not listed products. The dhall rice licence
  has the bidder paying the highest bid. The acacia jaggery licence looks similar from its title,
  but its Telugu text did not read cleanly, so it is unconfirmed.
- Speed on an 8-core i7-9700F without a graphics card: about 2 seconds per tender, 94 minutes in all,
  2.2 GB peak memory.

Decision: do not add Laya for now.

Limits: the "relevant" labels are our own judgment, the three keyword misses were known before the run,
the 7-choice question turned out best only after comparing all three, and nobody checked every
unflagged tender.

## Running again

`run.ts` needs `tenders.json` (a list of id, title, department, category exported from the database,
not stored here). It overwrites `scores.jsonl`.
