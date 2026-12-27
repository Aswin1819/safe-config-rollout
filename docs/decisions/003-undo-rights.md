# 003: Undos that nobody coordinates

**Context.** A change was accepted, but nodes may still go back alone. A second change may be safe on top of the first and unsafe on top of what was there before.

| Option | For | Against | Core x3 | Learn x3 | Correct x3 | Orig x2 | Simple x2 | Machine x2 | Total |
|---|---|---|---|---|---|---|---|---|---|
| A. Ignore it | Nothing to build | An undo can break a promise that was checked | 1 | 1 | 1 | 1 | 5 | 5 | 31 |
| B. Wait until all undo rights have expired | Safe, simple | Blocks every new change for half an hour | 3 | 2 | 5 | 2 | 4 | 5 | 52 |
| C. Check every mix the undos can produce; if one is unsafe, ask nodes to give up the right first | Safe and quick when nodes answer | One more directive; the capacity model must know the effect | 4 | 5 | 5 | 4 | 3 | 5 | 66 |

**Decision: C.** Checking every mix sounds expensive but is not: each node's worst case can be taken separately, because one node's version never raises another node's capacity. A test compares this with trying every mix.
