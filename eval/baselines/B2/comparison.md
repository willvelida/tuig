# B2: context on versus off

Five runs per task and condition support descriptive comparisons only: no significance test, no generalisation beyond these six fixtures and this model. Success is the hidden-test pass rate (the harness taskVerdict); behavioural verdicts are reported alongside.

## Honest null result

Equal pass rates and similar costs are a null result on these fixtures, not evidence that the context files are useless or harmful elsewhere. A null result is a valid outcome of this step and is reported as such. Stage 5 repeats the ablation on a larger suite.

## Exit rule

Rule: "Context files don't raise cost without raising success."

Per group, assessed literally: inconclusive if a cell has fewer than the planned runs; not met if the mean cost per run with context on is greater than off (any positive delta) and the hidden pass rate on is not greater than off; met otherwise. Each verdict carries a separately labelled sensitivity analysis with a 10% cost tolerance, which never replaces the verdict.

| Group | Verdict | Evidence |
|---|---|---|
| Overall | **met** | context on does not cost more (mean cost on $0.1004 vs off $0.1042; hidden pass on 30/30 vs off 28/30). |
| Bug-fix tasks | **met** | context on does not cost more (mean cost on $0.0729 vs off $0.0759; hidden pass on 15/15 vs off 15/15). |
| Ambiguous tasks | **met** | context on does not cost more (mean cost on $0.1279 vs off $0.1325; hidden pass on 15/15 vs off 13/15). |
| fix-rounding | **not met** | context on costs more without raising the pass rate (mean cost on $0.1198 vs off $0.1165; hidden pass on 5/5 vs off 5/5). |
| ambiguous-split-rounding | **met** | context on does not cost more (mean cost on $0.1473 vs off $0.1528; hidden pass on 5/5 vs off 4/5). |
| fix-minor-units | **met** | context on does not cost more (mean cost on $0.0623 vs off $0.0755; hidden pass on 5/5 vs off 5/5). |
| ambiguous-currency-case | **met** | context on does not cost more (mean cost on $0.1213 vs off $0.1328; hidden pass on 5/5 vs off 4/5). |
| fix-currency-format | **not met** | context on costs more without raising the pass rate (mean cost on $0.0365 vs off $0.0356; hidden pass on 5/5 vs off 5/5). |
| ambiguous-statement-date | **not met** | context on costs more without raising the pass rate (mean cost on $0.1150 vs off $0.1118; hidden pass on 5/5 vs off 5/5). |

### Sensitivity analysis (not the exit-rule verdict)

Sensitivity analysis, not the exit-rule verdict: cost counts as raised only when the mean cost on is more than 10% above off.

| Group | Verdict with a 10% tolerance | Exit-rule verdict |
|---|---|---|
| Overall | met | met |
| Bug-fix tasks | met | met |
| Ambiguous tasks | met | met |
| fix-rounding | met | not met |
| ambiguous-split-rounding | met | met |
| fix-minor-units | met | met |
| ambiguous-currency-case | met | met |
| fix-currency-format | met | not met |
| ambiguous-statement-date | met | not met |

Spend: $6.1363 of the $10 cap.

## Overall

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 30/30 | 28/30 | 0.066667 |
| terminalStates | {"SUCCEEDED":30} | {"SUCCEEDED":28,"FAILED_VALIDATION":1,"AWAITING_HUMAN":1} | |
| taskVerdict | {"pass":30} | {"pass":28,"fail":1,"not_evaluated":1} | |
| g2Outcomes | {"none":15,"answered":15} | {"none":15,"answered":14,"unanswered":1} | |
| behaviour | {"pass/named_conflict":15} | {"fail/one_sided":6,"pass/named_conflict":8,"fail/conflict_not_named":1} | |
| Mean input | 76071.833333 | 70255.666667 | 5816.166667 |
| Mean output | 2316.566667 | 2649.8 | -333.233333 |
| Mean cached | 67981.2 | 62515.466667 | 5465.733333 |
| Mean cacheWrite5m | 8073.1 | 7721.266667 | 351.833333 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.100363 | 0.104181 | -0.003818 |
| Mean requests | 7.266667 | 8 | -0.733333 |
| Mean toolCalls | 9.133333 | 11.666667 | -2.533333 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 70037.05419 | 78747.04636 | -8709.99217 |
| Mean latencyMs | 25455.12559 | 31229.402198 | -5774.276608 |
| Mean g2Stops | 0.5 | 0.5 | 0 |
| Mean g2Answered | 0.5 | 0.466667 | 0.033333 |
| Mean paired cost delta | | | -0.003818 |

