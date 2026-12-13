import {
  percentToPips,
  type LaunchInput,
  type LaunchPlan,
  type LaunchResult,
  type SimResult,
} from "@bankr/launch-sdk";
import { parseUnits, type Address } from "viem";
import type { MintManifest } from "./manifest";
import { createBasePublicClient, createWalletLaunchClient, type SigningWallet } from "./clients";

export interface LaunchFormState {
  name: string;
  symbol: string;
  metadataUri: string;
  /** "WETH" | "USDC" | … named major symbol, or a 0x address for custom quotes. */
  quote: string;
  launchpadId: string;
  /** Human units of the quote. Required only for unlisted (custom) quotes. */
  startFdv: string;
  /** Human units of the quote/native. Blank = no dev buy. */
  devBuy: string;
  curve: string;
  feeBuyPercent: string;
  feeSellPercent: string;
  supply: string;
}

export const EMPTY_LAUNCH_FORM: LaunchFormState = {
  name: "",
  symbol: "",
  metadataUri: "",
  quote: "WETH",
  launchpadId: "",
  startFdv: "",
  devBuy: "",
  curve: "",
  feeBuyPercent: "",
  feeSellPercent: "",
  supply: "",
};

export function formFromManifest(m: MintManifest, rememberedPadId: string): LaunchFormState {
  return {
    name: m.name,
    symbol: m.symbol,
    metadataUri: m.metadataUri ?? "",
    quote: m.quote ?? "WETH",
    launchpadId: m.launchpadId ?? rememberedPadId,
    startFdv: m.startFdv ?? "",
    devBuy: m.devBuy ?? "",
    curve: m.curve ?? "",
    feeBuyPercent: m.feeBuyPercent ?? "",
    feeSellPercent: m.feeSellPercent ?? "",
    supply: m.supply ?? "",
  };
}

/** Quote decimals for dev-buy/FDV parsing. Custom addresses are read on-chain. */
async function quoteDecimals(
  rpcUrl: string,
  quote: string,
): Promise<{ decimals: number; isAddress: boolean }> {
  const trimmed = quote.trim();
  const isAddress = /^0x[0-9a-fA-F]{40}$/.test(trimmed);
  if (!isAddress) {
    // Named majors on Base: WETH 18, USDC 6. plan() re-validates against the pad.
    return { decimals: trimmed.toUpperCase() === "USDC" ? 6 : 18, isAddress: false };
  }
  const pub = createBasePublicClient(rpcUrl);
  const decimals = await pub.readContract({
    address: trimmed as Address,
    abi: [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] }],
    functionName: "decimals",
  });
  return { decimals, isAddress: true };
}

/**
 * Parse a human amount from the form or a mint manifest. Manifests are
 * untrusted files: reject anything that is not a plain positive decimal
 * here, with words a person can act on, instead of viem/SDK errors later.
 */
function parseAmountHuman(raw: string, decimals: number, label: string): bigint {
  const t = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) {
    throw new Error(`${label} must be a number like 0.5 — got "${raw}".`);
  }
  const v = parseUnits(t, decimals);
  if (v <= 0n) throw new Error(`${label} must be above zero.`);
  return v;
}

