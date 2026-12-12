import type { LaunchInfo } from "@bankr/launch-sdk";
import { UniswapSDK, type PoolKey } from "@zahastudio/uniswap-sdk";
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  keccak256,
  maxUint256,
  parseUnits,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { createBasePublicClient, createReadLaunchClient, type SigningWallet } from "./clients";

export type TradeSide = "buy" | "sell";

export interface TokenMeta {
  address: Address;
  name: string;
  symbol: string;
  decimals: number;
}

export interface PoolFacts {
  info: LaunchInfo;
  poolKey: PoolKey;
  quoteMeta: TokenMeta;
  tokenMeta: TokenMeta;
  tradingOpen: boolean;
  tradingStart: number;
}

const META_ABI = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "string" }] },
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

const PERMIT2_ABI = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "user", type: "address" },
      { name: "token", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [
      { name: "amount", type: "uint160" },
      { name: "expiration", type: "uint48" },
      { name: "nonce", type: "uint48" },
    ],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "token", type: "address" },
      { name: "spender", type: "address" },
      { name: "amount", type: "uint160" },
      { name: "expiration", type: "uint48" },
    ],
    outputs: [],
  },
] as const;

const POSITION_MANAGER_ABI = [
  {
    type: "function",
    name: "poolKeys",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes25" }],
    outputs: [
      { name: "currency0", type: "address" },
      { name: "currency1", type: "address" },
      { name: "fee", type: "uint24" },
      { name: "tickSpacing", type: "int24" },
      { name: "hooks", type: "address" },
    ],
  },
] as const;

export async function readTokenMeta(pub: PublicClient, address: Address): Promise<TokenMeta> {
  const [name, symbol, decimals] = await Promise.all([
    pub.readContract({ address, abi: META_ABI, functionName: "name" }).catch(() => "?"),
    pub.readContract({ address, abi: META_ABI, functionName: "symbol" }).catch(() => "?"),
    pub.readContract({ address, abi: META_ABI, functionName: "decimals" }).catch(() => 18),
  ]);
  return { address, name, symbol, decimals };
}

export async function readTokenBalance(pub: PublicClient, token: Address, owner: Address): Promise<bigint> {
  return pub.readContract({ address: token, abi: META_ABI, functionName: "balanceOf", args: [owner] });
}

/** v4 poolId = keccak256(abi.encode(poolKey)). Used to prove a constructed key. */
export function poolIdOfKey(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { name: "currency0", type: "address" },
        { name: "currency1", type: "address" },
        { name: "fee", type: "uint24" },
        { name: "tickSpacing", type: "int24" },
        { name: "hooks", type: "address" },
      ],
      [key.currency0 as Address, key.currency1 as Address, key.fee, key.tickSpacing, key.hooks as Address],
    ),
  );
}

/**
 * Resolves a tradable pool key for a Bankr-launched token.
 * Bankr pools are deterministic (dynamic fee = hook takes all, tick spacing 200),
 * so the key is built from `launchInfo` and verified against the poolId hash;
 * on any mismatch it falls back to the PositionManager's stored `poolKeys`.
 */
export async function resolvePoolFacts(
  rpcUrl: string,
  token: Address,
): Promise<PoolFacts> {
  const pub = createBasePublicClient(rpcUrl);
  const launch = createReadLaunchClient(rpcUrl);
  const info = await launch.launchInfo(token);
  if (!info) {
    throw new Error(
      "Not a Bankr launch on Base (factory has no record of this token). HavenTrade 99 trades Bankr v4 launches; paste a launched token address.",
    );
  }
  const uni = UniswapSDK.create(pub, 8453);
  const [tokenMeta, quoteMeta] = await Promise.all([
    readTokenMeta(pub, token),
    readTokenMeta(pub, info.quote),
  ]);

  const constructed: PoolKey = {
    currency0: info.tokenIsCurrency0 ? token : info.quote,
    currency1: info.tokenIsCurrency0 ? info.quote : token,
    fee: 8388608, // DYNAMIC_FEE — Bankr pools take the whole fee in the hook
    tickSpacing: 200, // Bankr TICK_SPACING
    hooks: info.hook,
  };

  let poolKey = constructed;
  try {
    if (poolIdOfKey(constructed).toLowerCase() !== info.poolId.toLowerCase()) {
      throw new Error("constructed key does not hash to poolId");
    }
  } catch {
    const positionManager = uni.getContractAddress("positionManager");
    const poolId25 = `0x${info.poolId.slice(2, 52)}` as Hex;
    const [c0, c1, fee, tickSpacing, hooks] = await pub.readContract({
      address: positionManager,
      abi: POSITION_MANAGER_ABI,
      functionName: "poolKeys",
      args: [poolId25],
    });
    poolKey = { currency0: c0, currency1: c1, fee, tickSpacing, hooks };
  }

  const ts = await launch.tradingStatus(token).catch(() => null);
  const now = Math.floor(Date.now() / 1000);
  return {
    info,
    poolKey,
    quoteMeta,
    tokenMeta,
    tradingOpen: ts ? ts.started : info.tradingStart <= now,
    tradingStart: info.tradingStart,
  };
}

