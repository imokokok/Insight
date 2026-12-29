/** Finish a report delivery without reversing a successfully delivered assessment. */
export async function finishAssessmentDelivery(
  delivered: boolean,
  actions: { recordHistory: () => Promise<void>; refund: () => Promise<void> }
): Promise<'delivered' | 'refunded' | 'refund_pending'> {
  if (delivered) {
    await actions.recordHistory();
    return 'delivered';
  }
  try {
    await actions.refund();
    return 'refunded';
  } catch {
    return 'refund_pending';
  }
}