export async function buildLaunchInput(
  form: LaunchFormState,
  launcher: Address,
  rpcUrl: string,
): Promise<LaunchInput<"base">> {
  const name = form.name.trim();
  const symbol = form.symbol.trim().toUpperCase();
  if (!name) throw new Error("Token name is required.");
  if (!symbol) throw new Error("Token symbol is required.");

  const padRaw = form.launchpadId.trim();
  let launchpadId: bigint | undefined;
  if (padRaw) {
    try {
      launchpadId = BigInt(padRaw);
    } catch {
      throw new Error(`Launchpad id "${padRaw}" is not a whole number.`);
    }
    if (launchpadId < 0n) throw new Error("Launchpad id must not be negative.");
  }

  const { decimals, isAddress } = await quoteDecimals(rpcUrl, form.quote);

  const input: LaunchInput<"base"> = {
    name,
    symbol,
    launcher,
    ...(form.metadataUri.trim() ? { metadataUri: form.metadataUri.trim() } : {}),
    ...(launchpadId !== undefined ? { launchpadId } : {}),
    // Named major or address; the pad + factory re-validate before anything is signed.
    quote: (isAddress ? form.quote.trim() : form.quote.trim().toUpperCase()) as LaunchInput<"base">["quote"],
    ...(form.curve.trim()
      ? { curve: form.curve.trim() as LaunchInput<"base">["curve"] }
      : {}),
  };

  if (form.startFdv.trim()) {
    input.startFdv = parseAmountHuman(form.startFdv.trim(), decimals, "Starting FDV");
  }
  if (form.devBuy.trim()) {
    input.devBuy = { amount: parseAmountHuman(form.devBuy.trim(), decimals, "Dev buy") };
  }
  if (form.supply.trim()) {
    input.supply = parseAmountHuman(form.supply.trim(), 18, "Supply");
  }
  const buyPct = form.feeBuyPercent.trim();
  const sellPct = form.feeSellPercent.trim();
  if (buyPct || sellPct) {
    // One side set fills both (the SDK takes a schedule per direction); set both
    // in the form for asymmetric buy/sell fees. 1% is the recommended default.
    for (const [label, pct] of [
      ["Buy fee", buyPct || sellPct],
      ["Sell fee", sellPct || buyPct],
    ] as const) {
      const n = Number(pct);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        throw new Error(`${label} percentage must be a number between 0 and 100 — got "${pct}".`);
      }
    }
    const buy = percentToPips(buyPct || sellPct);
    const sell = percentToPips(sellPct || buyPct);
    input.fees = {
      buy: { startPips: buy, steadyPips: buy, decaySecs: 0 },
      sell: { startPips: sell, steadyPips: sell, decaySecs: 0 },
    };
  }

  return input;
}

export interface PlanAndSim {
  plan: LaunchPlan<"base">;
  sim: SimResult | null;
  simError: string | null;
}

/** Plan + simulate. Reads only — nothing is signed or sent. */
export async function planAndSimulate(
  rpcUrl: string,
  walletClient: SigningWallet,
  input: LaunchInput<"base">,
): Promise<PlanAndSim> {
  const client = createWalletLaunchClient(rpcUrl, walletClient);
  const status = await client.status();
  if (status.paused) throw new Error("Launches are PAUSED on the Bankr factory right now.");
  if (status.gated && (input.launchpadId ?? 0n) === 0n) {
    throw new Error(
      "factory is gated: only Bankr's own pad (0) may launch, and pad 0 is signer-gated — the SDK cannot launch on it. Register your own launchpad below.",
    );
  }
  const plan = await client.plan(input);
  let sim: SimResult | null = null;
  let simError: string | null = null;
  try {
    sim = await client.simulate(plan);
  } catch (err) {
    simError = err instanceof Error ? err.message : String(err);
  }
  return { plan, sim, simError };
}

/** Sends the launch from the connected wallet (approvals + launch tx + receipt parse). */
export async function executeLaunch(
  rpcUrl: string,
  walletClient: SigningWallet,
  input: LaunchInput<"base">,
  onStage?: (stage: string) => void,
): Promise<LaunchResult<"base">> {
  const client = createWalletLaunchClient(rpcUrl, walletClient);
  onStage?.("Planning launch…");
  onStage?.("Confirm in your wallet…");
  const result = await client.launch(input);
  onStage?.("Confirmed. Checking the result…");
  return result;
}

/**
 * Registers the caller's own open launchpad (Bankr pad registry). Costs the live
 * bond (0.01 ETH on Base, paid to Bankr's treasury, never refunded) and makes the
 * caller a payee on every coin launched on the pad (20% of the creator share by
 * default here). Returns the new sequential pad id.
 */
export async function registerOwnLaunchpad(
  rpcUrl: string,
  walletClient: SigningWallet,
  operator: Address,
): Promise<bigint> {
  const client = createWalletLaunchClient(rpcUrl, walletClient);
  const tx = await client.contracts().launchpads.register({
    operator,
    payees: [{ address: operator, shareBps: 2000 }],
  });
  const hash = await walletClient.sendTransaction({
    to: tx.to,
    data: tx.data,
    value: tx.value,
  });
  const pub = createBasePublicClient(rpcUrl);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Launchpad registration transaction reverted.");
  return client.contracts().launchpads.launchpadIdFromReceipt(receipt);
}