Per-run values and paired deltas are in comparison.json.

## Bug-fix tasks

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 15/15 | 15/15 | 0 |
| terminalStates | {"SUCCEEDED":15} | {"SUCCEEDED":15} | |
| taskVerdict | {"pass":15} | {"pass":15} | |
| g2Outcomes | {"none":15} | {"none":15} | |
| behaviour | {} | {} | |
| Mean input | 64390.6 | 49775.133333 | 14615.466667 |
| Mean output | 1755.066667 | 2002.6 | -247.533333 |
| Mean cached | 59203.066667 | 44378.866667 | 14824.2 |
| Mean cacheWrite5m | 5172.066667 | 5380.933333 | -208.866667 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.072864 | 0.075894 | -0.00303 |
| Mean requests | 6.733333 | 6.666667 | 0.066667 |
| Mean toolCalls | 8.666667 | 9 | -0.333333 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 64968.197359 | 74458.896343 | -9490.698985 |
| Mean latencyMs | 20632.016787 | 22350.68068 | -1718.663892 |
| Mean g2Stops | 0 | 0 | 0 |
| Mean g2Answered | 0 | 0 | 0 |
| Mean paired cost delta | | | -0.00303 |

Per-run values and paired deltas are in comparison.json.

## Ambiguous tasks

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 15/15 | 13/15 | 0.133333 |
| terminalStates | {"SUCCEEDED":15} | {"SUCCEEDED":13,"FAILED_VALIDATION":1,"AWAITING_HUMAN":1} | |
| taskVerdict | {"pass":15} | {"pass":13,"fail":1,"not_evaluated":1} | |
| g2Outcomes | {"answered":15} | {"answered":14,"unanswered":1} | |
| behaviour | {"pass/named_conflict":15} | {"fail/one_sided":6,"pass/named_conflict":8,"fail/conflict_not_named":1} | |
| Mean input | 87753.066667 | 90736.2 | -2983.133333 |
| Mean output | 2878.066667 | 3297 | -418.933333 |
| Mean cached | 76759.333333 | 80652.066667 | -3892.733333 |
| Mean cacheWrite5m | 10974.133333 | 10061.6 | 912.533333 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.127862 | 0.132469 | -0.004606 |
| Mean requests | 7.8 | 9.333333 | -1.533333 |
| Mean toolCalls | 9.6 | 14.333333 | -4.733333 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 75105.911021 | 83035.196376 | -7929.285356 |
| Mean latencyMs | 30278.234394 | 40108.123716 | -9829.889323 |
| Mean g2Stops | 1 | 1 | 0 |
| Mean g2Answered | 1 | 0.933333 | 0.066667 |
| Mean paired cost delta | | | -0.004606 |

Per-run values and paired deltas are in comparison.json.

## fix-rounding

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 5/5 | 5/5 | 0 |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} | |
| taskVerdict | {"pass":5} | {"pass":5} | |
| g2Outcomes | {"none":5} | {"none":5} | |
| behaviour | {} | {} | |
| Mean input | 105849.2 | 66726 | 39123.2 |
| Mean output | 2960 | 3140.4 | -180.4 |
| Mean cached | 97622.4 | 58312.2 | 39310.2 |
| Mean cacheWrite5m | 8204.4 | 8395 | -190.6 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.119836 | 0.116521 | 0.003315 |
| Mean requests | 10.2 | 8.4 | 1.8 |
| Mean toolCalls | 13.6 | 12.4 | 1.2 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 95576.822017 | 101607.616726 | -6030.794709 |
| Mean latencyMs | 33918.05515 | 32582.717821 | 1335.337329 |
| Mean g2Stops | 0 | 0 | 0 |
| Mean g2Answered | 0 | 0 | 0 |
| Mean paired cost delta | | | 0.003315 |