export interface TradeQuote {
  amountIn: bigint;
  amountOut: bigint;
  /** Currency that leaves the wallet (WETH address when native ETH buy is used). */
  currencyIn: Address;
  currencyOut: Address;
  /** True when the input side is the wrapped native and should be sent as ETH value. */
  nativeIn: boolean;
}

/** Read-only quote through the v4 Quoter. Native ETH is used whenever the quote side is WETH. */
export async function quoteTrade(
  rpcUrl: string,
  facts: PoolFacts,
  side: TradeSide,
  amountHuman: string,
): Promise<TradeQuote> {
  const pub = createBasePublicClient(rpcUrl);
  const uni = UniswapSDK.create(pub, 8453);
  const { poolKey, quoteMeta, tokenMeta } = facts;
  const weth = uni.getContractAddress("weth");
  const quoteIsWeth = isAddressEqual(quoteMeta.address, weth);

  const inMeta = side === "buy" ? quoteMeta : tokenMeta;
  const outMeta = side === "buy" ? tokenMeta : quoteMeta;
  if (!amountHuman.trim()) throw new Error("Enter an amount.");
  const amountIn = parseUnits(amountHuman.trim(), inMeta.decimals);
  if (amountIn <= 0n) throw new Error("Amount must be greater than zero.");

  const nativeIn = side === "buy" && quoteIsWeth;
  const q = await uni.getQuote({
    route: [{ poolKey, hookData: "0x" }],
    exactInput: { currency: inMeta.address, amount: amountIn },
    useNativeToken: quoteIsWeth,
  });
  return {
    amountIn: q.amountIn,
    amountOut: q.amountOut,
    currencyIn: inMeta.address,
    currencyOut: outMeta.address,
    nativeIn,
  };
}

/** ERC-20 → Permit2 (max) and Permit2 → Universal Router (amount) approvals, only when short. */
export async function ensurePermit2Approvals(
  pub: PublicClient,
  uni: UniswapSDK,
  wallet: SigningWallet,
  token: Address,
  owner: Address,
  amount: bigint,
  onStage?: (s: string) => void,
): Promise<void> {
  const permit2 = uni.getContractAddress("permit2");
  const router = uni.getContractAddress("universalRouter");

  const erc20Allowance = await pub.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, permit2],
  });
  if (erc20Allowance < amount) {
    onStage?.(`Approving Permit2 to spend ${token.slice(0, 8)}…`);
    const hash = await wallet.sendTransaction({
      to: token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [permit2, maxUint256] }),
    });
    await pub.waitForTransactionReceipt({ hash });
  }

  const [p2Amount] = await pub.readContract({
    address: permit2,
    abi: PERMIT2_ABI,
    functionName: "allowance",
    args: [owner, token, router],
  });
  if (p2Amount < amount) {
    onStage?.("Approving Universal Router on Permit2…");
    const expiration = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
    const MAX_UINT160 = BigInt("0xffffffffffffffffffffffffffffffffffffffff");
    const hash = await wallet.sendTransaction({
      to: permit2,
      data: encodeFunctionData({
        abi: PERMIT2_ABI,
        functionName: "approve",
        args: [token, router, amount > MAX_UINT160 ? MAX_UINT160 : amount, expiration],
      }),
    });
    await pub.waitForTransactionReceipt({ hash });
  }
}

export interface SwapResult {
  hash: Hex;
  amountIn: bigint;
  amountOutQuoted: bigint;
}

/** Executes a quoted swap: approvals when needed, then the Universal Router tx. */
export async function executeTrade(
  rpcUrl: string,
  facts: PoolFacts,
  side: TradeSide,
  quote: TradeQuote,
  recipient: Address,
  wallet: SigningWallet,
  slippageBps: number,
  onStage?: (s: string) => void,
): Promise<SwapResult> {
  const pub = createBasePublicClient(rpcUrl);
  const uni = UniswapSDK.create(pub, 8453);
  const weth = uni.getContractAddress("weth");
  const quoteIsWeth = isAddressEqual(facts.quoteMeta.address, weth);

  if (!quote.nativeIn) {
    await ensurePermit2Approvals(pub, uni, wallet, quote.currencyIn, recipient, quote.amountIn, onStage);
  }

  const pool = await uni.getPool(facts.poolKey);
  const minAmountOut = (quote.amountOut * BigInt(10000 - slippageBps)) / 10000n;
  onStage?.("Building Universal Router swap…");
  const built = await uni.buildSwapCallData({
    route: [{ pool, hookData: "0x" }],
    recipient,
    exactInput: { currency: quote.currencyIn, amount: quote.amountIn },
    minAmountOut,
    useNativeToken: quoteIsWeth,
  });

  onStage?.("Confirm the swap in your wallet…");
  const hash = await wallet.sendTransaction({
    to: uni.getContractAddress("universalRouter"),
    data: built.calldata,
    value: BigInt(built.value || (quote.nativeIn ? quote.amountIn.toString() : "0")),
  });
  onStage?.("Swap sent — waiting for the block…");
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Swap transaction reverted on-chain.");
  return { hash, amountIn: quote.amountIn, amountOutQuoted: quote.amountOut };
}
