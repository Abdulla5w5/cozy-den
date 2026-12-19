/**
 * Whether a booking carries a price. Online ones always do. One staff entered
 * does when it was saved with one, or staff set it (even to nothing, for a free
 * booking); older ones entered before prices have none.
 */
export const hasPrice = (source: string, totalCents: number, priceEditedAt: Date | null) =>
  source !== 'staff_manual' || totalCents > 0 || priceEditedAt !== null;
