# Local model trial (1 Dec 2026)

Question: can a free model running on this machine (through Ollama) replace Gemini for sorting headlines and reading eligibility?
Machine: GTX 1050 Ti (4 GB), 30 GB memory, 8 cores. Models: qwen2.5:3b and 7b. Same prompts as the app.

## Headline sorting: the same 100 tenders Gemini was given (keyword "food", 17 known food tenders)

| | Found | False alarms | Time |
|---|---|---|---|
| Gemini (earlier trial) | 16 of 17 (17 with full headlines) | 0 | one call |
| qwen2.5:3b, 100 per request, run 1 | 2 of 17 | 1 | 41 s |
| qwen2.5:3b, 100 per request, run 2 | 8 of 17 | 39 | 95 s |
| qwen2.5:3b, 20 per request | 7 of 17 | 9 | 44 s |

The same request gave different answers on two runs.

## qwen2.5:7b headline sorting (same 100 tenders, one run each)

| Per request | Found | False alarms | Time |
|---|---|---|---|
| 100 | 7 of 17 | 5 | 77 s |
| 20 | 16 of 17 | 0 | 56 s (same call as Gemini on all 100) |

A one-headline-per-request run was stopped at 47 of 100, with no result.

## Eligibility reading and summaries

Not measured with either model. The runs were stopped before one tender finished, because they were too slow on this
machine (7B runs two thirds on the processor). Scanned PDFs were also not readable: these models take text only.

Decision: not usable here, because eligibility and summaries are the point and they take too long. Keep Gemini.

## Running again

`sort.ts [--model m] [--batch n] [--all]` needs `../laya/tenders.json`. `extract.ts` needs `MONGO_URL` pointing at a local copy of the database.
