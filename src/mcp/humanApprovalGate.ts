/**
 * Server-Side Cryptographic Human-Approval Gate for Irreversible Physical OT Actions.
 *
 * Security Invariants (IEC 62443 / IEC 61508):
 * - AI agents can ONLY propose a physical action (receiving a pending challengeId + payloadSha256).
 * - Only an out-of-band human operator (via authenticated local HTTP endpoint / CLI) can mint
 *   the HMAC-SHA256 approval token. Never expose approveChallengeAsHuman() as an MCP tool!
 * - Tokens are cryptographically bound to: challengeId + actionType + targetHost + payloadSha256 + expiresAt.
 * - Tokens are strictly single-use (consumed atomically on first valid verification) and time-bounded.
 * - Signing key lives strictly in server process.env.HAIWELL_APPROVAL_SECRET with a CSPRNG
 *   in-memory fallback (never hardcoded, never written to disk, never exposed to MCP callers).
 */

import crypto from 'node:crypto';
import type { HumanApprovalChallenge, PhysicalActionType } from './types';

export interface ProposePhysicalActionInput {
  actionType: PhysicalActionType;
  projectId: string;
  targetHost: string;
  summary: string;
  payload: unknown;
  ttlSeconds?: number;
}

export interface ApprovalTokenVerificationResult {
  valid: boolean;
  reason?: string;
  challenge?: HumanApprovalChallenge;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computePayloadSha256(payload: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

const MAX_LEDGER_ENTRIES = 500;
const DEFAULT_TTL_SEC = 300;
const MIN_TTL_SEC = 30;
const MAX_TTL_SEC = 1800;

export class HumanApprovalGate {
  private readonly signingKey: Buffer;
  private readonly challenges = new Map<string, HumanApprovalChallenge>();
  private readonly tokenDigests = new Map<string, string>();

  constructor(secretOverride?: string) {
    const envSecret = (secretOverride ?? process.env.HAIWELL_APPROVAL_SECRET ?? '').trim();
    this.signingKey = envSecret.length >= 16
      ? crypto.createHash('sha256').update(envSecret, 'utf8').digest()
      : crypto.randomBytes(32);
  }

  private signRecord(challenge: HumanApprovalChallenge): string {
    const signingInput = [
      'HW_OT_APPROVAL_V1',
      challenge.challengeId,
      challenge.actionType,
      challenge.projectId,
      challenge.targetHost.toLowerCase(),
      challenge.payloadSha256,
      challenge.expiresAt,
    ].join('|');
    const mac = crypto.createHmac('sha256', this.signingKey).update(signingInput, 'utf8').digest('hex');
    return `hwap_${challenge.challengeId}_${mac}`;
  }

  private refreshExpiry(challenge: HumanApprovalChallenge, nowMs = Date.now()): HumanApprovalChallenge {
    if (
      (challenge.status === 'PENDING' || challenge.status === 'APPROVED') &&
      Date.parse(challenge.expiresAt) <= nowMs
    ) {
      challenge.status = 'EXPIRED';
    }
    return challenge;
  }

  private pruneOld(): void {
    if (this.challenges.size <= MAX_LEDGER_ENTRIES) return;
    const keys = [...this.challenges.keys()];
    const excess = this.challenges.size - MAX_LEDGER_ENTRIES;
    for (let i = 0; i < excess; i++) {
      this.challenges.delete(keys[i]);
      this.tokenDigests.delete(keys[i]);
    }
  }

  /**
   * Agent-callable phase 1: propose a physical-world action.
   * Returns a PENDING challenge with cryptographic payload digest and human review instructions.
   */
  proposeAction(input: ProposePhysicalActionInput, nowMs = Date.now()): HumanApprovalChallenge {
    const ttlSec = Math.max(MIN_TTL_SEC, Math.min(MAX_TTL_SEC, Math.trunc(input.ttlSeconds ?? DEFAULT_TTL_SEC)));
    const challengeId = `chg_${nowMs.toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const payloadSha256 = computePayloadSha256(input.payload);
    const previewRaw =
      input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
        ? (input.payload as Record<string, unknown>)
        : { payload: input.payload };

    const challenge: HumanApprovalChallenge = {
      challengeId,
      actionType: input.actionType,
      projectId: input.projectId,
      targetHost: input.targetHost.trim(),
      summary: input.summary.trim().slice(0, 400),
      payloadSha256,
      payloadPreview: previewRaw,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      status: 'PENDING',
    };
    this.challenges.set(challengeId, challenge);
    this.pruneOld();
    return { ...challenge };
  }

  /**
   * Out-of-band human-only phase 2: engineer reviews payloadSha256 + summary and approves.
   * Returns the single-use HMAC-signed token scoped strictly to this challenge.
   */
  approveChallengeAsHuman(
    challengeId: string,
    operatorName: string,
    expectedPayloadSha256?: string,
    nowMs = Date.now()
  ): { challenge: HumanApprovalChallenge; approvalToken: string } {
    const cleanOp = operatorName.trim();
    if (cleanOp.length < 2) {
      throw new Error('INVALID_OPERATOR: A non-empty human operator identifier is required.');
    }
    const challenge = this.challenges.get(challengeId);
    if (!challenge) {
      throw new Error(`CHALLENGE_NOT_FOUND: No pending approval challenge "${challengeId}".`);
    }
    this.refreshExpiry(challenge, nowMs);
    if (challenge.status !== 'PENDING') {
      throw new Error(`CHALLENGE_NOT_PENDING: Challenge "${challengeId}" is in status "${challenge.status}".`);
    }
    if (expectedPayloadSha256 && expectedPayloadSha256.trim().toLowerCase() !== challenge.payloadSha256.toLowerCase()) {
      throw new Error(
        `PAYLOAD_DIGEST_MISMATCH: Expected payloadSha256 "${expectedPayloadSha256}" does not match challenge digest "${challenge.payloadSha256}".`
      );
    }

    const token = this.signRecord(challenge);
    const tokenDigest = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
    challenge.status = 'APPROVED';
    challenge.approvedBy = cleanOp;
    challenge.approvedAt = new Date(nowMs).toISOString();
    this.tokenDigests.set(challengeId, tokenDigest);
    return { challenge: { ...challenge }, approvalToken: token };
  }

  rejectChallengeAsHuman(
    challengeId: string,
    operatorName: string,
    reason?: string,
    nowMs = Date.now()
  ): HumanApprovalChallenge {
    const challenge = this.challenges.get(challengeId);
    if (!challenge) {
      throw new Error(`CHALLENGE_NOT_FOUND: No approval challenge "${challengeId}".`);
    }
    this.refreshExpiry(challenge, nowMs);
    if (challenge.status !== 'PENDING' && challenge.status !== 'APPROVED') {
      throw new Error(`CHALLENGE_IMMUTABLE: Challenge "${challengeId}" is already "${challenge.status}".`);
    }
    challenge.status = 'REJECTED';
    challenge.rejectedBy = operatorName.trim() || 'operator';
    challenge.rejectedAt = new Date(nowMs).toISOString();
    challenge.rejectionReason = reason?.trim() || 'Rejected by commissioning engineer';
    this.tokenDigests.delete(challengeId);
    return { ...challenge };
  }

  /**
   * Server-side phase 3 verification right before executing the physical action.
   * Atomically consumes the token so it can never be replayed.
   */
  verifyAndConsumeToken(params: {
    approvalToken: string;
    actionType: PhysicalActionType;
    projectId: string;
    targetHost: string;
    payload: unknown;
    nowMs?: number;
  }): ApprovalTokenVerificationResult {
    const nowMs = params.nowMs ?? Date.now();
    const rawToken = (params.approvalToken ?? '').trim();
    const match = /^hwap_(chg_[a-z0-9_]+)_([0-9a-f]{64})$/.exec(rawToken);
    if (!match) {
      return { valid: false, reason: 'MALFORMED_APPROVAL_TOKEN: Token format is invalid.' };
    }
    const challengeId = match[1];
    const challenge = this.challenges.get(challengeId);
    if (!challenge) {
      return { valid: false, reason: `UNKNOWN_CHALLENGE: Approval challenge "${challengeId}" not found.` };
    }
    this.refreshExpiry(challenge, nowMs);

    if (challenge.status === 'CONSUMED') {
      return { valid: false, reason: 'TOKEN_ALREADY_CONSUMED: Single-use approval token has already been used.' };
    }
    if (challenge.status === 'EXPIRED') {
      return { valid: false, reason: 'TOKEN_EXPIRED: Approval token exceeded its TTL window.' };
    }
    if (challenge.status === 'REJECTED') {
      return { valid: false, reason: 'CHALLENGE_REJECTED: This action was rejected by the operator.' };
    }
    if (challenge.status !== 'APPROVED') {
      return { valid: false, reason: `CHALLENGE_NOT_APPROVED: Challenge status is "${challenge.status}".` };
    }

    if (challenge.actionType !== params.actionType) {
      return {
        valid: false,
        reason: `ACTION_TYPE_MISMATCH: Token is scoped to "${challenge.actionType}", not "${params.actionType}".`,
      };
    }
    if (challenge.projectId !== params.projectId) {
      return {
        valid: false,
        reason: `PROJECT_MISMATCH: Token is scoped to project "${challenge.projectId}", not "${params.projectId}".`,
      };
    }
    if (challenge.targetHost.toLowerCase() !== params.targetHost.trim().toLowerCase()) {
      return {
        valid: false,
        reason: `TARGET_HOST_MISMATCH: Token is scoped to "${challenge.targetHost}", not "${params.targetHost}".`,
      };
    }

    const actualPayloadSha256 = computePayloadSha256(params.payload);
    if (actualPayloadSha256 !== challenge.payloadSha256) {
      return {
        valid: false,
        reason: `PAYLOAD_TAMPERED_OR_MISMATCHED: Request payload digest (${actualPayloadSha256.slice(0, 12)}…) does not match approved digest (${challenge.payloadSha256.slice(0, 12)}…).`,
      };
    }

    const expectedToken = this.signRecord(challenge);
    const providedBuf = Buffer.from(rawToken, 'utf8');
    const expectedBuf = Buffer.from(expectedToken, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return { valid: false, reason: 'INVALID_SIGNATURE: Cryptographic HMAC verification failed.' };
    }

    const storedDigest = this.tokenDigests.get(challengeId);
    const actualDigest = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    if (!storedDigest || storedDigest !== actualDigest) {
      return { valid: false, reason: 'TOKEN_REVOKED: Approval token is no longer active.' };
    }

    // Consume atomically (single-use guarantee)
    challenge.status = 'CONSUMED';
    challenge.consumedAt = new Date(nowMs).toISOString();
    this.tokenDigests.delete(challengeId);
    return { valid: true, challenge: { ...challenge } };
  }

  getChallenge(challengeId: string, nowMs = Date.now()): HumanApprovalChallenge | null {
    const c = this.challenges.get(challengeId);
    if (!c) return null;
    this.refreshExpiry(c, nowMs);
    return { ...c };
  }

  listChallenges(filter?: { status?: HumanApprovalChallenge['status']; projectId?: string }, nowMs = Date.now()): HumanApprovalChallenge[] {
    const out: HumanApprovalChallenge[] = [];
    for (const c of this.challenges.values()) {
      this.refreshExpiry(c, nowMs);
      if (filter?.status && c.status !== filter.status) continue;
      if (filter?.projectId && c.projectId !== filter.projectId) continue;
      out.push({ ...c });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

export const defaultHumanApprovalGate = new HumanApprovalGate();
