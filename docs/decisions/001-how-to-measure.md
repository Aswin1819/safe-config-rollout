# 001: How to measure a fleet on one laptop

**Context.** The interesting effects need hundreds of nodes, minutes of waiting and many repeats. The laptop has little free memory, and timings on it are noisy.

| Option | For | Against | Core x3 | Learn x3 | Correct x3 | Orig x2 | Simple x2 | Machine x2 | Total |
|---|---|---|---|---|---|---|---|---|---|
| A. Real processes only | Nothing to doubt about the clock | 30 nodes, hours of runs, spoiled runs | 3 | 4 | 3 | 2 | 3 | 1 | 42 |
| B. A separate simulation model | Fast | Tests a copy of the logic, not the logic | 3 | 2 | 2 | 2 | 4 | 5 | 43 |
| C. The real agent and controller code with clock, network and disk passed in; checked with real processes | Fast, repeatable, random histories possible, and the same code runs for real | The traffic model is still a model | 5 | 5 | 4 | 3 | 3 | 5 | 64 |

**Decision: C.** What would change it: if the real runs disagreed with the simulated ones on outcomes.
