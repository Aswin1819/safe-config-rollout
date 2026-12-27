# 004: Where state is kept

**Context.** An agent must remember the old version across a crash. The control plane must remember its decisions.

| Option | For | Against | Core x3 | Learn x3 | Correct x3 | Orig x2 | Simple x2 | Machine x2 | Total |
|---|---|---|---|---|---|---|---|---|---|
| A. PostgreSQL for the control plane, files for agents | Realistic, queries | A second storage design and a server, for a few kilobytes | 3 | 2 | 5 | 1 | 2 | 3 | 42 |
| B. One file per process: write a new one, flush, rename, with a checksum | One mechanism for both, easy to break on purpose | One writer only; no history | 3 | 4 | 4 | 2 | 5 | 5 | 57 |
| C. A replicated log | Survives losing the machine | Not the question | 3 | 3 | 4 | 2 | 1 | 2 | 40 |

**Decision: B.** The control plane is therefore a single process. What would change it: a question about control plane availability. Here its absence is the thing being studied.
