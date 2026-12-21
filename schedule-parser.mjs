export function expandScheduleRows(rawRows) {
  const output = [];
  let activeTable = null;
  let carried = new Map();

  for (const rawRow of rawRows || []) {
    const tableId = rawRow?.tableId ?? 0;
    if (tableId !== activeTable) {
      activeTable = tableId;
      carried = new Map();
    }

    const row = [];
    for (const [column, span] of carried) {
      row[column] = span.value;
      span.remaining -= 1;
      if (span.remaining <= 0) carried.delete(column);
    }

    let column = 0;
    for (const rawCell of rawRow?.cells || []) {
      const cell = rawCell || {};
      const colspan = Math.max(1, Math.min(50, Number(cell.colspan) || 1));
      const rowspan = Math.max(1, Math.min(100, Number(cell.rowspan) || 1));
      while (Array.from({ length: colspan }, (_, offset) => row[column + offset] !== undefined).some(Boolean)) {
        column += 1;
      }
      const text = String(cell.text || "").replace(/\\s+/g, " ").trim();
      for (let offset = 0; offset < colspan; offset++) {
        const value = offset === 0 ? text : "";
        row[column + offset] = value;
        if (rowspan > 1) carried.set(column + offset, { value, remaining: rowspan - 1 });
      }
      column += colspan;
    }

    output.push(Array.from({ length: row.length }, (_, index) => row[index] ?? ""));
  }
  return output;
}
