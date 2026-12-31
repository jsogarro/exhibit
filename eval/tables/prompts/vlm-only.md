# VLM-Only Table Extraction (Prototype)

Extract every table cell from the crop with its row index, column index, parsed value, bound row headers, bound column headers, unit, and sign.
Return strict JSON matching `{ cells: [{ rowIndex, colIndex, value, rowHeaders, colHeaders, unit?, sign? }] }`.
