// Raw response shapes of the Hyperliquid info endpoint. Numbers arrive as decimal strings;
// the helpers in parse.ts turn them into numbers where that is safe for display and math.

/** A decimal number encoded as a string, as Hyperliquid sends it (for example "47613.0"). */
export type Decimal = string;
/** A 0x-prefixed 40-hex-digit address. */
export type Address = string;
/** "B" = bid / buy, "A" = ask / sell. */
export type Side = "B" | "A";

export interface AssetMeta {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  marginTableId?: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
  marginMode?: string;
}

export interface MarginTier {
  lowerBound: Decimal;
  maxLeverage: number;
}

export interface Meta {
  universe: AssetMeta[];
  marginTables?: [number, { description: string; marginTiers: MarginTier[] }][];
  collateralToken?: number;
}

export interface AssetCtx {
  funding: Decimal;
  openInterest: Decimal;
  prevDayPx: Decimal;
  dayNtlVlm: Decimal;
  premium: Decimal | null;
  oraclePx: Decimal;
  markPx: Decimal;
  midPx: Decimal | null;
  impactPxs: [Decimal, Decimal] | null;
  dayBaseVlm?: Decimal;
}

export type MetaAndAssetCtxs = [Meta, AssetCtx[]];

/** Coin name → mid price. Spot pairs appear as "@<index>" or "PURR/USDC". */
export type AllMids = Record<string, Decimal>;

export interface BookLevel {
  px: Decimal;
  sz: Decimal;
  /** Number of orders at this level. */
  n: number;
}

export interface L2Book {
  coin: string;
  time: number;
  /** [bids, asks], best price first. */
  levels: [BookLevel[], BookLevel[]];
}

export interface Trade {
  coin: string;
  side: Side;
  px: Decimal;
  sz: Decimal;
  time: number;
  hash: string;
  tid: number;
  /** [buyer, seller]. Present on REST and WebSocket trades. */
  users?: [Address, Address];
}

export interface FundingRow {
  coin: string;
  fundingRate: Decimal;
  premium: Decimal;
  time: number;
}

export interface Leverage {
  type: "cross" | "isolated";
  value: number;
  rawUsd?: Decimal;
}

export interface Position {
  coin: string;
  /** Signed size: positive = long, negative = short. */
  szi: Decimal;
  leverage: Leverage;
  entryPx: Decimal | null;
  positionValue: Decimal;
  unrealizedPnl: Decimal;
  returnOnEquity: Decimal;
  liquidationPx: Decimal | null;
  marginUsed: Decimal;
  maxLeverage: number;
  cumFunding: { allTime: Decimal; sinceOpen: Decimal; sinceChange: Decimal };
}

export interface AssetPosition {
  type: "oneWay";
  position: Position;
}

export interface MarginSummary {
  accountValue: Decimal;
  totalNtlPos: Decimal;
  totalRawUsd: Decimal;
  totalMarginUsed: Decimal;
}

export interface ClearinghouseState {
  marginSummary: MarginSummary;
  crossMarginSummary: MarginSummary;
  crossMaintenanceMarginUsed: Decimal;
  withdrawable: Decimal;
  assetPositions: AssetPosition[];
  time: number;
}

export interface OpenOrder {
  coin: string;
  side: Side;
  limitPx: Decimal;
  sz: Decimal;
  oid: number;
  timestamp: number;
  origSz: Decimal;
  cloid?: string;
}

export interface Fill {
  coin: string;
  px: Decimal;
  sz: Decimal;
  side: Side;
  time: number;
  startPosition: Decimal;
  dir: string;
  closedPnl: Decimal;
  hash: string;
  oid: number;
  crossed: boolean;
  fee: Decimal;
  tid: number;
  feeToken: string;
  twapId?: number | null;
  builderFee?: Decimal;
}

/** Subscriptions this library knows how to route. Others still work through `subscribe` with a custom matcher. */
export type Subscription =
  | { type: "allMids"; dex?: string }
  | { type: "l2Book"; coin: string; nSigFigs?: number | null; mantissa?: number | null }
  | { type: "trades"; coin: string }
  | { type: "candle"; coin: string; interval: string }
  | { type: "bbo"; coin: string }
  | { type: "activeAssetCtx"; coin: string }
  | { type: "userFills"; user: Address; aggregateByTime?: boolean }
  | { type: "orderUpdates"; user: Address }
  | { type: "userEvents"; user: Address };

/** One message from the WebSocket: `{ channel, data }`. */
export interface WsMessage<T = unknown> {
  channel: string;
  data: T;
}
