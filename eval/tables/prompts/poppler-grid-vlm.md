# Poppler Grid + VLM Headers Table Extraction (Prototype)

Given the text-layer cell grid extracted with Poppler word boxes, assign row headers, column header spans, units, and signs for each cell without altering text-layer values.
Return strict JSON matching `{ cells: [{ rowIndex, colIndex, value, rowHeaders, colHeaders, unit?, sign? }] }`.
