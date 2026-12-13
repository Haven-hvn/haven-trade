import {
  createLaunchClient,
  isLaunchSdkError,
  type LaunchClient,
  type LaunchClientOptions,
} from "@bankr/launch-sdk";
import { UniswapSDK } from "@zahastudio/uniswap-sdk";
import { createPublicClient, http, type Address, type Hex, type PublicClient } from "viem";
import { base } from "viem/chains";

/**
 * Minimal structural signer: everything HavenTrade needs from a wallet.
 * (viem's WalletClient generics make `account` required-but-undefined at the
 * default instantiation, which fights wagmi's account-bearing client.)
 */
export interface SigningWallet {
  account?: { address: Address } | undefined;
  sendTransaction(args: { to: Address; data: Hex; value?: bigint }): Promise<Hex>;
}

/** HavenTrade 99 trades and launches on Base only (Bankr v4 pads + Uniswap v4 pools). */
export const TRADE_CHAIN = base;
export const TRADE_CHAIN_ID = base.id; // 8453
export const DEFAULT_BASE_RPC = "https://mainnet.base.org";

const RPC_KEY = "haven-trade99:rpc";
const PAD_KEY = "haven-trade99:launchpadId";

export function isValidRpcUrl(value: string): boolean {
  try {
    const u = new URL(value.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function loadBaseRpc(): string {
  try {
    const saved = localStorage.getItem(RPC_KEY)?.trim();
    return saved && isValidRpcUrl(saved) ? saved : DEFAULT_BASE_RPC;
  } catch {
    return DEFAULT_BASE_RPC;
  }
}

export function saveBaseRpc(url: string): void {
  try {
    localStorage.setItem(RPC_KEY, url.trim());
  } catch {
    // storage unavailable — in-memory value still applies this session
  }
}

export function loadRememberedPadId(): string {
  try {
    return localStorage.getItem(PAD_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveRememberedPadId(id: string): void {
  try {
    if (id) localStorage.setItem(PAD_KEY, id);
    else localStorage.removeItem(PAD_KEY);
  } catch {
    // ignore
  }
}

export function createBasePublicClient(rpcUrl: string): PublicClient {
  return createPublicClient({
    chain: base,
    transport: http(rpcUrl || DEFAULT_BASE_RPC),
  }) as PublicClient;
}

/** Read-only Bankr launch client (index, plans, pool facts). No wallet, no keys. */
export function createReadLaunchClient(rpcUrl: string): LaunchClient<"base"> {
  return createLaunchClient({
    chain: "base",
    rpcUrl: rpcUrl || DEFAULT_BASE_RPC,
  });
}

/**
 * Bankr launch client bound to the connected wallet. `launch()` sends approvals
 * and the launch itself from the user's wallet; the SDK never holds keys.
 * The Bankr index API option is left off on purpose: registration can block for
 * up to two minutes — the indexer picks launches up at full depth instead.
 */
export function createWalletLaunchClient(
  rpcUrl: string,
  walletClient: SigningWallet,
): LaunchClient<"base"> {
  return createLaunchClient({
    chain: "base",
    rpcUrl: rpcUrl || DEFAULT_BASE_RPC,
    walletClient: walletClient as unknown as NonNullable<LaunchClientOptions<"base">["walletClient"]>,
  });
}

/** Uniswap v4 SDK over a Base public client; contracts resolve via hookmate. */
export function createUniSdk(publicClient: PublicClient): UniswapSDK {
  return UniswapSDK.create(publicClient, TRADE_CHAIN_ID);
}

/** Bankr SDK errors carry a stable code + detail; surface both, never swallow. */
export function tradeErrorMessage(err: unknown): string {
  if (isLaunchSdkError(err)) {
    const detail = err.detail ? ` — ${err.detail}` : "";
    return `${err.code}: ${err.message}${detail}`;
  }
  if (err instanceof Error) {
    // Plain words for the errors everyone hits; nothing was signed yet.
    const lower = err.message.toLowerCase();
    if (lower.includes("user rejected") || lower.includes("user denied") || lower.includes("rejected the request")) {
      return "Cancelled — nothing was signed.";
    }
    if (lower.includes("insufficient funds")) {
      return "Not enough ETH — add funds and try again.";
    }
    if (lower.includes("exceeds balance") || lower.includes("does not have enough")) {
      return "Not enough balance for that.";
    }
    // Viem/wallet errors are long; keep the first useful line.
    const first = err.message.split("\n").find((l) => l.trim().length > 0) ?? err.message;
    return first.length > 300 ? `${first.slice(0, 300)}…` : first;
  }
  return String(err);
}

export function shortAddr(addr: string | undefined | null): string {
  if (!addr) return "—";
  return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(1)}K`;
  if (value >= 1) return `$${value.toFixed(2)}`;
  if (value >= 0.0001) return `$${value.toFixed(4)}`;
  return `$${value.toExponential(2)}`;
}

export function basescanTx(hash: string): string {
  return `https://basescan.org/tx/${hash}`;
}

export function basescanToken(addr: string): string {
  return `https://basescan.org/token/${addr}`;
}
