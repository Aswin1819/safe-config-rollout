# 005: What to compare with

**Context.** A new design always beats "push to everybody". The interesting opponent is the simple design a careful team would build.

| Option | For | Against | Core x3 | Learn x3 | Correct x3 | Orig x2 | Simple x2 | Machine x2 | Total |
|---|---|---|---|---|---|---|---|---|---|
| A. The three policies in the brief | Quick | All weaker than what products offer today | 2 | 2 | 2 | 1 | 5 | 5 | 40 |
| B. Seven policies in a ladder, from weak to strong | Shows which part earns its place | More runs | 5 | 5 | 5 | 3 | 3 | 5 | 67 |
| C. Run existing products | Real opponents | Different systems under test, heavy, not comparable | 3 | 4 | 3 | 3 | 1 | 1 | 40 |

**Decision: B.** Two steps of the ladder add more than one thing (cells-timer: order and cell check; the full design: comparison, forecast and mixture check), so a separate ablation removes parts one by one. Improvements found while building (a wave needs good reports, trouble everywhere pauses instead of undoing, people are always watching) were given to every policy, not only to this design. Policies with a local rule were tuned over the same values on separate seeds.
