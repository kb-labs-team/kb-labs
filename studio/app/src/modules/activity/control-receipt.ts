export function controlReceiptState(
  id: string,
  receipt?: { id: string; status: string },
): 'waiting' | 'acknowledged' | 'rejected' {
  if (receipt?.id !== id) { return 'waiting' }
  if (receipt.status === 'acknowledged' || receipt.status === 'rejected') { return receipt.status }
  return 'waiting'
}
