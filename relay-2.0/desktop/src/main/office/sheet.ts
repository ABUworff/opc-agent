/**
 * Sheet 模型现在只有一份实现：src/shared/officeops.ts（P2-8 共享层）。
 * 这里保留旧导入路径与旧函数名，import.ts / export.ts / officeTool.ts / tools.ts 不用改 import。
 */
export {
  addRows,
  addSheet,
  applySheetOps,
  colIndex,
  colName,
  emptySheet,
  emptySheetBook,
  getSheet,
  migrateSheetBook,
  normalizeCellValue,
  parseRange,
  parseSheetBook,
  readGrid,
  removeSheet,
  renameSheet,
  serializeSheetBook,
  setCell,
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
  SHEET_NAME_MAX,
  type Range,
  type Sheet,
  type SheetBook,
  type SheetCell,
  type SheetEffect,
  type SheetOpName
} from '../../shared/officeops'
