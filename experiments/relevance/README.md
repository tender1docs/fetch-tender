# AI relevance check on 100 tenders (28 Nov 2026)

Question: given only the keyword `food`, can the AI find the related tenders?

Sample: the 17 food tenders listed in `../meaning/expected.json` before earlier runs, plus 83 random others,
shuffled with a fixed seed. One call to `gemini-3.8-flash` on Vertex.

## Result

| | |
|---|---|
| Known food tenders found | 16 of 17 |
| Flagged tenders that were not on the known list | 0 |
| Found by the plain word "food" | 1 of 17 |
| Tokens | 5,907 in, 91 out, 0 thinking |
| Cost | about ₹0.45, from token counts and third-party price listings at ₹95 per dollar |

The one miss (`tg:749098`) was caused by this script: it cut headlines at 200 characters, and
"Food grains, Food commodities, edible oils, Pulses, Rice" come after that point. A smaller re-check with full headlines found it (below).

## Limits

One keyword, one run. 17% of the sample was food, against 17 known in all 2,771 tenders, so wrong
results may be more common on real data. The known list is our own judgment. Headlines and department
names only; no documents.

## Re-check with full headlines (same day)

20 tenders from the same sample (the missed one, 3 other food, 16 non-food), headlines not shortened, same
model and prompt (`--full`, `result-full.json`). The missed tender was found, 4 of 4 food tenders were
flagged and none of the 16 others. 1,193 tokens in, 31 out, about ₹0.10. Total for both calls about ₹0.55.
This was a smaller list; the 100 were not repeated in full, so there is no single 17-of-17 run.

`run.ts` needs `../laya/tenders.json` (not stored here) and `VERTEX_CREDENTIALS`. Without `--send` it only
counts tokens. It will not send again while that run's result file exists.
