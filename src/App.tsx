import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IndexedLaunch, LaunchPlan, LaunchResult, SimResult } from "@bankr/launch-sdk";
import { createWalletClient, custom, formatUnits, isAddress, parseUnits, type Address } from "viem";
import { base } from "viem/chains";
import {
  registerHavenOsBridge,
  type HavenOsBridgeClient,
  type HavenOsWelcomePayload,
} from "./lib/osBridge";
import {
  basescanToken,
  basescanTx,
  createBasePublicClient,
  createReadLaunchClient,
  formatUsd,
  isValidRpcUrl,
  loadBaseRpc,
  loadRememberedPadId,
  saveBaseRpc,
  saveRememberedPadId,
  shortAddr,
  tradeErrorMessage,
  type SigningWallet,
} from "./services/trade99/clients";
import {
  buildLaunchInput,
  EMPTY_LAUNCH_FORM,
  executeLaunch,
  formFromManifest,
  planAndSimulate,
  registerOwnLaunchpad,
  type LaunchFormState,
} from "./services/trade99/launch";
import {
  decryptEntityManifest,
  decryptTokenFile,
  parseMintManifest,
  unlockEntityVetKey,
  type MintEntity,
} from "./services/trade99/manifest";
import {
  executeTrade,
  quoteTrade,
  readTokenBalance,
  readTokenMeta,
  resolvePoolFacts,
  type PoolFacts,
  type TradeQuote,
  type TradeSide,
} from "./services/trade99/trade";

interface Eip1193Like {
  request: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>;
}

