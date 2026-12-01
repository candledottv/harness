// Cryptographic WebAuthn assertion verification for card approvals bound to canonical cardHash + cardId.
// Supports both external verifiers (e.g. an internal API hook) and an in-process cryptographic verifier
// backed by registered Passkey public keys (ECDSA P-256 and Ed25519).
import { createHash, createPublicKey, type KeyObject, randomBytes, timingSafeEqual, verify } from "node:crypto"

export interface WebAuthnAssertion {
  challengeId: string
  credentialId: string
  /** Base64url-encoded authenticatorData bytes (>= 37 bytes). */
  authenticatorData: string
  /** Base64url-encoded UTF-8 clientDataJSON bytes. */
  clientDataJSON: string
  /** Base64url-encoded signature bytes (DER for P-256, raw 64 bytes for Ed25519). */
  signature: string
}

export interface WebAuthnVerifyInput {
  cardId: string
  cardHash: string
  viewClientId: string
  card: {
    cardId: string
    cardHash: string
    kind: string
    tool: string
    wallet: string
    agent: string
    display: { newAddress?: string; title: string; headline?: string }
  }
  assertion: WebAuthnAssertion
}

export type WebAuthnVerifyResult =
  | { ok: true; credentialId: string }
  | { ok: false; code: string; message: string }

export type WebAuthnVerifier = (input: WebAuthnVerifyInput) => Promise<WebAuthnVerifyResult> | WebAuthnVerifyResult

/** Parses and validates the wire shape of a `webauthn` assertion parameter. */
export function parseWebAuthnAssertion(raw: unknown): WebAuthnAssertion | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined)
  const challengeId = str(r.challengeId, 128)
  const credentialId = str(r.credentialId, 256)
  const authenticatorData = str(r.authenticatorData, 4096)
  const clientDataJSON = str(r.clientDataJSON, 4096)
  const signature = str(r.signature, 4096)
  if (!challengeId || !credentialId || !authenticatorData || !clientDataJSON || !signature) return undefined
  return { challengeId, credentialId, authenticatorData, clientDataJSON, signature }
}

/**
 * Canonical WebAuthn challenge bound to a specific card's SHA-256 cardHash, cardId, and single-use nonce:
 *   SHA256("candle:approve:v1:" || cardHash || ":" || cardId || ":" || nonce)
 */
export function computeApprovalChallenge(cardHash: string, cardId: string, nonce: string): Buffer {
  return createHash("sha256").update(`candle:approve:v1:${cardHash}:${cardId}:${nonce}`, "utf8").digest()
}

export interface RegisteredPasskey {
  credentialId: string
  /** Public key in SPKI PEM, DER Buffer, or KeyObject format (ECDSA P-256 or Ed25519). */
  publicKey: string | Buffer | KeyObject
  algorithm: "ES256" | "EdDSA"
  signCount: number
}

export interface IssuedChallenge {
  challengeId: string
  cardId: string
  cardHash: string
  nonce: string
  /** Base64url-encoded 32-byte challenge expected in clientDataJSON.challenge. */
  challenge: string
  expiresAt: number
}

const FLAG_UP = 0x01
const FLAG_UV = 0x04

