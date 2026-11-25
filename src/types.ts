export interface Fill {
  orderId: string
  symbol: string
  side: string
  executedQty: number
  quoteQty: number
  avgPrice: number
  status: string
  at: number
  /** True when the fill came from the paper venue, never from an exchange. */
  simulated?: boolean
}

export interface ApprovalRequest {
  id: string
  kind: string
  symbol: string
  side: 'BUY' | 'SELL'
  qty: number | null
  quoteAmount: number | null
  reason: string
  status: string
  stagedAt: number
  expiresAt: number
  fill: Fill | null
  error: string | null
}

export interface Position {
  symbol: string
  side: string
  qty: number
  entryPrice: number
  markPrice: number
  unrealizedPnl: number
  leverage: number
}

export interface Holdings {
  asset: string
  qty: number
  price: number
  notional: number
}

export interface StateView {
  venue: string
  label: string
  symbol: string
  connected: boolean
  balances: Array<{ asset: string; free: number; locked: number }>
  position: Position | null
  holdings: Holdings | null
  /** Last hour of 1m closes, oldest first, for the sparkline. */
  spark: number[]
  /** How the rule's recent calls went, five minutes after each. */
  record: { right: number; total: number }
  pending: ApprovalRequest[]
  recent: ApprovalRequest[]
  counts: { approved: number; declined: number; failed: number; expired: number }
  error: string | null
  meta: { fetchedAt: number }
}
