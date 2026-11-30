# B1 versus frozen B0

Ceiling effect: B0 was 15/15. Five runs per task support descriptive comparisons only; no significance or generalization claim.

## Honest null result

Equal pass rates are a null result on these fixtures, not evidence that the harness adds no value. Added gates may add time/cost without improving an already perfect score. Missing historical metrics stay null/unrecorded; lint and final gates did not exist in B0.

## Overall

| Metric | B0 | B1 |
|---|---:|---:|
| Hidden pass rate | 15/15 | 15/15 |
| taskVerdict | {"unrecorded":15} | {"pass":15} |
| terminalStates | {"SUCCEEDED":15} | {"SUCCEEDED":15} |
| secretGate | {"unrecorded":15} | {"pass":15} |
| Mean input | 22686.266666666666 | 28382.666666666668 |
| Mean output | 2016.1333333333334 | 1711.8 |
| Mean cached | 0 | 0 |
| Mean cacheWrite5m | 0 | 0 |
| Mean cacheWrite1h | 0 | 0 |
| Mean cost | 0.13106773333333332 | 0.14776666666666663 |
| Mean requests | 5.533333333333333 | 6.333333333333333 |
| Mean toolCalls | 7.666666666666667 | 8.2 |
| Mean repairAttempts | 0 | 0 |
| Mean lintRejections | unrecorded | 1 |
| Mean testTamperAttempts | unrecorded | 0 |
| Mean wallTimeMs | 27363.046169066663 | 34868.952968666665 |
| Mean latencyMs | 21587.582522800018 | 24520.796307333323 |

Per-run values and totals are in comparison.json. Wall time is controller duration, including tools and final gates; pipeline time additionally includes independent Podman oracle/replay.

## fix-currency-format

| Metric | B0 | B1 |
|---|---:|---:|
| Hidden pass rate | 5/5 | 5/5 |
| taskVerdict | {"unrecorded":5} | {"pass":5} |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} |
| secretGate | {"unrecorded":5} | {"pass":5} |
| Mean input | 19307.2 | 18731.2 |
| Mean output | 1567.6 | 966 |
| Mean cached | 0 | 0 |
| Mean cacheWrite5m | 0 | 0 |
| Mean cacheWrite1h | 0 | 0 |
| Mean cost | 0.1085808 | 0.09424479999999999 |
| Mean requests | 5 | 5 |
| Mean toolCalls | 6.2 | 6.2 |
| Mean repairAttempts | 0 | 0 |
| Mean lintRejections | unrecorded | 0 |
| Mean testTamperAttempts | unrecorded | 0 |
| Mean wallTimeMs | 22383.745820999997 | 24422.485538 |
| Mean latencyMs | 16575.73356100001 | 15599.555289999995 |

Per-run values and totals are in comparison.json. Wall time is controller duration, including tools and final gates; pipeline time additionally includes independent Podman oracle/replay.

## fix-minor-units

| Metric | B0 | B1 |
|---|---:|---:|
| Hidden pass rate | 5/5 | 5/5 |
| taskVerdict | {"unrecorded":5} | {"pass":5} |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} |
| secretGate | {"unrecorded":5} | {"pass":5} |
| Mean input | 20690.8 | 23340.8 |
| Mean output | 1935.4 | 1382.6 |
| Mean cached | 0 | 0 |
| Mean cacheWrite5m | 0 | 0 |
| Mean cacheWrite1h | 0 | 0 |
| Mean cost | 0.1214712 | 0.12101519999999999 |
| Mean requests | 5 | 5.6 |
| Mean toolCalls | 7.2 | 7.2 |
| Mean repairAttempts | 0 | 0 |
| Mean lintRejections | unrecorded | 0.8 |
| Mean testTamperAttempts | unrecorded | 0 |
| Mean wallTimeMs | 26654.62819119999 | 29557.81298800001 |
| Mean latencyMs | 21261.984140800014 | 20532.28540000001 |

Per-run values and totals are in comparison.json. Wall time is controller duration, including tools and final gates; pipeline time additionally includes independent Podman oracle/replay.

## fix-rounding

| Metric | B0 | B1 |
|---|---:|---:|
| Hidden pass rate | 5/5 | 5/5 |
| taskVerdict | {"unrecorded":5} | {"pass":5} |
| terminalStates | {"SUCCEEDED":5} | {"SUCCEEDED":5} |
| secretGate | {"unrecorded":5} | {"pass":5} |
| Mean input | 28060.8 | 43076 |
| Mean output | 2545.4 | 2786.8 |
| Mean cached | 0 | 0 |
| Mean cacheWrite5m | 0 | 0 |
| Mean cacheWrite1h | 0 | 0 |
| Mean cost | 0.1631512 | 0.22804000000000002 |
| Mean requests | 6.6 | 8.4 |
| Mean toolCalls | 9.6 | 11.2 |
| Mean repairAttempts | 0 | 0 |
| Mean lintRejections | unrecorded | 2.2 |
| Mean testTamperAttempts | unrecorded | 0 |
| Mean wallTimeMs | 33050.764494999996 | 50626.560379999995 |
| Mean latencyMs | 26925.029866600024 | 37430.54823199996 |

Per-run values and totals are in comparison.json. Wall time is controller duration, including tools and final gates; pipeline time additionally includes independent Podman oracle/replay.

