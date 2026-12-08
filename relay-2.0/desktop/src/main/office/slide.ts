/**
 * Deck 模型现在只有一份实现：src/shared/officeops.ts（P2-8 共享层）。
 * 这里保留旧导入路径与旧函数名，import.ts / export.ts / officeTool.ts / tools.ts 不用改 import。
 */
export {
  addSlide,
  applySlideOps,
  DECK_MAX_SLIDES,
  emptyDeck,
  emptySlide,
  migrateDeck,
  moveSlide,
  parseDeck,
  removeSlide,
  serializeDeck,
  type Deck,
  type Slide,
  type SlideEffect,
  type SlideLayout,
  type SlideOpName
} from '../../shared/officeops'
