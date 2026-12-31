# M4 Calibrated Chart Extraction (Prototype)

Extract the chart shape, printed axis tick pairs `(value, px)` for each y-axis, and series mark positions `(x, yPx, printedLabel?)` as strict JSON matching the M4 response schema.
Do not estimate values directly; return pixel coordinates for code calibration.