function safeEqualBuf(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * In-process cryptographic WebAuthn passkey verifier for card approvals.
 * Enforces single-use challenges bound to canonical cardHash + cardId, origin & rpIdHash matching,
 * User Present (UP=1) + User Verified (UV=1) flags, ECDSA P-256 / Ed25519 signature verification,
 * and monotonic signCount replay defense.
 */
export class PasskeyApprovalVerifier {
  private readonly credentials = new Map<string, { publicKey: KeyObject; algorithm: "ES256" | "EdDSA"; signCount: number }>()
  private readonly challenges = new Map<string, IssuedChallenge & { consumed: boolean }>()
  private readonly expectedRpIdHash: Buffer
  private readonly expectedOrigin: string
  private readonly now: () => number

  constructor(opts: { rpId: string; origin: string; now?: () => number; credentials?: readonly RegisteredPasskey[] }) {
    this.expectedRpIdHash = createHash("sha256").update(opts.rpId, "utf8").digest()
    this.expectedOrigin = opts.origin
    this.now = opts.now ?? Date.now
    for (const cred of opts.credentials ?? []) this.registerCredential(cred)
  }

  registerCredential(cred: RegisteredPasskey): void {
    const key = typeof cred.publicKey === "string" || Buffer.isBuffer(cred.publicKey) ? createPublicKey(cred.publicKey) : cred.publicKey
    this.credentials.set(cred.credentialId, { publicKey: key, algorithm: cred.algorithm, signCount: cred.signCount })
  }

  /** Issues a single-use challenge bound to cardHash + cardId, capped at 60s. */
  issueChallenge(input: { cardId: string; cardHash: string; expiresAt?: number }): IssuedChallenge {
    const now = this.now()
    const challengeId = `wac_${randomBytes(12).toString("base64url")}`
    const nonce = randomBytes(16).toString("base64url")
    const challenge = computeApprovalChallenge(input.cardHash, input.cardId, nonce).toString("base64url")
    const maxExpiry = now + 60_000
    const expiresAt = input.expiresAt !== undefined ? Math.min(input.expiresAt, maxExpiry) : maxExpiry
    const record: IssuedChallenge & { consumed: boolean } = {
      challengeId,
      cardId: input.cardId,
      cardHash: input.cardHash,
      nonce,
      challenge,
      expiresAt,
      consumed: false,
    }
    this.challenges.set(challengeId, record)
    return { challengeId, cardId: input.cardId, cardHash: input.cardHash, nonce, challenge, expiresAt }
  }

  /** Verifies a WebAuthn assertion against the authoritative cardHash + cardId. Always fails closed. */
  verify(input: WebAuthnVerifyInput): WebAuthnVerifyResult {
    const { assertion, cardId, cardHash } = input
    const challengeRecord = this.challenges.get(assertion.challengeId)
    if (!challengeRecord) {
      return { ok: false, code: "WEBAUTHN_CHALLENGE_UNKNOWN", message: "The WebAuthn challenge is unknown or expired. Nothing was approved." }
    }
    if (challengeRecord.consumed) {
      return { ok: false, code: "WEBAUTHN_CHALLENGE_REUSED", message: "This WebAuthn challenge was already consumed. Nothing was approved." }
    }
    // Atomically consume single-use challenge before cryptographic checks so a failed attempt cannot be replayed.
    challengeRecord.consumed = true

    if (this.now() > challengeRecord.expiresAt) {
      return { ok: false, code: "WEBAUTHN_CHALLENGE_EXPIRED", message: "The WebAuthn challenge expired. Nothing was approved." }
    }
    if (challengeRecord.cardId !== cardId || challengeRecord.cardHash !== cardHash) {
      return { ok: false, code: "WEBAUTHN_CHALLENGE_MISMATCH", message: "The WebAuthn challenge does not match this card. Nothing was approved." }
    }

    const cred = this.credentials.get(assertion.credentialId)
    if (!cred) {
      return { ok: false, code: "WEBAUTHN_CREDENTIAL_UNKNOWN", message: "Unrecognized WebAuthn passkey credential. Nothing was approved." }
    }

    let clientDataBuf: Buffer
    let clientData: { type?: unknown; challenge?: unknown; origin?: unknown }
    try {
      clientDataBuf = Buffer.from(assertion.clientDataJSON, "base64url")
      clientData = JSON.parse(clientDataBuf.toString("utf8")) as { type?: unknown; challenge?: unknown; origin?: unknown }
    } catch {
      return { ok: false, code: "WEBAUTHN_INVALID_CLIENT_DATA", message: "Malformed WebAuthn clientDataJSON. Nothing was approved." }
    }

    if (clientData.type !== "webauthn.get") {
      return { ok: false, code: "WEBAUTHN_INVALID_TYPE", message: "WebAuthn assertion type must be webauthn.get. Nothing was approved." }
    }
    if (clientData.origin !== this.expectedOrigin) {
      return { ok: false, code: "WEBAUTHN_ORIGIN_MISMATCH", message: "WebAuthn assertion origin mismatch. Nothing was approved." }
    }

    const expectedChallenge = computeApprovalChallenge(cardHash, cardId, challengeRecord.nonce)
    const gotChallenge = typeof clientData.challenge === "string" ? Buffer.from(clientData.challenge, "base64url") : Buffer.alloc(0)
    if (!safeEqualBuf(gotChallenge, expectedChallenge)) {
      return { ok: false, code: "WEBAUTHN_CHALLENGE_MISMATCH", message: "WebAuthn challenge is not bound to this card hash. Nothing was approved." }
    }

    const authData = Buffer.from(assertion.authenticatorData, "base64url")
    if (authData.length < 37) {
      return { ok: false, code: "WEBAUTHN_INVALID_AUTH_DATA", message: "Truncated WebAuthn authenticatorData. Nothing was approved." }
    }
    const rpIdHash = authData.subarray(0, 32)
    if (!safeEqualBuf(rpIdHash, this.expectedRpIdHash)) {
      return { ok: false, code: "WEBAUTHN_ORIGIN_MISMATCH", message: "WebAuthn rpIdHash mismatch. Nothing was approved." }
    }

    const flags = authData[32]!
    if ((flags & FLAG_UP) === 0) {
      return { ok: false, code: "WEBAUTHN_UP_REQUIRED", message: "WebAuthn user presence (UP) flag is required. Nothing was approved." }
    }
    if ((flags & FLAG_UV) === 0) {
      return { ok: false, code: "WEBAUTHN_UV_REQUIRED", message: "WebAuthn user verification (UV) is required for trade approvals. Nothing was approved." }
    }

    const signCount = authData.readUInt32BE(33)
    // Monotonic signCount check when authenticators report non-zero counters.
    if ((signCount > 0 || cred.signCount > 0) && signCount <= cred.signCount) {
      return { ok: false, code: "WEBAUTHN_SIGN_COUNT_REPLAY", message: "WebAuthn authenticator signCount did not advance. Nothing was approved." }
    }

    const clientDataHash = createHash("sha256").update(clientDataBuf).digest()
    const signedPayload = Buffer.concat([authData, clientDataHash])
    const sigBuf = Buffer.from(assertion.signature, "base64url")

    let validSig = false
    try {
      validSig = cred.algorithm === "EdDSA" ? verify(null, signedPayload, cred.publicKey, sigBuf) : verify("sha256", signedPayload, cred.publicKey, sigBuf)
    } catch {
      validSig = false
    }
    if (!validSig) {
      return { ok: false, code: "WEBAUTHN_INVALID_SIGNATURE", message: "WebAuthn signature verification failed. Nothing was approved." }
    }

    if (signCount > cred.signCount) cred.signCount = signCount
    return { ok: true, credentialId: assertion.credentialId }
  }

  /** Returns a bound WebAuthnVerifier function for CardBook / CoreServer. */
  asVerifier(): WebAuthnVerifier {
    return (input) => this.verify(input)
  }
}
