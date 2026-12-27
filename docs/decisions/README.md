# Decisions

Each option is scored 1 to 5 on: solves the core problem (x3), learning value (x3), correctness and safety (x3), originality (x2), simplicity (x2), runs on this machine (x2). The maximum is 75. Scores were given before adding them up.

| | Decision | Chosen |
|---|---|---|
| [001](001-how-to-measure.md) | How to measure a fleet on one laptop | Simulated clock around the real code, checked with real processes |
| [002](002-what-silence-means.md) | What a node does when it hears nothing | Compare with other nodes, take turns if nobody is left |
| [003](003-undo-rights.md) | Undos that nobody coordinates | Count undo rights in the capacity check, and let them be given up |
| [004](004-storage.md) | Where state is kept | One checked file per process |
| [005](005-fair-comparison.md) | What to compare with | Seven policies from weak to strong, and an ablation |
