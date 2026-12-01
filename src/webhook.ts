// Receiving Apron webhook calls (protocol §4.9.4): Standard Webhooks with the
// asymmetric scheme v2a (Ed25519 over the SHA-256 of
// `endpoint_id.msg_id.timestamp.body`) and its endpoint verification extension.

const encoder = new TextEncoder();

export const MAX_CLOCK_SKEW_SECONDS = 5 * 60;

export function base64Decode(text: string): Uint8Array | null {
  try {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The raw 32 bytes of a `whpk_` key, or null. */
export function parsePublicKey(text: string): Uint8Array | null {
  if (!text.startsWith("whpk_")) return null;
  const raw = base64Decode(text.slice(5));
  return raw?.length === 32 ? raw : null;
}

async function hmac(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, message));
}

/**
 * Whether `header` (`webhook-signature`: space-separated `v2a,<base64>`) holds a
 * signature by one of `keys` (`whpk_`) over this call.
 */
export async function verifySignature(
  keys: readonly string[],
  endpointId: string,
  msgId: string,
  timestamp: string,
  body: string,
  header: string,
): Promise<boolean> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`${endpointId}.${msgId}.${timestamp}.${body}`));
  const publicKeys = keys.map(parsePublicKey).filter((k): k is Uint8Array => !!k);
  for (const entry of header.split(" ")) {
    const [version, encoded] = entry.split(",", 2);
    if (version !== "v2a" || !encoded) continue;
    const signature = base64Decode(encoded);
    if (signature?.length !== 64) continue;
    for (const raw of publicKeys) {
      try {
        const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
        if (await crypto.subtle.verify("Ed25519", key, signature, digest)) return true;
      } catch {}
    }
  }
  return false;
}

/**
 * The `webhook-challenge-response` for an endpoint verification: `v2a,` and
 * base64(HMAC-SHA256(HMAC-SHA256(publicKey + "." + endpointId, "wev-v1"), challenge)).
 */
export async function challengeResponse(publicKey: string, endpointId: string, challenge: string): Promise<string | null> {
  const raw = parsePublicKey(publicKey);
  if (!raw) return null;
  const id = encoder.encode(`.${endpointId}`);
  const endpointKey = new Uint8Array(raw.length + id.length);
  endpointKey.set(raw);
  endpointKey.set(id, raw.length);
  const verificationKey = await hmac(endpointKey, encoder.encode("wev-v1"));
  return `v2a,${base64Encode(await hmac(verificationKey, encoder.encode(challenge)))}`;
}

/** Whether a `webhook-timestamp` is within MAX_CLOCK_SKEW_SECONDS of `nowMs`. */
export function freshTimestamp(timestamp: string, nowMs = Date.now()): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  return Math.abs(Number(timestamp) - nowMs / 1000) <= MAX_CLOCK_SKEW_SECONDS;
}

/** Normalized server address, for comparing a call's `server` with ours. */
export function sameServer(a: string, b: string): boolean {
  const norm = (s: string) => {
    try {
      const u = new URL(s);
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/ws\/?$/, "/").replace(/\/?$/, "/")}`;
    } catch {
      return s;
    }
  };
  return norm(a) === norm(b);
}
