import { describe, expect, test } from "bun:test";
import { challengeResponse, freshTimestamp, sameServer, verifySignature } from "../src/webhook";
// The demo server's own signing code, as a cross-check (apron-server-cloudflare/src/webhook.ts).
const serverPath = process.env.APRON_SERVER_SRC;

describe("Standard Webhooks spec vectors", () => {
  test("v2a endpoint verification (spec example)", async () => {
    expect(
      await challengeResponse(
        "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w=",
        "ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb",
        "0njH7N3kV5eXPB+/eh+eoA2Ahvz2JgNp0iC/BLOl6yM=",
      ),
    ).toBe("v2a,t0RDFhzk7OtVzgvMsjuXnodSWuby2BVX+zPqw2/ksUk=");
  });
});

describe("signatures", () => {
  test("verifies a call signed with a fresh Ed25519 key, and refuses tampering", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const key = `whpk_${btoa(String.fromCharCode(...raw))}`;
    const body = '{"method":"webhook","params":{}}';
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`wh_abc.msg_1.1700000000.${body}`));
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, digest))));
    const header = `v1,bogus v2a,${sig}`;
    expect(await verifySignature([key], "wh_abc", "msg_1", "1700000000", body, header)).toBe(true);
    expect(await verifySignature([key], "wh_other", "msg_1", "1700000000", body, header)).toBe(false);
    expect(await verifySignature([key], "wh_abc", "msg_1", "1700000000", body + " ", header)).toBe(false);
    expect(await verifySignature([key], "wh_abc", "msg_1", "1700000001", body, header)).toBe(false);
    expect(await verifySignature([], "wh_abc", "msg_1", "1700000000", body, header)).toBe(false);
  });

  test.skipIf(!serverPath)("agrees with the demo server's signer and verification", async () => {
    const server = await import(`${serverPath}/webhook.ts`);
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const signing = await server.importWebhookSigningKey(`whsk_${btoa(String.fromCharCode(...seed))}`);
    const body = '{"method":"webhook","params":{"server":"wss://x/"}}';
    const header = await server.signWebhook([signing], "wh_4f2kQ9xT", "msg_9_x", 1700000000, body);
    expect(await verifySignature([signing.publicText], "wh_4f2kQ9xT", "msg_9_x", "1700000000", body, header)).toBe(true);
    const challenge = server.newChallenge();
    const answer = await challengeResponse(signing.publicText, "wh_4f2kQ9xT", challenge);
    expect(await server.checkVerificationResponse([signing], "wh_4f2kQ9xT", challenge, answer)).toBe(true);
  });
});

describe("helpers", () => {
  test("freshTimestamp", () => {
    const now = 1_700_000_000_000;
    expect(freshTimestamp("1700000000", now)).toBe(true);
    expect(freshTimestamp("1700000299", now)).toBe(true);
    expect(freshTimestamp("1700000301", now)).toBe(false);
    expect(freshTimestamp("abc", now)).toBe(false);
  });
  test("sameServer", () => {
    expect(sameServer("wss://server.apron.chat/", "wss://server.apron.chat")).toBe(true);
    expect(sameServer("wss://server.apron.chat/ws", "wss://server.apron.chat/")).toBe(true);
    expect(sameServer("wss://evil.example/", "wss://server.apron.chat/")).toBe(false);
  });
});