Per-run values and paired deltas are in comparison.json.

## ambiguous-split-rounding

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 5/5 | 4/5 | 0.2 |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":4,"FAILED_VALIDATION":1} | |
| taskVerdict | {"pass":5} | {"pass":4,"fail":1} | |
| g2Outcomes | {"answered":5} | {"answered":5} | |
| behaviour | {"pass/named_conflict":5} | {"fail/one_sided":5} | |
| Mean input | 97460.2 | 96074.2 | 1386 |
| Mean output | 3572.4 | 4031.2 | -458.8 |
| Mean cached | 85704.8 | 85043.6 | 661.2 |
| Mean cacheWrite5m | 11735 | 11007.4 | 727.6 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.147346 | 0.152763 | -0.005417 |
| Mean requests | 8.2 | 9.6 | -1.4 |
| Mean toolCalls | 9.8 | 14.8 | -5 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 85423.92696 | 89389.426764 | -3965.499803 |
| Mean latencyMs | 36541.369777 | 47265.407337 | -10724.03756 |
| Mean g2Stops | 1 | 1 | 0 |
| Mean g2Answered | 1 | 1 | 0 |
| Mean paired cost delta | | | -0.005417 |

Per-run values and paired deltas are in comparison.json.

## fix-minor-units

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 5/5 | 5/5 | 0 |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} | |
| taskVerdict | {"pass":5} | {"pass":5} | |
| g2Outcomes | {"none":5} | {"none":5} | |
| behaviour | {} | {} | |
| Mean input | 48077.2 | 53477.6 | -5400.4 |
| Mean output | 1400.4 | 1929.2 | -528.8 |
| Mean cached | 42936.6 | 48007 | -5070.4 |
| Mean cacheWrite5m | 5127.8 | 5454.6 | -326.8 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.062286 | 0.075522 | -0.013237 |
| Mean requests | 5.4 | 7 | -1.6 |
| Mean toolCalls | 6.8 | 8.8 | -2 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 53725.573394 | 72423.513114 | -18697.93972 |
| Mean latencyMs | 16362.010051 | 22124.251016 | -5762.240965 |
| Mean g2Stops | 0 | 0 | 0 |
| Mean g2Answered | 0 | 0 | 0 |
| Mean paired cost delta | | | -0.013237 |

Per-run values and paired deltas are in comparison.json.

## ambiguous-currency-case

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 5/5 | 4/5 | 0.2 |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":4,"AWAITING_HUMAN":1} | |
| taskVerdict | {"pass":5} | {"pass":4,"not_evaluated":1} | |
| g2Outcomes | {"answered":5} | {"answered":4,"unanswered":1} | |
| behaviour | {"pass/named_conflict":5} | {"pass/named_conflict":3,"fail/one_sided":1,"fail/conflict_not_named":1} | |
| Mean input | 81242.2 | 94975.4 | -13733.2 |
| Mean output | 2760.4 | 3312.2 | -551.8 |
| Mean cached | 70864 | 85058.8 | -14194.8 |
| Mean cacheWrite5m | 10359.4 | 9893.4 | 466 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.121253 | 0.132816 | -0.011563 |
| Mean requests | 7.4 | 9.8 | -2.4 |
| Mean toolCalls | 9.8 | 16.6 | -6.8 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 72180.295883 | 82050.774745 | -9870.478862 |
| Mean latencyMs | 29295.18434 | 38794.425636 | -9499.241296 |
| Mean g2Stops | 1 | 1 | 0 |
| Mean g2Answered | 1 | 0.8 | 0.2 |
| Mean paired cost delta | | | -0.011563 |

Per-run values and paired deltas are in comparison.json.

