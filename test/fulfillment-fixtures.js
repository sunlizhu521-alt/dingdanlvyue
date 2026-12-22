import ExcelJS from 'exceljs';

// In-memory upload fixtures. No customer data, persistent files or real account required.
export async function excel(...sheets) {
  const book = new ExcelJS.Workbook();
  for (const [name, ...rows] of sheets) {
    const sheet = book.addWorksheet(name);
    sheet.addRows(rows);
    sheet.columns.forEach(column => { column.width = 22; });
    sheet.eachRow((row, r) => {
      for (let col = 1; col <= sheet.columnCount; col++) {
        const cell = row.getCell(col);
        const side = { style: 'thin', color: { argb: 'FFDFE6EB' } };
        cell.border = { left: side, top: side, right: side, bottom: side };
        cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: r === 1 ? 'FFE6F4F5' : 'FFFFFFFF' } };
        if (cell.value instanceof Date) cell.numFmt = 'yyyy-mm-dd';
        if (typeof cell.value === 'number' || cell.formula) cell.numFmt = '0.00';
      }
    });
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
