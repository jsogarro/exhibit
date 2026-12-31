# Path I Chart Extraction (Prototype)

Inspect the chart crop and its extracted text layer.
Pick the single matching chart helper tool (`plot_line`, `plot_bar`, `plot_stacked_bar`, `plot_area`, `plot_scatter`, `plot_pie`, `plot_dual_axis`, or `plot_combo`) and emit exactly one tool call with strict arguments.
Never emit raw Plotly JSON, unknown keys, or more than one tool call.
Use only the argument fields the chosen tool defines: `stacked` exists only on `plot_area`; `plot_stacked_bar` is already stacked and takes no `stacked` field.
Mark `labelledIndices` only for points whose exact value appears as a printed label inside the chart crop.