function urlParam(name: string): string | undefined {
  try {
    return new URLSearchParams(window.location.search).get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

function injectedProvider(): Eip1193Like | null {
  const eth = (window as unknown as { ethereum?: Eip1193Like }).ethereum;
  return eth && typeof eth.request === "function" ? eth : null;
}

type TabId = "ticker" | "mint" | "trade" | "portfolio";

const WATCHLIST_KEY = "haven-trade99:watchlist:v1";

interface WatchEntry {
  token: string;
  symbol: string;
  name: string;
}

function loadWatchlist(): WatchEntry[] {
  try {
    const raw = localStorage.getItem(WATCHLIST_KEY);
    const parsed = raw ? (JSON.parse(raw) as WatchEntry[]) : [];
    return Array.isArray(parsed) ? parsed.filter((w) => w && typeof w.token === "string") : [];
  } catch {
    return [];
  }
}

function saveWatchlist(list: WatchEntry[]): void {
  try {
    localStorage.setItem(WATCHLIST_KEY, JSON.stringify(list));
  } catch {
    // ignore quota errors
  }
}

function ago(iso: string): string {
  const mins = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function App() {
  // ---- Haven OS bridge (embedded) or injected wallet (standalone) ----------
  const bridgeRef = useRef<HavenOsBridgeClient | null>(null);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [welcome, setWelcome] = useState<HavenOsWelcomePayload | null>(null);
  const [watchOnly, setWatchOnly] = useState(false);
  const welcomeAddrRef = useRef<string | undefined>(undefined);
  const [myAddress, setMyAddress] = useState<Address | undefined>(undefined);
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [entities, setEntities] = useState<MintEntity[]>([]);

  const refreshEntities = useCallback(async (bridge: HavenOsBridgeClient) => {
    try {
      const list = (await bridge.getEntities()) as MintEntity[];
      if (Array.isArray(list)) setEntities(list);
    } catch {
      // host may not have scanned yet — mint tab shows its empty state
    }
  }, []);

  useEffect(() => {
    const bridge = registerHavenOsBridge({ appId: "haven-trade" });
    bridgeRef.current = bridge;
    if (!bridge) {
      // Standalone: pick up an injected wallet if one is present.
      const eth = injectedProvider();
      if (eth) {
        void eth
          .request({ method: "eth_accounts" })
          .then((acc) => {
            const a = Array.isArray(acc) ? (acc[0] as string | undefined) : undefined;
            if (a && isAddress(a)) setMyAddress(a as Address);
          })
          .catch(() => undefined);
      }
      return;
    }
    void bridge.waitForWelcome(2500).then((w) => {
      if (!w) return;
      setWelcome(w);
      welcomeAddrRef.current = w.wallet.address ?? undefined;
      setWatchOnly(Boolean(w.wallet.watchOnly));
      setBridgeReady(true);
      if (w.wallet.address && isAddress(w.wallet.address)) {
        setMyAddress(w.wallet.address as Address);
        setWalletChainId(w.wallet.chainId);
      }
      void refreshEntities(bridge);
    });
    const offAccounts = bridge.onEvent("accountsChanged", (data) => {
      const a = Array.isArray(data) ? (data[0] as string | undefined) : undefined;
      setMyAddress(a && isAddress(a) ? (a as Address) : undefined);
      // The welcome payload is a one-time snapshot: if the desktop switches
      // accounts after a view-only welcome (disconnect peek, connect a real
      // wallet), a *different* address arriving means a signing wallet is
      // now behind the bridge. Same address keeps the view-only state.
      if (a && isAddress(a)) {
        setWatchOnly((wasWatchOnly) =>
          wasWatchOnly &&
          a.toLowerCase() !== (welcomeAddrRef.current ?? "").toLowerCase()
            ? false
            : wasWatchOnly,
        );
      }
    });
    const offChain = bridge.onEvent("chainChanged", (data) => {
      const id = typeof data === "string" ? parseInt(data, 16) : typeof data === "number" ? data : null;
      if (id != null && !Number.isNaN(id)) setWalletChainId(id);
    });
    const offEntities = bridge.onEvent("entitiesChanged", () => void refreshEntities(bridge));
    const offOpen = bridge.onEvent("openEntity", (data) => {
      const d = data as { entityKey?: string } | null;
      if (d?.entityKey) {
        setEntityKey(d.entityKey);
        setTab("mint");
      }
    });
    return () => {
      offAccounts();
      offChain();
      offEntities();
      offOpen();
    };
  }, [refreshEntities]);

  const signingReady = Boolean(myAddress && !watchOnly);

  const [tab, setTab] = useState<TabId>(() => {
    const t = urlParam("tab");
    if (t === "mint" || t === "trade" || t === "portfolio" || t === "ticker") return t;
    // No explicit tab in the URL: resume the last-used tab across reloads
    // (the desktop session restore remounts this app fresh).
    try {
      const saved = localStorage.getItem("haven-trade99:tab");
      if (saved === "mint" || saved === "trade" || saved === "portfolio" || saved === "ticker") return saved;
    } catch {
      // ignore unavailable storage
    }
    return "ticker";
  });
  useEffect(() => {
    try {
      localStorage.setItem("haven-trade99:tab", tab);
    } catch {
      // ignore unavailable storage
    }
  }, [tab]);

  // Tab title follows the active desk tab (standalone tab-spotting).
  useEffect(() => {
    document.title =
      tab === "mint"
        ? "Mint a coin — Trade 99"
        : tab === "trade"
          ? "Trade — Trade 99"
          : tab === "portfolio"
            ? "Portfolio — Trade 99"
            : "Trade 99 — buy & sell coins";
  }, [tab]);

  // Per-tab scroll restoration for the .t99-body container: save debounced
  // (+ flush on tab switch), restore on activation with a brief retry while
  // async board rows stream in; any user scroll input cancels the restore.
  const bodyRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const key = `haven-trade99:scroll:${tab}`;
    let saveTimer: number | undefined;
    const save = () => {
      try {
        sessionStorage.setItem(key, String(Math.round(el.scrollTop)));
      } catch {
        // ignore unavailable storage
      }
    };
    const onScroll = () => {
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(save, 200);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", save);

    let cancelled = false;
    let tries = 0;
    let timer: number | undefined;
    const userMoved = () => {
      cancelled = true;
    };
    let saved = 0;
    try {
      const v = Number(sessionStorage.getItem(key));
      saved = Number.isFinite(v) && v > 0 ? v : 0;
    } catch {
      saved = 0;
    }
    if (saved > 0 && el.scrollTop === 0) {
      window.addEventListener("wheel", userMoved, { passive: true });
      window.addEventListener("touchmove", userMoved, { passive: true });
      timer = window.setInterval(() => {
        if (cancelled || tries++ > 30) {
          window.clearInterval(timer);
          return;
        }
        const max = el.scrollHeight - el.clientHeight;
        el.scrollTop = Math.min(saved, Math.max(0, max));
        if (Math.abs(el.scrollTop - saved) < 8) window.clearInterval(timer);
      }, 100);
    }
    return () => {
      cancelled = true;
      window.clearTimeout(saveTimer);
      window.clearInterval(timer);
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("wheel", userMoved);
      window.removeEventListener("touchmove", userMoved);
      save();
    };
  }, [tab]);
  const [rpcUrl, setRpcUrl] = useState<string>(() => loadBaseRpc());
  const [rpcDraft, setRpcDraft] = useState<string>(() => loadBaseRpc());
  const [factoryState, setFactoryState] = useState<"live" | "paused" | "gated" | "loading" | "error">("loading");
  const [statusLine, setStatusLine] = useState<string>("");

  const report = useCallback(
    (id: string, label: string, status: "active" | "done" | "error", detail?: string) => {
      bridgeRef.current?.reportTransfer({
        id,
        direction: "upload",
        label,
        status,
        ...(detail ? { detail } : {}),
      });
    },
    [],
  );

  const ensureWallet = useCallback(async (): Promise<SigningWallet> => {
    const provider: Eip1193Like | null = bridgeRef.current?.provider ?? injectedProvider();
    if (!provider) {
      throw new Error(
        bridgeRef.current
          ? "No wallet came from the desktop — connect one in the desktop's Wallet app."
          : "No wallet found — open Trade inside the desktop, or install/connect a wallet extension.",
      );
    }
    if (watchOnly) {
      throw new Error("Watch-only address: connect a signing wallet to launch or trade.");
    }
    let account = myAddress;
    if (!account) {
      const acc = (await provider.request({ method: "eth_requestAccounts" })) as string[] | undefined;
      if (acc?.[0] && isAddress(acc[0])) {
        account = acc[0] as Address;
        setMyAddress(account);
      }
    }
    if (!account) throw new Error("No account available — connect your wallet first.");
    try {
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0x2105" }], // 8453 Base
      });
    } catch {
      // already on Base, or host cannot switch — sendTransaction will surface it
    }
    const client = createWalletClient({
      chain: base,
      transport: custom(provider as never),
      account,
    });
    return client as unknown as SigningWallet;
  }, [myAddress, watchOnly]);

  // ---- factory status pill -------------------------------------------------
  const refreshStatus = useCallback(async () => {
    try {
      const client = createReadLaunchClient(rpcUrl);
      const st = await client.status();
      setFactoryState(st.paused ? "paused" : st.gated ? "gated" : "live");
      setStatusLine(st.paused ? "LAUNCHES PAUSED" : st.gated ? "LAUNCHES LIMITED (DEFAULT GROUP ONLY)" : "LAUNCHES OPEN");
    } catch (err) {
      setFactoryState("error");
      setStatusLine(tradeErrorMessage(err).slice(0, 80));
    }
  }, [rpcUrl]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // ---- ticker board ---------------------------------------------------------
  const [board, setBoard] = useState<IndexedLaunch[]>([]);
  const [boardCursor, setBoardCursor] = useState<string | null>(null);
  const [boardIncomplete, setBoardIncomplete] = useState(false);
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [boardQuery, setBoardQuery] = useState("");
  const boardSearchRef = useRef<HTMLInputElement | null>(null);

  // '/' jumps to the ticker search box (unless already typing somewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || (t instanceof HTMLElement && t.isContentEditable)) return;
      if (tab !== "ticker") return;
      e.preventDefault();
      boardSearchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab]);
  const [boardMine, setBoardMine] = useState(false);

  const loadBoard = useCallback(
    async (cursor: string | null, append: boolean) => {
      setBoardLoading(true);
      setBoardError(null);
      try {
        const client = createReadLaunchClient(rpcUrl);
        const page = await client.index.launches({
          limit: 30,
          ...(cursor ? { cursor } : {}),
          ...(boardQuery.trim() ? { q: boardQuery.trim().slice(0, 64) } : {}),
          ...(boardMine && myAddress ? { launcher: myAddress } : {}),
        });
        setBoard((prev) => {
          // Pages can overlap when new launches land between fetches; rows
          // are keyed by token address, so drop any already shown.
          const seen = new Set(prev.map((l) => l.tokenAddress.toLowerCase()));
          const fresh = page.launches.filter((l) => !seen.has(l.tokenAddress.toLowerCase()));
          return append ? [...prev, ...fresh] : page.launches;
        });
        setBoardCursor(page.nextCursor);
        setBoardIncomplete(Boolean(page.incomplete));
      } catch (err) {
        setBoardError(tradeErrorMessage(err));
      } finally {
        setBoardLoading(false);
      }
    },
    [rpcUrl, boardQuery, boardMine, myAddress],
  );

  useEffect(() => {
    if (tab === "ticker" && board.length === 0) void loadBoard(null, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // ---- trade state ------------------------------------------------------------
  const [tokenInput, setTokenInput] = useState(() => urlParam("token") ?? "");
  const [facts, setFacts] = useState<PoolFacts | null>(null);
  const [factsBusy, setFactsBusy] = useState(false);
  const [factsError, setFactsError] = useState<string | null>(null);
  // Trade panel prefs (side/amount/slippage) persist like the active tab:
  // a reload mid-position resumes the same intended trade shape.
  const [tradePrefs] = useState(() => {
    const fallback = { side: "buy" as TradeSide, amount: "", slippageBps: 100 };
    try {
      const raw = localStorage.getItem("haven-trade99:trade-form:v1");
      if (!raw) return fallback;
      const p = JSON.parse(raw) as { side?: unknown; amount?: unknown; slippageBps?: unknown };
      return {
        side: p.side === "sell" ? ("sell" as TradeSide) : fallback.side,
        amount: typeof p.amount === "string" ? p.amount.slice(0, 50) : fallback.amount,
        slippageBps:
          typeof p.slippageBps === "number" && Number.isFinite(p.slippageBps) && p.slippageBps >= 1 && p.slippageBps <= 10000
            ? Math.floor(p.slippageBps)
            : fallback.slippageBps,
      };
    } catch {
      return fallback;
    }
  });
  const [side, setSide] = useState<TradeSide>(tradePrefs.side);
  const [amount, setAmount] = useState(tradePrefs.amount);
  const [quote, setQuote] = useState<TradeQuote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [slippageBps, setSlippageBps] = useState(tradePrefs.slippageBps);
  useEffect(() => {
    const write = () => {
      try {
        localStorage.setItem(
          "haven-trade99:trade-form:v1",
          JSON.stringify({ side, amount, slippageBps }),
        );
      } catch {
        // ignore unavailable storage
      }
    };
    const t = window.setTimeout(write, 300);
    window.addEventListener("pagehide", write);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("pagehide", write);
    };
  }, [side, amount, slippageBps]);
  const [balances, setBalances] = useState<{ token: bigint; quote: bigint; eth: bigint } | null>(null);
  const [tradeLog, setTradeLog] = useState<string[]>([]);
  const [tradeBusy, setTradeBusy] = useState(false);
  const [watchlist, setWatchlist] = useState<WatchEntry[]>(() => loadWatchlist());

  const addWatch = useCallback((entry: WatchEntry) => {
    setWatchlist((prev) => {
      if (prev.some((w) => w.token.toLowerCase() === entry.token.toLowerCase())) return prev;
      const next = [...prev, entry];
      saveWatchlist(next);
      return next;
    });
  }, []);

  const removeWatch = useCallback((token: string) => {
    setWatchlist((prev) => {
      const next = prev.filter((w) => w.token.toLowerCase() !== token.toLowerCase());
      saveWatchlist(next);
      return next;
    });
  }, []);

  const refreshBalances = useCallback(
    async (f: PoolFacts, owner: Address) => {
      const pub = createBasePublicClient(rpcUrl);
      const [token, quoteBal, eth] = await Promise.all([
        readTokenBalance(pub, f.tokenMeta.address, owner).catch(() => 0n),
        readTokenBalance(pub, f.quoteMeta.address, owner).catch(() => 0n),
        pub.getBalance({ address: owner }).catch(() => 0n),
      ]);
      setBalances({ token, quote: quoteBal, eth });
    },
    [rpcUrl],
  );

  // Sequence guard: rapid token changes (ticker clicks, re-pastes) must not
  // let a slower older resolution overwrite the newer token's facts.
  const tokenSeqRef = useRef(0);
  const loadToken = useCallback(
    async (addr: string) => {
      const seq = ++tokenSeqRef.current;
      const isCurrent = () => seq === tokenSeqRef.current;
      const trimmed = addr.trim();
      if (!isAddress(trimmed)) {
        setFactsError("Enter a valid coin address (0x…) — it must be a coin launched on Base.");
        setFacts(null);
        return;
      }
      setFactsBusy(true);
      setFactsError(null);
      setQuote(null);
      try {
        const f = await resolvePoolFacts(rpcUrl, trimmed as Address);
        if (!isCurrent()) return;
        setFacts(f);
        addWatch({ token: f.tokenMeta.address, symbol: f.tokenMeta.symbol, name: f.tokenMeta.name });
        if (myAddress) void refreshBalances(f, myAddress);
      } catch (err) {
        if (!isCurrent()) return;
        setFacts(null);
        setFactsError(tradeErrorMessage(err));
      } finally {
        if (isCurrent()) setFactsBusy(false);
      }
    },
    [rpcUrl, addWatch, myAddress, refreshBalances],
  );

  // deep-link: Ticker row click / launch preselect
  const openTradeFor = useCallback(
    (token: string) => {
      setTab("trade");
      setTokenInput(token);
      void loadToken(token);
    },
    [loadToken],
  );

  // ?app=haven-trade&tab=trade&token=0x… — load the linked token once on mount
  const deepTokenRef = useRef<string | null>(null);
  useEffect(() => {
    const t = urlParam("token");
    if (t && isAddress(t) && deepTokenRef.current !== t) {
      deepTokenRef.current = t;
      setTab("trade");
      void loadToken(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copyTradeLink = async () => {
    if (!facts) return;
    const url = `${window.location.origin}${window.location.pathname}?app=haven-trade&tab=trade&token=${facts.tokenMeta.address}`;
    try {
      await navigator.clipboard.writeText(url);
      setTradeLog((prev) => [...prev, `Trade link copied: ${url}`]);
    } catch {
      setTradeLog((prev) => [...prev, `Trade link: ${url}`]);
    }
  };

  // debounced quote
  useEffect(() => {
    if (!facts || !amount.trim()) {
      setQuote(null);
      setQuoteError(null);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      quoteTrade(rpcUrl, facts, side, amount)
        .then((q) => {
          if (!cancelled) {
            setQuote(q);
            setQuoteError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setQuote(null);
            setQuoteError(tradeErrorMessage(err));
          }
        });
    }, 600);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [facts, side, amount, rpcUrl]);

  // ---- mint / launch state -----------------------------------------------------
  // The long launch form persists as a draft (coin details are not secrets):
  // a reload mid-compose resumes where you left off; cleared on launch.
  const MINT_DRAFT_KEY = "haven-trade99:mint-draft:v1";
  const [mintDraft] = useState(() => {
    try {
      const raw = localStorage.getItem(MINT_DRAFT_KEY);
      if (!raw) return {} as { form?: Partial<LaunchFormState>; metaDesc?: string; metaImage?: string; quoteCustom?: boolean };
      const p = JSON.parse(raw) as { form?: Record<string, unknown>; metaDesc?: unknown; metaImage?: unknown; quoteCustom?: unknown };
      const form: Partial<LaunchFormState> = {};
      if (p.form && typeof p.form === "object") {
        for (const k of Object.keys(EMPTY_LAUNCH_FORM) as (keyof LaunchFormState)[]) {
          const v = p.form[k];
          if (typeof v === "string") form[k] = v.slice(0, 500);
        }
      }
      return {
        form,
        metaDesc: typeof p.metaDesc === "string" ? p.metaDesc.slice(0, 1000) : undefined,
        metaImage: typeof p.metaImage === "string" ? p.metaImage.slice(0, 500) : undefined,
        quoteCustom: typeof p.quoteCustom === "boolean" ? p.quoteCustom : undefined,
      };
    } catch {
      return {} as { form?: Partial<LaunchFormState>; metaDesc?: string; metaImage?: string; quoteCustom?: boolean };
    }
  });
  const [form, setForm] = useState<LaunchFormState>(() => ({
    ...EMPTY_LAUNCH_FORM,
    ...mintDraft.form,
    launchpadId: mintDraft.form?.launchpadId || loadRememberedPadId(),
  }));
  const setField = (k: keyof LaunchFormState) => (v: string) =>
    setForm((prev) => ({ ...prev, [k]: v }));
  const [mintBusy, setMintBusy] = useState(false);
  const [mintMsg, setMintMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [planResult, setPlanResult] = useState<{ plan: LaunchPlan<"base">; sim: SimResult | null; simError: string | null } | null>(null);
  // Any form edit invalidates the reviewed plan: the confirm modal shows
  // planResult terms while execute rebuilds input from the live form, so a
  // stale plan would let reviewed terms diverge from what actually launches.
  // The sequence token also discards a plan that resolves after an edit
  // made while it was still in flight.
  const planSeqRef = useRef(0);
  useEffect(() => {
    planSeqRef.current += 1;
    setPlanResult(null);
  }, [form]);
  const [launchResult, setLaunchResult] = useState<LaunchResult<"base"> | null>(null);
  const [padBusy, setPadBusy] = useState(false);
  const [padInfo, setPadInfo] = useState<string | null>(null);
  const [metaDesc, setMetaDesc] = useState(mintDraft.metaDesc ?? "");
  const [metaImage, setMetaImage] = useState(mintDraft.metaImage ?? "");
  const [pasteText, setPasteText] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);

  const gatedEntities = useMemo(
    () => entities.filter((e) => e.gateJson || e.clearText),
    [entities],
  );
  const [entityKey, setEntityKey] = useState<string>(() => urlParam("entityKey") ?? "");
  const [donorKey, setDonorKey] = useState<string>("");

  const [quoteCustom, setQuoteCustom] = useState(mintDraft.quoteCustom ?? false);

  // Debounced draft save (+ pagehide flush): reloads must not lose the
  // half-filled launch form. Cleared on successful launch below.
  useEffect(() => {
    const write = () => {
      try {
        localStorage.setItem(
          MINT_DRAFT_KEY,
          JSON.stringify({ form, metaDesc, metaImage, quoteCustom }),
        );
      } catch {
        // ignore quota/unavailable storage
      }
    };
    const t = window.setTimeout(write, 300);
    window.addEventListener("pagehide", write);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("pagehide", write);
    };
  }, [form, metaDesc, metaImage, quoteCustom]);

  const applyManifest = useCallback((m: ReturnType<typeof parseMintManifest>, source: string) => {
    const next = formFromManifest(m, loadRememberedPadId());
    setForm((prev) => ({ ...next, launchpadId: next.launchpadId || prev.launchpadId }));
    setQuoteCustom(Boolean(m.quote && isAddress(m.quote)));
    setPlanResult(null);
    setLaunchResult(null);
    setMintMsg({ kind: "ok", text: `Loaded ${m.name} (${m.symbol}) — ${source}.` });
  }, []);

  const entityByKey = useCallback(
    (key: string): MintEntity | undefined => entities.find((e) => e.key === key),
    [entities],
  );

  const unlockEntityKey = useCallback(
    async (entity: MintEntity) => {
      if (!entity.gate) {
        if (entity.clearText) return null;
        throw new Error("This file is open to everyone and has nothing locked to load.");
      }
      return unlockEntityVetKey(bridgeRef.current, entity);
    },
    [],
  );

  const handleDecryptEntity = async () => {
    const entity = entityByKey(entityKey);
    if (!entity) {
      setMintMsg({ kind: "err", text: "Pick a locked file first — the coin details live inside it." });
      return;
    }
    setMintBusy(true);
    setMintMsg({ kind: "info", text: "Unlocking with your saved key — one signature, shared by every window…" });
    try {
      if (!entity.gate && entity.clearText) {
        applyManifest(parseMintManifest(entity.clearText.trim().replace(/\0+$/, "")), "from the shared shelf");
        return;
      }
      const vetKey = await unlockEntityKey(entity);
      if (!vetKey) throw new Error("No saved unlock for this folder yet.");
      const manifest = await decryptEntityManifest(entity, vetKey);
      applyManifest(manifest, "from the shared shelf");
    } catch (err) {
      setMintMsg({ kind: "err", text: tradeErrorMessage(err) });
    } finally {
      setMintBusy(false);
    }
  };

  const handleDecryptFile = async (file: File) => {
    setMintBusy(true);
    setMintMsg({ kind: "info", text: `Reading ${file.name}…` });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const donor = entityByKey(donorKey);
      const parsed = await (async () => {
        // plain JSON drops need no gate at all
        try {
          return parseMintManifest(new TextDecoder().decode(bytes));
        } catch {
          /* fall through to FEE path */
        }
        if (!donor?.gateJson) {
          throw new Error(
            "This file is locked: pick another locked file from the same folder to open it, or paste the coin details instead.",
          );
        }
        const vetKey = await unlockEntityKey(donor);
        if (!vetKey) throw new Error("No saved unlock for that folder yet.");
        return decryptTokenFile(bytes, donor.gateJson, vetKey);
      })();
      applyManifest(parsed, `from ${file.name}`);
    } catch (err) {
      setMintMsg({ kind: "err", text: tradeErrorMessage(err) });
    } finally {
      setMintBusy(false);
    }
  };

  const handlePlan = async () => {
    const seq = ++planSeqRef.current;
    setMintBusy(true);
    setMintMsg(null);
    setLaunchResult(null);
    try {
      const wallet = await ensureWallet();
      const launcher = wallet.account!.address as Address;
      const input = await buildLaunchInput(form, launcher, rpcUrl);
      setMintMsg({ kind: "info", text: "Planning + simulating on Base (reads only, nothing signed yet)…" });
      const res = await planAndSimulate(rpcUrl, wallet, input);
      if (seq !== planSeqRef.current) return;
      setPlanResult(res);
      setMintMsg({
        kind: res.sim ? "ok" : "info",
        text: res.sim
          ? `Simulation clean. Predicted token ${res.plan.predictedToken} — review the terms, then confirm.`
          : `Planned. Simulation could not complete (${res.simError ?? "unknown"}); the launch tx will still be simulated by your wallet before sending.`,
      });
    } catch (err) {
      if (seq === planSeqRef.current) {
        setPlanResult(null);
        setMintMsg({ kind: "err", text: tradeErrorMessage(err) });
      }
    } finally {
      setMintBusy(false);
    }
  };

  const handleRegisterPad = async () => {
    setPadBusy(true);
    setMintMsg({ kind: "info", text: "Registering your launchpad — confirm the 0.01 ETH bond in your wallet…" });
    try {
      const wallet = await ensureWallet();
      const operator = wallet.account!.address as Address;
      const id = await registerOwnLaunchpad(rpcUrl, wallet, operator);
      saveRememberedPadId(id.toString());
      setForm((prev) => ({ ...prev, launchpadId: id.toString() }));
      setMintMsg({ kind: "ok", text: `Launchpad #${id.toString()} ready. You earn 20% on every coin launched on it.` });
    } catch (err) {
      setMintMsg({ kind: "err", text: tradeErrorMessage(err) });
    } finally {
      setPadBusy(false);
    }
  };

  const handleCheckPad = async () => {
    const raw = form.launchpadId.trim();
    if (!raw) {
      setPadInfo("No launch group chosen — the default group only works for its owner. Register your own below, or type an open group number (e.g. 1).");
      return;
    }
    try {
      const id = BigInt(raw);
      setPadInfo("Reading pad from Base…");
      const client = createReadLaunchClient(rpcUrl);
      const pad = await client.contracts().settings.pad(id);
      const signer = pad.signer;
      if (pad.paused) {
        setPadInfo(`Pad #${id.toString()} is PAUSED by its operator — launches will refuse.`);
      } else if (signer) {
        setPadInfo(`Pad #${id.toString()} is SIGNER-GATED (signer ${shortAddr(signer)}) — launches need the pad's signature; the SDK cannot sign for third-party pads. Use an OPEN pad or register your own.`);
      } else {
        setPadInfo(`Pad #${id.toString()} is OPEN — anyone can launch on it without a signature. Operator ${shortAddr(pad.operator)}.`);
      }
    } catch (err) {
      setPadInfo(tradeErrorMessage(err));
    }
  };

  const metadataJson = useMemo(() => {
    const meta: Record<string, string> = {
      name: form.name.trim() || "My Coin",
      symbol: form.symbol.trim().toUpperCase() || "COIN",
    };
    if (metaDesc.trim()) meta.description = metaDesc.trim();
    if (metaImage.trim()) meta.image = metaImage.trim();
    return JSON.stringify(meta, null, 2);
  }, [form.name, form.symbol, metaDesc, metaImage]);

  const downloadMetadata = () => {
    const blob = new Blob([metadataJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `metadata-${(form.symbol.trim().toUpperCase() || "coin").toLowerCase()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoking synchronously can cancel the save in some browsers.
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const [confirmLaunch, setConfirmLaunch] = useState(false);
  const [confirmTrade, setConfirmTrade] = useState(false);

  // Escape backs out of either confirmation without signing anything.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConfirmLaunch(false);
        setConfirmTrade(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleExecuteLaunch = async () => {
    setConfirmLaunch(false);
    document.getElementById("launch-confirm-btn")?.focus();
    setMintBusy(true);
    const tid = `t99-launch-${Date.now()}`;
    report(tid, `Launching ${form.symbol || "coin"} on Base`, "active", "New coin on Base");
    try {
      const wallet = await ensureWallet();
      const launcher = wallet.account!.address as Address;
      const input = await buildLaunchInput(form, launcher, rpcUrl);
      const result = await executeLaunch(rpcUrl, wallet, input, (stage) =>
        setMintMsg({ kind: "info", text: stage }),
      );
      setLaunchResult(result);
      try {
        localStorage.removeItem(MINT_DRAFT_KEY);
      } catch {
        // ignore unavailable storage
      }
      saveRememberedPadId(result.launchpadId.toString());
      addWatch({ token: result.token, symbol: form.symbol, name: form.name });
      report(tid, `Launched ${form.symbol}`, "done", result.token);
      setMintMsg({ kind: "ok", text: `✓ ${form.symbol} launched` });
    } catch (err) {
      report(tid, `Launch failed`, "error", tradeErrorMessage(err).slice(0, 80));
      setMintMsg({ kind: "err", text: tradeErrorMessage(err) });
    } finally {
      setMintBusy(false);
      requestAnimationFrame(() => document.getElementById("launch-confirm-btn")?.focus());
    }
  };

  const handleExecuteTrade = async () => {
    setConfirmTrade(false);
    document.getElementById("trade-confirm-btn")?.focus();
    if (!facts || !quote || !myAddress) return;
    setTradeBusy(true);
    setTradeLog([]);
    const tid = `t99-swap-${Date.now()}`;
    report(tid, `${side.toUpperCase()} ${facts.tokenMeta.symbol}`, "active", "Trade on Base");
    try {
      const wallet = await ensureWallet();
      const res = await executeTrade(rpcUrl, facts, side, quote, myAddress, wallet, slippageBps, (s) =>
        setTradeLog((prev) => [...prev, s]),
      );
      setTradeLog((prev) => [...prev, "DONE — trade complete ✓"]);
      report(tid, `${side.toUpperCase()} ${facts.tokenMeta.symbol} complete`, "done", res.hash);
      if (myAddress) void refreshBalances(facts, myAddress);
      setAmount("");
      setQuote(null);
    } catch (err) {
      setTradeLog((prev) => [...prev, `ERROR: ${tradeErrorMessage(err)}`]);
      report(tid, "Swap failed", "error", tradeErrorMessage(err).slice(0, 80));
    } finally {
      setTradeBusy(false);
      requestAnimationFrame(() => document.getElementById("trade-confirm-btn")?.focus());
    }
  };

  // Keep Tab inside confirm modals; Escape cancels.
  const trapModalKeys =
    (close: () => void) =>
    (e: { key: string; shiftKey: boolean; preventDefault: () => void; currentTarget: HTMLDivElement }) => {
      if (e.key === "Escape") {
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const items = Array.from(
        e.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled)',
        ),
      );
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

  // ---- portfolio ---------------------------------------------------------------
  const [portfolioRows, setPortfolioRows] = useState<
    { entry: WatchEntry; balance?: bigint; decimals?: number; priceUsd?: number | null; claimableToken?: bigint; claimableQuote?: bigint; claimBusy?: boolean }[]
  >([]);
  const [portfolioBusy, setPortfolioBusy] = useState(false);
  const [claimAllMsg, setClaimAllMsg] = useState<string | null>(null);
  const [addTokenInput, setAddTokenInput] = useState("");

  const refreshPortfolio = useCallback(async () => {
    setPortfolioBusy(true);
    try {
      const pub = createBasePublicClient(rpcUrl);
      const read = createReadLaunchClient(rpcUrl);
      const rows = await Promise.all(
        watchlist.map(async (entry) => {
          const meta = await readTokenMeta(pub, entry.token as Address).catch(() => null);
          const balance = myAddress
            ? await readTokenBalance(pub, entry.token as Address, myAddress).catch(() => undefined)
            : undefined;
          const indexed = await read.index.launch(entry.token as Address).catch(() => null);
          let claimableToken: bigint | undefined;
          let claimableQuote: bigint | undefined;
          if (myAddress && indexed) {
            try {
              const fee = await read.fees.get(entry.token as Address, myAddress);
              claimableToken = fee.claimableToken;
              claimableQuote = fee.claimableQuote;
            } catch {
              /* not a beneficiary — claims stay hidden */
            }
          }
          return {
            entry: meta ? { ...entry, symbol: meta.symbol, name: meta.name } : entry,
            balance,
            decimals: meta?.decimals,
            priceUsd: indexed?.market.priceUsd ?? null,
            claimableToken,
            claimableQuote,
          };
        }),
      );
      setPortfolioRows(rows);
    } finally {
      setPortfolioBusy(false);
    }
  }, [watchlist, rpcUrl, myAddress]);

  useEffect(() => {
    if (tab === "portfolio") void refreshPortfolio();
  }, [tab, refreshPortfolio]);

  const handleClaimFees = async (token: string) => {
    if (!myAddress) return;
    setPortfolioRows((prev) => prev.map((r) => (r.entry.token === token ? { ...r, claimBusy: true } : r)));
    try {
      const wallet = await ensureWallet();
      const client = createReadLaunchClient(rpcUrl);
      const txs = await client.fees.buildClaim(token as Address, myAddress);
      const wclient = wallet;
      for (const tx of txs) {
        await wclient.sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
      }
      setClaimAllMsg(`Fee${txs.length === 1 ? "" : "s"} claimed for ${shortAddr(token)} — ${txs.length} transaction${txs.length === 1 ? "" : "s"} sent.`);
    } catch (err) {
      setClaimAllMsg(tradeErrorMessage(err));
    } finally {
      await refreshPortfolio();
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`tr[data-token="${token}"]`)?.focus(),
      );
    }
  };

  const handleClaimAll = async () => {
    if (!myAddress) return;
    setClaimAllMsg("Checking what you are owed…");
    try {
      const wallet = await ensureWallet();
      const client = createReadLaunchClient(rpcUrl);
      const { txs } = await client.fees.buildClaimAll(myAddress);
      if (txs.length === 0) {
        setClaimAllMsg("Nothing owed right now. Launch a coin or hold one that earns holder fees.");
        return;
      }
      for (const tx of txs) {
        await wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
      }
      setClaimAllMsg(`All fees claimed — ${txs.length} transaction${txs.length === 1 ? "" : "s"} sent. Balances update in a moment.`);
    } catch (err) {
      setClaimAllMsg(tradeErrorMessage(err));
    } finally {
      await refreshPortfolio();
    }
  };

  // ---- render helpers ------------------------------------------------------------
  const tapeItems = board.slice(0, 14);
  const inMeta = facts ? (side === "buy" ? facts.quoteMeta : facts.tokenMeta) : null;
  const outMeta = facts ? (side === "buy" ? facts.tokenMeta : facts.quoteMeta) : null;
  const quoteOutHuman =
    quote && outMeta ? formatUnits(quote.amountOut, outMeta.decimals) : null;

  const pillClass = factoryState === "live" ? "t99-pill" : factoryState === "loading" ? "t99-pill warn" : "t99-pill bad";

  return (
    <div className="t99-root">
      <div className="t99-banner">
        <h1 className="t99-banner-title">
          TRADE<span className="t99-star">*</span><span style={{ color: "#ffcc00" }}> 99</span>
        </h1>
        <div className="t99-banner-sub">BUY &amp; SELL COINS · EST. 1999 · ALWAYS REVIEW BEFORE YOU SIGN</div>
        <div className="t99-statusline">
          <span className={pillClass}>BASE NETWORK {factoryState === "loading" ? "…" : statusLine}</span>
          {myAddress ? (
            <span className="t99-wallet">
              {shortAddr(myAddress)}
              {watchOnly ? " (VIEW ONLY)" : walletChainId !== null && walletChainId !== 8453 ? ` — wrong network, we'll switch you to Base when you sign` : ""}
            </span>
          ) : (
            <button
              type="button"
              className="t99-btn navy"
              onClick={() => void ensureWallet().catch(() => undefined)}
              title={bridgeRef.current ? "Connect using the desktop's wallet" : "Connect your wallet"}
            >
              CONNECT WALLET
            </button>
          )}
          {bridgeReady ? <span className="t99-pill" title="Your wallet and unlocks are shared with the desktop">DESKTOP LINKED ✓</span> : <a className="t99-pill" href="https://web3-desktop.pinme.dev/?app=haven-trade" target="_blank" rel="noopener noreferrer" title="Open inside Desktop 98 to share wallet and unlocks">STANDALONE ↗</a>}
          <button type="button" className="t99-btn" onClick={() => void refreshStatus()}>
            ⟳ STATUS
          </button>
          <span style={{ display: "flex", gap: 4, alignItems: "center" }}>
            <span style={{ color: "#9fd8ff" }}>Network:</span>
            <input
              className="t99-input"
              style={{ width: 190, padding: "1px 4px" }}
              value={rpcDraft}
              onChange={(e) => setRpcDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              onBlur={() => {
                const v = rpcDraft.trim() || loadBaseRpc();
                if (!isValidRpcUrl(v)) {
                  setRpcDraft(rpcUrl);
                  setStatusLine("That network address doesn't look right — kept the previous one.");
                  return;
                }
                setRpcUrl(v);
                saveBaseRpc(v);
              }}
              aria-label="Base network address (advanced)"
            />
          </span>
        </div>
      </div>

      {tapeItems.length > 0 && (
        <div className="t99-tape" aria-hidden="true">
          <div className="t99-tape-track">
            {[0, 1].map((copy) => (
              <span key={copy}>
                {tapeItems.map((l) => (
                  <span key={`${copy}-${l.tokenAddress}`}>
                    {"  "}<span className="t99-sym">${l.symbol ?? "???"}</span>{" "}
                    <span className="t99-dim">{formatUsd(l.market.priceUsd)}</span>{" "}
                    <span className="t99-dim">MC {formatUsd(l.market.marketCapUsd)}</span>{"  ◆"}
                  </span>
                ))}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="t99-tabs" role="tablist">
        {(
          [
            ["ticker", "📈 TICKER"],
            ["mint", "🪙 CREATE COIN"],
            ["trade", "💹 TRADE"],
            ["portfolio", "💼 PORTFOLIO"],
          ] as [TabId, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            id={`trade-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls="trade-tabpanel"
            className={`t99-tab${tab === id ? " active" : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <main
        id="trade-tabpanel"
        className="t99-body"
        role="tabpanel"
        aria-labelledby={`trade-tab-${tab}`}
        ref={bodyRef}
      >
        {tab === "ticker" && (
          <>
            <div className="t99-panel">
              <h3>NEW COINS ON BASE — CLICK A COIN TO TRADE IT</h3>
              <div className="t99-row" style={{ marginBottom: 8 }}>
                <input
                  ref={boardSearchRef}
                  className="t99-input t99-grow"
                  placeholder="Search name, symbol, or paste a token address…  ( / )"
                  aria-label="Search coins"
                  aria-keyshortcuts="/"
                  enterKeyHint="search"
                  value={boardQuery}
                  onChange={(e) => setBoardQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void loadBoard(null, false);
                  }}
                />
                <button type="button" className="t99-btn navy" disabled={boardLoading} onClick={() => void loadBoard(null, false)}>
                  SEARCH
                </button>
                <label className="t99-row" style={{ gap: 4 }}>
                  <input type="checkbox" checked={boardMine} onChange={(e) => setBoardMine(e.target.checked)} />
                  MY LAUNCHES
                </label>
                {boardIncomplete && <span className="t99-pill warn">LIST MAY BE SLOW — SOME COINS MISSING</span>}
              </div>
              {boardError && <div className="t99-msg err" role="alert">{boardError}</div>}
              {boardLoading && board.length === 0 ? (
                <div className="t99-led t99-led-dim">LOOKING UP NEW COINS…</div>
              ) : board.length === 0 ? (
                <div className="t99-led t99-led-dim">
                  NO COINS FOUND.{" "}
                  {boardMine && (
                    <button
                      type="button"
                      className="t99-btn"
                      onClick={() => {
                        setBoardMine(false);
                        void loadBoard(null, false);
                      }}
                    >
                      SHOW ALL COINS
                    </button>
                  )}{" "}
                  <button type="button" className="t99-btn" onClick={() => setTab("mint")}>
                    🪙 CREATE A COIN →
                  </button>
                </div>
              ) : (
                <table className="t99-ledger">
                  <thead>
                    <tr>
                      <th>COIN</th>
                      <th>PRICE USD</th>
                      <th>MARKET CAP</th>
                      <th>24H VOLUME</th>
                      <th>LAUNCH GROUP</th>
                      <th>AGE</th>
                    </tr>
                  </thead>
                  <tbody>
                    {board.map((l) => (
                      <tr key={l.tokenAddress} tabIndex={0} onClick={() => openTradeFor(l.tokenAddress)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openTradeFor(l.tokenAddress); } if (e.key === "ArrowDown") { e.preventDefault(); (e.currentTarget.nextElementSibling as HTMLElement | null)?.focus(); } if (e.key === "ArrowUp") { e.preventDefault(); (e.currentTarget.previousElementSibling as HTMLElement | null)?.focus(); } if (e.key === "Home") { e.preventDefault(); (e.currentTarget.parentElement?.firstElementChild as HTMLElement | null)?.focus(); } if (e.key === "End") { e.preventDefault(); (e.currentTarget.parentElement?.lastElementChild as HTMLElement | null)?.focus(); } }}>
                        <td>
                          {l.imageUrl ? (
                            <img src={l.imageUrl} alt="" loading="lazy" decoding="async" style={{ width: 16, height: 16, verticalAlign: "text-bottom", marginRight: 4 }} referrerPolicy="no-referrer" />
                          ) : null}
                          <span className="t99-symcell">${l.symbol ?? "???"}</span>{" "}
                          <span style={{ color: "#8fd0a8" }}>{l.name ?? shortAddr(l.tokenAddress)}</span>
                        </td>
                        <td className="t99-up">{formatUsd(l.market.priceUsd)}</td>
                        <td>{formatUsd(l.market.marketCapUsd)}</td>
                        <td>{formatUsd(l.market.volume24hUsd)}</td>
                        <td>#{l.launchpadId ?? "—"}</td>
                        <td>{ago(l.deployedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {boardCursor && (
                <div className="t99-row" style={{ marginTop: 8 }}>
                  <button type="button" className="t99-btn" disabled={boardLoading} onClick={() => void loadBoard(boardCursor, true)}>
                    MORE COINS ▼
                  </button>
                </div>
              )}
              <div className="t99-footnote">
                List comes from a public coin index and prices can lag — the Trade tab always re-checks the live price before you sign.
              </div>
            </div>
          </>
        )}

        {tab === "mint" && (
          <>
            <div className="t99-panel">
              <h3>1 · GET YOUR COIN FILE</h3>
              <div className="t99-grid2">
                <div>
                  <div className="t99-field">
                    <label htmlFor="t99-entity">Locked file from My Files</label>
                    <select id="t99-entity" className="t99-select" value={entityKey} onChange={(e) => setEntityKey(e.target.value)}>
                      <option value="">— pick a locked file —</option>
                      {gatedEntities.map((e) => (
                        <option key={e.key} value={e.key}>
                          {e.title || e.grp} · {e.gate ? shortAddr(e.gate.tokenAddress) : "public"}
                        </option>
                      ))}
                    </select>
                    {gatedEntities.length === 0 && (
                      <>
                        <div className="t99-footnote">
                          {bridgeReady
                            ? "No locked files are listed yet. The list comes from the desktop shelf — share a locked file with the coin details inside it, then come back. Or use the device file / paste options beside this."
                            : "Standalone Trade can't list shelf files. Open Trade inside Desktop 98 to pick a locked file from My Files — or use the device file / paste options beside this."}
                        </div>
                        <button
                          type="button"
                          className="t99-btn"
                          onClick={() => {
                            const bridge = bridgeRef.current;
                            if (bridge?.connectedToHost && bridge.hostOrigin && window.parent !== window) {
                              window.parent.postMessage({ type: "HAVEN_OS_OPEN_APP", appId: "haven-bay" }, bridge.hostOrigin);
                            } else {
                              window.open("https://web3-desktop.pinme.dev/?app=haven-bay", "_blank", "noopener,noreferrer");
                            }
                          }}
                        >
                          📤 OPEN SHARE FILES
                        </button>
                      </>
                    )}
                  </div>
                  <button type="button" className="t99-btn navy" disabled={mintBusy} onClick={() => void handleDecryptEntity()}>
                    🔓 UNLOCK &amp; READ COIN FILE
                  </button>
                  <div className="t99-footnote">You sign once per folder; the unlock is shared with every window on this desktop.</div>
                </div>
                <div>
                  <div
                    className="t99-field"
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      const f = e.dataTransfer.files?.[0];
                      if (f && !mintBusy) void handleDecryptFile(f);
                    }}
                    onPaste={(e) => {
                      const f = e.clipboardData.files?.[0];
                      if (!f || mintBusy) return;
                      const target = e.target as HTMLElement;
                      const typingText =
                        target instanceof HTMLTextAreaElement ||
                        target.isContentEditable ||
                        (target instanceof HTMLInputElement && target.type === "text");
                      if (typingText && e.clipboardData.getData("text/plain")) return;
                      e.preventDefault();
                      void handleDecryptFile(f);
                    }}
                  >
                    <label>…or use a coin file from your device <span className="t99-hint">(.fee or .json — or drop/paste here)</span></label>
                    <div className="t99-row">
                      <button type="button" className="t99-btn" disabled={mintBusy} onClick={() => fileRef.current?.click()}>
                        CHOOSE FILE…
                      </button>
                      <input
                        ref={fileRef}
                        type="file"
                        accept=".fee,.json,application/json"
                        style={{ display: "none" }}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleDecryptFile(f);
                          e.target.value = "";
                        }}
                      />
                    </div>
                  </div>
                  <div className="t99-field">
                    <label htmlFor="t99-donor">Helper file from the same locked folder</label>
                    <select id="t99-donor" className="t99-select" value={donorKey} onChange={(e) => setDonorKey(e.target.value)}>
                      <option value="">— pick a file from the same folder —</option>
                      {gatedEntities.filter((e) => e.gateJson).map((e) => (
                        <option key={e.key} value={e.key}>
                          {e.title || e.grp}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
              <div className="t99-field" style={{ marginTop: 4 }}>
                <label htmlFor="t99-paste">…or paste coin details</label>
                <textarea
                  id="t99-paste"
                  className="t99-textarea"
                  rows={3}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder='{"name":"Feet On Fire","symbol":"FOF","metadataUri":"ipfs://…","devBuy":"0.05"}'
                />
                <div>
                  <button
                    type="button"
                    className="t99-btn"
                    disabled={mintBusy || !pasteText.trim()}
                    onClick={() => {
                      try {
                        applyManifest(parseMintManifest(pasteText), "from pasted text");
                      } catch (err) {
                        setMintMsg({ kind: "err", text: tradeErrorMessage(err) });
                      }
                    }}
                  >
                    READ COIN DETAILS
                  </button>
                </div>
              </div>
            </div>

            <div className="t99-panel">
              <h3>2 · COIN DETAILS</h3>
              <div className="t99-grid2">
                <div className="t99-field">
                  <label htmlFor="t99-name">Coin name *</label>
                  <input id="t99-name" className="t99-input" value={form.name} onChange={(e) => setField("name")(e.target.value)} maxLength={100} />
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-symbol">Symbol *</label>
                  <input id="t99-symbol" className="t99-input" value={form.symbol} onChange={(e) => setField("symbol")(e.target.value.toUpperCase())} maxLength={20} />
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-metauri">Coin info link <span className="t99-hint">(picture &amp; info)</span></label>
                  <input id="t99-metauri" className="t99-input" value={form.metadataUri} onChange={(e) => setField("metadataUri")(e.target.value)} />
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-quote">Buy with</label>
                  <select
                    id="t99-quote"
                    className="t99-select"
                    value={quoteCustom ? "CUSTOM" : form.quote}
                    onChange={(e) => {
                      if (e.target.value === "CUSTOM") {
                        setQuoteCustom(true);
                        setField("quote")("");
                      } else {
                        setQuoteCustom(false);
                        setField("quote")(e.target.value);
                      }
                    }}
                  >
                    <option value="WETH">WETH (ETH)</option>
                    <option value="USDC">USDC</option>
                    <option value="CUSTOM">Another coin address…</option>
                  </select>
                  {quoteCustom && (
                    <input className="t99-input" aria-label="Custom coin address" placeholder="0x… coin address" onChange={(e) => setField("quote")(e.target.value.trim())} />
                  )}
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-pad">Launch group <span className="t99-hint">(blank = your last used group)</span></label>
                  <div className="t99-row">
                    <input id="t99-pad" className="t99-input t99-grow" inputMode="numeric" value={form.launchpadId} onChange={(e) => setField("launchpadId")(e.target.value)} placeholder="e.g. 1" />
                    <button type="button" className="t99-btn" onClick={() => void handleCheckPad()}>CHECK GROUP</button>
                  </div>
                  {padInfo && <div className="t99-hint" style={{ fontFamily: "'Courier New', monospace", whiteSpace: "pre-wrap" }}>{padInfo}</div>}
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-devbuy">Buy some at launch <span className="t99-hint">(in the coin you buy with; blank = none)</span></label>
                  <input id="t99-devbuy" className="t99-input" inputMode="decimal" value={form.devBuy} onChange={(e) => setField("devBuy")(e.target.value)} placeholder="0.05" />
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-curve">Price curve <span className="t99-hint">(blank = group default)</span></label>
                  <select id="t99-curve" className="t99-select" value={form.curve} onChange={(e) => setField("curve")(e.target.value)}>
                    <option value="">Group default</option>
                    <option value="runner_v1">Standard</option>
                    <option value="degen">Wild start</option>
                    <option value="thin_topside">Thin top end</option>
                    {form.curve && !["runner_v1", "degen", "thin_topside"].includes(form.curve) && (
                      <option value={form.curve}>Custom curve: {form.curve}</option>
                    )}
                  </select>
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-fdv">Starting value <span className="t99-hint">(needed for lesser-known coins)</span></label>
                  <input id="t99-fdv" className="t99-input" inputMode="decimal" value={form.startFdv} onChange={(e) => setField("startFdv")(e.target.value)} />
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-feebuy">Fee for you on buys % <span className="t99-hint">(blank = group default)</span></label>
                  <input id="t99-feebuy" className="t99-input" inputMode="decimal" value={form.feeBuyPercent} onChange={(e) => setField("feeBuyPercent")(e.target.value)} placeholder="1" />
                </div>
                <div className="t99-field">
                  <label htmlFor="t99-feesell">Fee for you on sells %</label>
                  <input id="t99-feesell" className="t99-input" inputMode="decimal" value={form.feeSellPercent} onChange={(e) => setField("feeSellPercent")(e.target.value)} placeholder="1" />
                </div>
              </div>

              <div className="t99-panel" style={{ margin: "4px 0 10px", background: "#b8b8b8" }}>
                <h3>COIN INFO BUILDER</h3>
                <div className="t99-grid2">
                  <div className="t99-field">
                    <label htmlFor="t99-metadesc">Description</label>
                    <input id="t99-metadesc" className="t99-input" value={metaDesc} onChange={(e) => setMetaDesc(e.target.value)} placeholder="What is this coin for?" />
                  </div>
                  <div className="t99-field">
                    <label htmlFor="t99-metaimg">Image link <span className="t99-hint">(ipfs:// or https://)</span></label>
                    <input id="t99-metaimg" className="t99-input" value={metaImage} onChange={(e) => setMetaImage(e.target.value)} placeholder="ipfs://bafy…" />
                  </div>
                </div>
                <div className="t99-led t99-led-dim" style={{ marginBottom: 8 }}>{metadataJson}</div>
                <div className="t99-row">
                  <button type="button" className="t99-btn" onClick={downloadMetadata}>⬇ DOWNLOAD metadata.json</button>
                  <span className="t99-hint">In Share Files, add the picture and this info file, then paste its link above.</span>
                </div>
              </div>

              <div className="t99-panel" style={{ margin: "4px 0 10px", background: "#b8b8b8" }}>
                <h3>NO LAUNCH GROUP? START YOUR OWN (ONE-TIME 0.01 ETH)</h3>
                <div className="t99-row">
                  <span style={{ flex: "1 1 260px" }}>
                    Your own launch group lets you launch coins anytime and earns your wallet 20% of the creator fee on every coin launched through it. The one-time 0.01 ETH goes to the platform treasury and is not refunded.
                  </span>
                  <button type="button" className="t99-btn" disabled={padBusy || !signingReady} onClick={() => void handleRegisterPad()}>
                    START MY GROUP
                  </button>
                </div>
                {!signingReady && <div className="t99-footnote">Connect a wallet that can sign to create or launch. View-only addresses can just browse.</div>}
              </div>

              <div className="t99-row">
                <button type="button" className="t99-btn navy big" disabled={mintBusy || !signingReady} onClick={() => void handlePlan()}>
                  🔍 REVIEW &amp; CHECK COSTS
                </button>
                <button
                  type="button"
                  id="launch-confirm-btn"
                  className="t99-btn sell big"
                  disabled={mintBusy || !planResult || !signingReady}
                  onClick={() => setConfirmLaunch(true)}
                >
                  🚀 LAUNCH COIN
                </button>
              </div>

              {mintMsg && <div className={`t99-msg ${mintMsg.kind === "ok" ? "ok" : mintMsg.kind === "err" ? "err" : ""}`} role={mintMsg.kind === "err" ? "alert" : "status"}>{mintMsg.text}</div>}

              {planResult && (
                <div className="t99-led" style={{ marginTop: 10 }}>
                  {`New coin  ${planResult.plan.predictedToken}\nPool      ${shortAddr(planResult.plan.poolId)}\nPaid in   ${planResult.plan.quote.symbol ?? shortAddr(planResult.plan.quote.address)}\nGroup     #${planResult.plan.launchpadId.toString()}\nYou buy   ${formatUnits(planResult.plan.value, planResult.plan.quote.decimals)} ${planResult.plan.quote.symbol ?? ""}\nEst. fee  ${planResult.sim ? (planResult.sim.gas?.toString() ?? "unknown") : "—"}`}
                  {planResult.simError ? <span className="t99-led-warn">{`\nCouldn't fully check: ${planResult.simError.slice(0, 120)}`}</span> : null}
                </div>
              )}

              {launchResult && (
                <div className="t99-led" style={{ marginTop: 10 }}>
                  {`✓ LAUNCHED ${form.symbol}\nTOKEN  ${launchResult.token}\nTX     ${launchResult.txHash}\nGROUP  #${launchResult.launchpadId.toString()}`}
                  {"\n"}
                  <a href={basescanToken(launchResult.token)} target="_blank" rel="noopener noreferrer" style={{ color: "#39ff6a" }}>View token on Basescan ↗</a>
                  {" · "}
                  <a href={basescanTx(launchResult.txHash)} target="_blank" rel="noopener noreferrer" style={{ color: "#39ff6a" }}>View transaction on Basescan ↗</a>
                  {"\n"}
                  <button type="button" className="t99-btn buy" onClick={() => openTradeFor(launchResult.token)}>
                    TRADE {form.symbol} NOW →
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {tab === "trade" && (
          <>
            <div className="t99-panel">
              <h3>LOOK UP A COIN ON BASE</h3>
              <div className="t99-row">
                <input
                  className="t99-input t99-grow"
                  aria-label="Coin address to look up"
                  placeholder="Paste a coin address (0x…)"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void loadToken(tokenInput);
                  }}
                />
                <button type="button" className="t99-btn navy" disabled={factsBusy} onClick={() => void loadToken(tokenInput)}>
                  {factsBusy ? "LOOKING UP…" : "LOAD TOKEN"}
                </button>
                {facts && (
                  <button type="button" className="t99-btn" onClick={() => void copyTradeLink()}>
                    🔗 COPY TRADE LINK
                  </button>
                )}
              </div>
              {factsError && <div className="t99-msg err" role="alert">{factsError}</div>}
              {facts && (
                <dl className="t99-kv" style={{ marginTop: 10 }}>
                  <dt>COIN</dt>
                  <dd>{facts.tokenMeta.name} (${facts.tokenMeta.symbol}) · {facts.tokenMeta.address}</dd>
                  <dt>PAID IN</dt>
                  <dd>{facts.quoteMeta.symbol} · {facts.quoteMeta.address}</dd>
                  <dt>TRADING POOL</dt>
                  <dd title={facts.info.poolId}>{facts.info.poolId.slice(0, 20)}…</dd>
                  <dt>POOL RULES</dt>
                  <dd title={facts.info.hook}>{shortAddr(facts.info.hook)}</dd>
                  <dt>FEES (START)</dt>
                  <dd>BUY {(facts.info.fees.buy.startPips / 10000).toFixed(2)}% · SELL {(facts.info.fees.sell.startPips / 10000).toFixed(2)}%</dd>
                  <dt>TRADING</dt>
                  <dd>{facts.tradingOpen ? "OPEN" : `OPENS ${new Date(facts.tradingStart * 1000).toLocaleString()}`}</dd>
                  {balances && (
                    <>
                      <dt>YOUR {facts.tokenMeta.symbol}</dt>
                      <dd>{formatUnits(balances.token, facts.tokenMeta.decimals)}</dd>
                      <dt>YOUR {facts.quoteMeta.symbol}</dt>
                      <dd>{formatUnits(balances.quote, facts.quoteMeta.decimals)}{facts.quoteMeta.symbol === "WETH" ? ` (plus ${formatUnits(balances.eth, 18)} ETH)` : ""}</dd>
                    </>
                  )}
                </dl>
              )}
            </div>

            {facts && (
              <div className="t99-panel">
                <h3>ORDER TICKET</h3>
                <div className="t99-row" role="group" aria-label="Trade side" style={{ marginBottom: 8 }}>
                  <button type="button" className={`t99-btn buy${side === "buy" ? "" : ""}`} aria-pressed={side === "buy"} style={{ opacity: side === "buy" ? 1 : 0.45 }} onClick={() => setSide("buy")}>
                    🟢 BUY {facts.tokenMeta.symbol}
                  </button>
                  <button type="button" className="t99-btn sell" aria-pressed={side === "sell"} style={{ opacity: side === "sell" ? 1 : 0.45 }} onClick={() => setSide("sell")}>
                    🔴 SELL {facts.tokenMeta.symbol}
                  </button>
                  <span className="t99-grow" style={{ minWidth: 140 }}>
                    Amount in {inMeta?.symbol}:
                  </span>
                </div>
                <div className="t99-row">
                  <input
                    className="t99-input t99-grow"
                    inputMode="decimal"
                    aria-label={`Amount in ${inMeta?.symbol ?? "coin"}`}
                    placeholder={side === "buy" ? "0.05" : "1000"}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                  {side === "sell" && balances && (
                    <>
                      {[25, 50, 75, 100].map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          className="t99-btn"
                          onClick={() =>
                            setAmount(formatUnits((balances.token * BigInt(pct)) / 100n, facts.tokenMeta.decimals))
                          }
                        >
                          {pct === 100 ? "MAX" : `${pct}%`}
                        </button>
                      ))}
                    </>
                  )}
                </div>
                <div className="t99-row" style={{ marginTop: 8 }}>
                  <label>
                    Slippage:{" "}
                    <select className="t99-select" style={{ width: 110, display: "inline-block" }} value={slippageBps} onChange={(e) => setSlippageBps(Number(e.target.value))}>
                      <option value={50}>0.5%</option>
                      <option value={100}>1%</option>
                      <option value={200}>2%</option>
                      <option value={500}>5%</option>
                      <option value={1000}>10%</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    id="trade-confirm-btn"
                    className={side === "buy" ? "t99-btn buy big" : "t99-btn sell big"}
                    disabled={tradeBusy || !quote || !facts.tradingOpen || !signingReady}
                    onClick={() => setConfirmTrade(true)}
                  >
                    {side === "buy" ? "REVIEW BUY" : "REVIEW SELL"}
                  </button>
                  {!signingReady && <span className="t99-footnote">Connect a wallet that can sign to trade. View-only can browse.</span>}
                  {!facts.tradingOpen && <span className="t99-footnote">Trading has not opened for this coin yet.</span>}
                </div>
                {quoteError && <div className="t99-msg err" role="alert">{quoteError}</div>}
                {amount.trim() && !quote && !quoteError && <div className="t99-led t99-led-dim" style={{ marginTop: 8 }}>CHECKING LIVE PRICE…</div>}
                {quote && outMeta && inMeta && (
                  <div className="t99-led" style={{ marginTop: 8 }}>
                    {`PAY      ${formatUnits(quote.amountIn, inMeta.decimals)} ${inMeta.symbol}${quote.nativeIn ? " (paying with ETH)" : ""}\nRECEIVE ≈ ${quoteOutHuman} ${outMeta.symbol}\nAT LEAST ${formatUnits((quote.amountOut * BigInt(10000 - slippageBps)) / 10000n, outMeta.decimals)} ${outMeta.symbol} (${slippageBps / 100}% max move)`}
                  </div>
                )}
                {tradeLog.length > 0 && (
                  <div className="t99-led" style={{ marginTop: 8 }}>
                    {tradeLog.map((l, i) => (
                      <div key={i} className={l.startsWith("ERROR") ? "t99-led-bad" : l.startsWith("DONE") ? "t99-led-dim" : undefined}>{l}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {tab === "portfolio" && (
          <div className="t99-panel">
            <h3>MY COINS &amp; FEES OWED</h3>
            <div className="t99-row" style={{ marginBottom: 8 }}>
              <button type="button" className="t99-btn navy" disabled={portfolioBusy} onClick={() => void refreshPortfolio()}>
                ⟳ REFRESH BALANCES
              </button>
              <button type="button" className="t99-btn" disabled={portfolioBusy || !signingReady} onClick={() => void handleClaimAll()}>
                💸 CLAIM ALL FEES OWED
              </button>
            </div>
            {claimAllMsg && <div className="t99-msg" role="status">{claimAllMsg}</div>}
            {watchlist.length === 0 ? (
              <div className="t99-led t99-led-dim">
                NOTHING HERE YET — COINS YOU BUY OR LAUNCH WILL SHOW UP HERE.{" "}
                <button type="button" className="t99-btn" onClick={() => setTab("ticker")}>
                  📈 BROWSE COINS →
                </button>
              </div>
            ) : (
              <table className="t99-ledger">
                <thead>
                  <tr>
                    <th>COIN</th>
                    <th>YOU HOLD</th>
                    <th>PRICE</th>
                    <th>FEES TO COLLECT</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {portfolioRows.map((r) => {
                    const claimable =
                      (r.claimableToken ?? 0n) > 0n || (r.claimableQuote ?? 0n) > 0n;
                    const holdValue =
                      r.balance !== undefined && r.decimals !== undefined
                        ? Number(formatUnits(r.balance, r.decimals))
                        : undefined;
                    return (
                      <tr key={r.entry.token} data-token={r.entry.token} tabIndex={0} onClick={() => openTradeFor(r.entry.token)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openTradeFor(r.entry.token); } if (e.key === "ArrowDown") { e.preventDefault(); (e.currentTarget.nextElementSibling as HTMLElement | null)?.focus(); } if (e.key === "ArrowUp") { e.preventDefault(); (e.currentTarget.previousElementSibling as HTMLElement | null)?.focus(); } if (e.key === "Home") { e.preventDefault(); (e.currentTarget.parentElement?.firstElementChild as HTMLElement | null)?.focus(); } if (e.key === "End") { e.preventDefault(); (e.currentTarget.parentElement?.lastElementChild as HTMLElement | null)?.focus(); } }}>
                        <td>
                          <span className="t99-symcell">${r.entry.symbol}</span>{" "}
                          <span style={{ color: "#8fd0a8" }}>{r.entry.name}</span>
                        </td>
                        <td>
                          {holdValue === undefined ? "—" : formatUnits(r.balance!, r.decimals!)}
                          {holdValue !== undefined && r.priceUsd ? <span style={{ color: "#8fd0a8" }}> ({formatUsd(holdValue * r.priceUsd)})</span> : null}
                        </td>
                        <td>{formatUsd(r.priceUsd)}</td>
                        <td>
                          {claimable
                            ? `${r.claimableQuote !== undefined ? formatUnits(r.claimableQuote, r.entry.symbol === "USDC" ? 6 : 18) : ""} other coin · ${r.claimableToken !== undefined ? formatUnits(r.claimableToken, r.decimals ?? 18) : ""} ${r.entry.symbol}`
                            : "—"}
                        </td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <span className="t99-row">
                            {claimable && (
                              <button type="button" className="t99-btn" disabled={r.claimBusy || !signingReady} onClick={() => void handleClaimFees(r.entry.token)}>
                                CLAIM
                              </button>
                            )}
                            <button type="button" className="t99-btn" aria-label={`Remove ${r.entry.symbol} from your coins`} title="Remove" onClick={() => removeWatch(r.entry.token)}>
                              ✕
                            </button>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <div className="t99-row" style={{ marginTop: 10 }}>
              <input
                className="t99-input t99-grow"
                placeholder="Add any coin address to watch…"
                aria-label="Coin address to watch"
                value={addTokenInput}
                onChange={(e) => setAddTokenInput(e.target.value)}
              />
              <button
                type="button"
                className="t99-btn"
                disabled={!isAddress(addTokenInput.trim())}
                onClick={async () => {
                  const addr = addTokenInput.trim() as Address;
                  const pub = createBasePublicClient(rpcUrl);
                  const meta = await readTokenMeta(pub, addr).catch(() => null);
                  addWatch({ token: addr, symbol: meta?.symbol ?? "?", name: meta?.name ?? shortAddr(addr) });
                  setAddTokenInput("");
                  void refreshPortfolio();
                }}
              >
                ADD
              </button>
            </div>
            <div className="t99-footnote">
              Balances update live from Base. Collectable fees show only for coins your wallet earns from.
            </div>
          </div>
        )}
      </main>

      {confirmLaunch && planResult && (
        <div className="t99-modal-back">
          <div className="t99-modal" role="dialog" aria-modal="true" aria-label="Confirm launch" onKeyDown={trapModalKeys(() => { setConfirmLaunch(false); document.getElementById("launch-confirm-btn")?.focus(); })}>
            <div className="t99-modal-title">⚠ CONFIRM LAUNCH — Trade 99</div>
            <div className="t99-modal-body">
              <div className="t99-real">REAL MONEY: this spends ETH on Base mainnet from your wallet. There is no undo.</div>
              <div className="t99-footnote">This creates the coin through Bankr on Base, using your wallet.</div>
              <dl className="t99-kv">
                <dt>COIN</dt>
                <dd>{form.name} (${form.symbol})</dd>
                <dt>PREDICTED</dt>
                <dd>{planResult.plan.predictedToken}</dd>
                <dt>LAUNCH GROUP</dt>
                <dd>#{planResult.plan.launchpadId.toString()}</dd>
                <dt>PAID IN</dt>
                <dd>{planResult.plan.quote.symbol ?? shortAddr(planResult.plan.quote.address)}</dd>
                <dt>VALUE</dt>
                <dd>{formatUnits(planResult.plan.value, planResult.plan.quote.decimals)} {planResult.plan.quote.symbol ?? ""} (you buy at launch)</dd>
                {parseUnitsSafe(form.devBuy, planResult.plan.quote.decimals) > 0n && (
                  <>
                    <dt>YOU'D HOLD ≈</dt>
                    <dd>{formatUnits(planResult.plan.devBuyOut, 18)} {form.symbol}</dd>
                  </>
                )}
              </dl>
            </div>
            <div className="t99-modal-foot">
              <button type="button" className="t99-btn" autoFocus onClick={() => { setConfirmLaunch(false); document.getElementById("launch-confirm-btn")?.focus(); }}>CANCEL</button>
              <button type="button" className="t99-btn sell big" onClick={() => void handleExecuteLaunch()}>🚀 YES, LAUNCH IT</button>
            </div>
          </div>
        </div>
      )}

      {confirmTrade && facts && quote && inMeta && outMeta && quoteOutHuman && (
        <div className="t99-modal-back">
          <div className="t99-modal" role="dialog" aria-modal="true" aria-label="Confirm trade" onKeyDown={trapModalKeys(() => { setConfirmTrade(false); document.getElementById("trade-confirm-btn")?.focus(); })}>
            <div className="t99-modal-title">⚠ CONFIRM {side.toUpperCase()} — Trade 99</div>
            <div className="t99-modal-body">
              <div className="t99-real">REAL MONEY: this sends a swap transaction on Base mainnet. Memecoin prices can go to zero instantly.</div>
              <div className="t99-footnote">This swaps through Uniswap on Base, using your wallet.</div>
              <dl className="t99-kv">
                <dt>SIDE</dt>
                <dd>{side.toUpperCase()} {facts.tokenMeta.symbol}</dd>
                <dt>PAY</dt>
                <dd>{formatUnits(quote.amountIn, inMeta.decimals)} {inMeta.symbol}{quote.nativeIn ? " (paying with ETH)" : ""}</dd>
                <dt>RECEIVE ≈</dt>
                <dd>{quoteOutHuman} {outMeta.symbol}</dd>
                <dt>AT LEAST</dt>
                <dd>{formatUnits((quote.amountOut * BigInt(10000 - slippageBps)) / 10000n, outMeta.decimals)} {outMeta.symbol}</dd>
              </dl>
            </div>
            <div className="t99-modal-foot">
              <button type="button" className="t99-btn" autoFocus onClick={() => { setConfirmTrade(false); document.getElementById("trade-confirm-btn")?.focus(); }}>CANCEL</button>
              <button type="button" className={side === "buy" ? "t99-btn buy big" : "t99-btn sell big"} onClick={() => void handleExecuteTrade()}>
                YES, {side.toUpperCase()} IT
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function parseUnitsSafe(v: string, decimals: number): bigint {
  try {
    return v.trim() ? parseUnits(v.trim(), decimals) : 0n;
  } catch {
    return 0n;
  }
}