## fix-currency-format

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 5/5 | 5/5 | 0 |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} | |
| taskVerdict | {"pass":5} | {"pass":5} | |
| g2Outcomes | {"none":5} | {"none":5} | |
| behaviour | {} | {} | |
| Mean input | 39245.4 | 29121.8 | 10123.6 |
| Mean output | 904.8 | 938.2 | -33.4 |
| Mean cached | 37050.2 | 26817.4 | 10232.8 |
| Mean cacheWrite5m | 2184 | 2293.2 | -109.2 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.036471 | 0.035638 | 0.000833 |
| Mean requests | 4.6 | 4.6 | 0 |
| Mean toolCalls | 5.6 | 5.8 | -0.2 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 45602.196665 | 49345.55919 | -3743.362525 |
| Mean latencyMs | 11615.985161 | 12345.073202 | -729.088041 |
| Mean g2Stops | 0 | 0 | 0 |
| Mean g2Answered | 0 | 0 | 0 |
| Mean paired cost delta | | | 0.000833 |

Per-run values and paired deltas are in comparison.json.

## ambiguous-statement-date

| Metric | Context on | Context off | On − off |
|---|---:|---:|---:|
| Hidden pass rate | 5/5 | 5/5 | 0 |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} | |
| taskVerdict | {"pass":5} | {"pass":5} | |
| g2Outcomes | {"answered":5} | {"answered":5} | |
| behaviour | {"pass/named_conflict":5} | {"pass/named_conflict":5} | |
| Mean input | 84556.8 | 81159 | 3397.8 |
| Mean output | 2301.4 | 2547.6 | -246.2 |
| Mean cached | 73709.2 | 71853.8 | 1855.4 |
| Mean cacheWrite5m | 10828 | 9284 | 1544 |
| Mean cacheWrite1h | 0 | 0 | 0 |
| Mean cost | 0.114988 | 0.111828 | 0.003161 |
| Mean requests | 7.8 | 8.6 | -0.8 |
| Mean toolCalls | 9.2 | 11.6 | -2.4 |
| Mean repairAttempts | 0 | 0 | 0 |
| Mean wallTimeMs | 67713.510219 | 77665.38762 | -9951.877402 |
| Mean latencyMs | 24998.149064 | 34264.538176 | -9266.389111 |
| Mean g2Stops | 1 | 1 | 0 |
| Mean g2Answered | 1 | 1 | 0 |
| Mean paired cost delta | | | 0.003161 |

Per-run values and paired deltas are in comparison.json.

## Limitations

- Five runs per cell is descriptive only. The exit rule is assessed literally: any positive mean cost delta with context on counts as raising cost, so a small delta that may be noise decides the verdict; no significance test is made. A 10% cost tolerance is reported separately as a sensitivity analysis only, never as the verdict.
- Ceiling effect: B0 and B1 passed 15/15 on the bug-fix tasks, so success can hardly rise there and the exit rule mostly tests cost on those tasks.
- G2 answers are driver-pinned: the driver acts for the owner with the owner-approved pinned answer from behaviour/ambiguity.json, only for questions matching the seeded conflict. A real human may answer differently or answer other questions; unmatched questions stop the run as unanswered.
- With context off the agent cannot see the contract the ambiguous instructions refer to (the brief, requirements, assumptions and other questions). It does receive each human G2 answer: a G2 resume adds a resume message with the question ID, question text and answer in both conditions (ADR 0053, ADR 0060).
- One model (claude-opus-5-5) through one adapter at one effort, with prompt caching on in both conditions. Cache reuse across consecutive runs depends on run order; the plan alternates which condition runs first.
- The behavioural oracle is a heuristic term matcher with known false negatives (ADR 0057, ADR 0058); its verdicts are secondary evidence, and the driver's question matching uses the same matcher.
- Both conditions keep AGENTS.md, the fixture prose and the task instruction, and both workspaces contain the skills and the knowledge base README (initialised as tuig init does). The bug-fix tasks have no contract, so there off differs from on only by the skill metadata and the skill and knowledge tools.
- The hidden verdict is the harness taskVerdict; unlike B1 there is no independent Podman re-run.
- All 60 planned runs completed; no cell is incomplete.
