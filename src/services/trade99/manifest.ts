import * as fee from "filecoin-encryption-envelope";
import { IbeCiphertext, VetKey } from "@icp-sdk/vetkeys";
import type { HavenOsBridgeClient } from "../../lib/osBridge";

/**
 * A HavenTrade 99 "mint file": the JSON a token-gated Arkiv entity (or a dropped
 * FEE-encrypted `.fee` file) decrypts to. Decryption happens here with a VetKD
 * epoch key obtained from the Haven OS bridge (`haven_unlockGate`) — the same
 * keyring the desktop kernel uses, so one EIP-712 signature per gate per epoch
 * unlocks mint files in every Haven app.
 */
export interface MintManifest {
  name: string;
  symbol: string;
  metadataUri?: string;
  quote?: string;
  launchpadId?: string;
  startFdv?: string;
  devBuy?: string;
  curve?: string;
  feeBuyPercent?: string;
  feeSellPercent?: string;
  supply?: string;
  description?: string;
  image?: string;
}

/** Minimal Arkiv entity shape this app consumes (bridge `haven_getEntities`). */
export interface MintEntity {
  key: string;
  title: string;
  grp: string;
  gateKey: string;
  gateJson?: string;
  sealedTextB64?: string;
  clearText?: string;
  gate?: {
    type: number;
    chainId: number;
    chainVariant: string;
    tokenAddress: string;
    threshold: string;
    epoch?: number;
  };
}

const SYMBOL_RE = /^[A-Za-z0-9$_-]{1,20}$/;

export function parseMintManifest(text: string): MintManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Mint file is not valid JSON after decryption.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Mint file must be a JSON object.");
  }
  const m = raw as Record<string, unknown>;
  const str = (k: string): string | undefined => {
    const v = m[k];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  const name = str("name") ?? "";
  const symbol = (str("symbol") ?? "").toUpperCase();
  if (!name || name.length > 100) throw new Error("Mint file needs a token name (1–100 chars).");
  if (!SYMBOL_RE.test(symbol)) throw new Error("Mint file needs a symbol (1–20 chars: A–Z 0–9 $ _ -).");
  return {
    name,
    symbol,
    metadataUri: str("metadataUri") ?? str("metadata_uri"),
    quote: str("quote"),
    launchpadId: str("launchpadId") ?? str("launchpad_id"),
    startFdv: str("startFdv") ?? str("start_fdv"),
    devBuy: str("devBuy") ?? str("dev_buy"),
    curve: str("curve"),
    feeBuyPercent: str("feeBuyPercent") ?? str("fee_buy_percent"),
    feeSellPercent: str("feeSellPercent") ?? str("fee_sell_percent"),
    supply: str("supply"),
    description: str("description"),
    image: str("image"),
  };
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** FRC-0120 COSE envelope sniff (same check as the Haven OS kernel). */
export function isFeeEnvelope(data: Uint8Array): boolean {
  if (data.length < 2) return false;
  return (data[0] === 0xd8 && data[1] === 0x60) || data[0] === 0xd0;
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function decryptFileFee(sealed: Uint8Array, kek: Uint8Array): Promise<Uint8Array> {
  if (kek.length !== fee.constants.KEY_SIZE) {
    throw new Error(`AES key must be ${fee.constants.KEY_SIZE} bytes, got ${kek.length}`);
  }
  if (!isFeeEnvelope(sealed)) {
    throw new Error("payload is not a FEE (FRC-0120) COSE envelope");
  }
  const unwrapper = await fee.recipients.createA256KWUnwrapper([{ kek }]);
  return collectStream(streamFromBytes(sealed).pipeThrough(fee.decryptWith(unwrapper)));
}

/** Unwraps a gate's per-file AES key from its `gateJson` with a VetKD epoch key. */
export function unwrapAesKeyFromGateJson(gateJson: string, vetKey: VetKey): Uint8Array {
  const parsed = JSON.parse(gateJson) as { encryptedAesKey?: string };
  if (!parsed.encryptedAesKey) throw new Error("Gate JSON missing encryptedAesKey");
  const ibeCt = IbeCiphertext.deserialize(base64ToBytes(parsed.encryptedAesKey));
  return ibeCt.decrypt(vetKey);
}

function decodeManifestBytes(bytes: Uint8Array): MintManifest {
  // Fairhaven-style zero padding + possible {t:"…"} text framing, as in the kernel.
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const decoded = new TextDecoder().decode(bytes.slice(0, end));
  try {
    const obj = JSON.parse(decoded) as { t?: string };
    if (typeof obj.t === "string") return parseMintManifest(obj.t);
  } catch {
    // plain JSON
  }
  return parseMintManifest(decoded);
}

/**
 * Unlocks an entity's gate through the Haven OS bridge and returns the VetKD
 * key. Throws when running standalone without a bridge (no host keyring).
 */
export async function unlockEntityVetKey(
  bridge: HavenOsBridgeClient | null,
  entity: MintEntity,
): Promise<VetKey> {
  if (!entity.gate) throw new Error("This entity has no gate to unlock.");
  if (!bridge) {
    throw new Error("Unlocking locked files needs the desktop — open Trade inside Desktop 98, or paste the coin details instead.");
  }
  const res = await bridge.unlockGate({
    tokenAddress: entity.gate.tokenAddress,
    threshold: entity.gate.threshold,
    chainId: entity.gate.chainId,
    chainVariant: entity.gate.chainVariant,
    epoch: entity.gate.epoch,
  });
  if (!res.vetKeyBase64) throw new Error("The desktop did not return an unlock key for this folder.");
  return VetKey.deserialize(base64ToBytes(res.vetKeyBase64));
}

/** Decrypts an Arkiv entity's sealed manifest text with an unlocked VetKD key. */
export async function decryptEntityManifest(entity: MintEntity, vetKey: VetKey): Promise<MintManifest> {
  if (entity.clearText) return parseMintManifest(entity.clearText.trim().replace(/\0+$/, ""));
  if (!entity.sealedTextB64 || !entity.gateJson) {
    throw new Error("Entity has no sealed text or gate JSON to decrypt.");
  }
  const aesKey = unwrapAesKeyFromGateJson(entity.gateJson, vetKey);
  const plain = await decryptFileFee(base64ToBytes(entity.sealedTextB64), aesKey);
  return decodeManifestBytes(plain);
}

/**
 * Decrypts a dropped FEE (FRC-0120) token file using a donor entity's gateJson
 * (same unwrap as entity decryption). Plain JSON drops need no gate.
 */
export async function decryptTokenFile(
  bytes: Uint8Array,
  gateJson: string,
  vetKey: VetKey,
): Promise<MintManifest> {
  if (!isFeeEnvelope(bytes)) {
    return parseMintManifest(new TextDecoder().decode(bytes));
  }
  const aesKey = unwrapAesKeyFromGateJson(gateJson, vetKey);
  const plain = await decryptFileFee(bytes, aesKey);
  return decodeManifestBytes(plain);
}
