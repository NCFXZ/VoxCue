import { createHash, randomUUID } from 'node:crypto';
import { telemetryTimestamp, telemetryUuid } from '../../contracts/telemetry';
import { abortable } from '../cancellable';

const ttl = 30 * 86400000;
const proofLookback = 300000;
/** Local UUIDv8 placeholder while the vault is locked. Tickets use random UUIDv4.
 * It is bound to this installation and origin, and never leaves the spool. */
export function deferredOwnerRef(origin: string, install: string, owner: string) {
  const bytes = createHash('sha256').update(JSON.stringify(['telemetry-owner/v1', origin, install, owner])).digest();
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
export const isDeferredOwnerRef = (ref: string) => ref[14] === '8';
interface Ticket {
  id: string;
  userId: string;
  identityProof: string;
  issuedAt: number;
  eventUntil: number;
  deliverUntil: number;
}
export interface TelemetryProofState {
  schemaVersion: 2;
  origin: string;
  installationId: string;
  tickets: Ticket[];
}
export interface TelemetryProofVault {
  read(): Promise<unknown>;
  write(value: TelemetryProofState): Promise<void>;
}
export type TelemetryIdentityProvider = (
  installationId: string,
  userId: string,
  signal: AbortSignal,
) => Promise<unknown>;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
/** HTTPS authenticates the issuer; only the server verifies the HMAC. Validate all local bindings. */
function ticket(
  value: unknown,
  installationId: string,
  userId: string,
  id: string = randomUUID(),
): Ticket {
  if (
    !object(value) ||
    typeof value.identityProof !== 'string' ||
    value.identityProof.length > 1024 ||
    ![value.issuedAt, value.eventUntil, value.deliverUntil].every(telemetryTimestamp)
  )
    throw Error('Invalid proof');
  const { identityProof, issuedAt, eventUntil, deliverUntil } = value as unknown as Ticket;
  const parts = identityProof.split('.');
  if (
    parts.length !== 3 ||
    !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)) ||
    parts[2].length !== 43
  )
    throw Error('Invalid proof');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (
    !object(header) ||
    Object.keys(header).sort().join(',') !== 'alg,typ' ||
    header.alg !== 'HS256' ||
    header.typ !== 'voxcue-telemetry+jwt' ||
    !object(payload) ||
    Object.keys(payload).sort().join(',') !== 'aud,eventUntil,exp,iat,installationId,iss,nbf,sub' ||
    payload.iss !== 'voxcue-account-server' ||
    payload.aud !== 'voxcue:telemetry-attribution:v2' ||
    payload.sub !== userId ||
    !telemetryUuid(userId) ||
    payload.installationId !== installationId ||
    ![payload.iat, payload.nbf, payload.exp].every(Number.isSafeInteger) ||
    payload.iat !== issuedAt / 1000 ||
    payload.nbf !== (payload.iat as number) - 300 ||
    payload.exp !== deliverUntil / 1000 ||
    payload.eventUntil !== eventUntil ||
    eventUntil < issuedAt ||
    eventUntil > issuedAt + ttl ||
    deliverUntil !== eventUntil + ttl
  )
    throw Error('Invalid proof');
  return { id, userId, identityProof, issuedAt, eventUntil, deliverUntil };
}
/** Parse local attribution records without contacting the issuer or requiring live tickets. */
export function storedTelemetryProofs(
  value: unknown,
  origin: string,
  installationId?: string,
): TelemetryProofState {
  if (
    !object(value) ||
    value.schemaVersion !== 2 ||
    value.origin !== origin ||
    !telemetryUuid(value.installationId) ||
    (installationId !== undefined && value.installationId !== installationId) ||
    !Array.isArray(value.tickets) ||
    value.tickets.length > 128
  )
    throw Error('Invalid proof storage');
  const tickets = value.tickets.map((v) => {
    if (!object(v) || !telemetryUuid(v.id) || !telemetryUuid(v.userId))
      throw Error('Invalid proof storage');
    return ticket(v, value.installationId as string, v.userId, v.id);
  });
  if (new Set(tickets.map((t) => t.id)).size !== tickets.length)
    throw Error('Invalid proof storage');
  return { schemaVersion: 2, origin, installationId: value.installationId, tickets };
}
export class TelemetryProofs {
  private tickets: Ticket[] = [];
  private deferredOwners = new Map<string, string>();
  private available = false;
  private loading?: Promise<void>;
  private nextReadAt = 0;
  private readonly lifetime = new AbortController();
  private pending?: { userId: string; work: Promise<void> };
  private controller?: AbortController;
  private writing: Promise<void> = Promise.resolve();
  private pruning = false;
  private retryAt = 0;
  private retryUser?: string;
  private closed = false;
  constructor(
    private options: {
      installationId: string;
      origin: string;
      vault?: TelemetryProofVault;
      provider?: TelemetryIdentityProvider;
      now(): number;
    },
  ) {}
  get readable() { return this.available; }
  private setTickets(tickets: Ticket[]) {
    this.tickets = tickets;
    this.deferredOwners.clear();
    for (const owner of new Set(tickets.map(t => t.userId)))
      this.deferredOwners.set(this.deferredRef(owner), owner);
  }
  deferredRef(owner: string) {
    return deferredOwnerRef(this.options.origin, this.options.installationId, owner);
  }
  load(): Promise<void> {
    if (this.loading) return this.loading;
    const vault = this.options.vault;
    if (!vault || this.available || this.closed || this.options.now() < this.nextReadAt) return Promise.resolve();
    this.loading = (async () => {
      try {
        const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
        const value = await abortable(vault.read(), signal);
        if (this.closed) return;
        this.setTickets(value == null ? [] : storedTelemetryProofs(value, this.options.origin, this.options.installationId).tickets);
        this.available = true;
      } catch {
        // An unavailable vault does not prove that a durable reference is invalid.
        this.nextReadAt = this.options.now() + 60000;
      }
    })().finally(() => { this.loading = undefined; });
    return this.loading;
  }
  private persist(next: Ticket[]) {
    const work = this.writing.then(async () => {
      if (this.closed) return;
      await this.options.vault!.write({
        schemaVersion: 2,
        origin: this.options.origin,
        installationId: this.options.installationId,
        tickets: next,
      });
      this.setTickets(next);
    });
    this.writing = work.catch(() => {});
    return work;
  }
  covers(t: Ticket, at: number) {
    return at >= t.issuedAt - proofLookback && at <= t.eventUntil && this.options.now() < t.deliverUntil;
  }
  canResolveDeferred(ref: string, at: number) {
    return at >= this.options.now() - proofLookback ||
      (!!this.pending && this.deferredRef(this.pending.userId) === ref);
  }
  find(userId: string, at: number) {
    for (let i = this.tickets.length - 1; i >= 0; i--)
      if (this.tickets[i].userId === userId && this.covers(this.tickets[i], at))
        return this.tickets[i];
  }
  proof(ref: string, at: number) {
    const owner = this.deferredOwners.get(ref);
    if (owner) return this.find(owner, at)?.identityProof;
    const t = this.tickets.find((t) => t.id === ref);
    return t && this.covers(t, at) ? t.identityProof : undefined;
  }
  owner(ref: string) {
    return this.deferredOwners.get(ref) ?? this.tickets.find(ticket => ticket.id === ref)?.userId;
  }
  async warm(userId: string, force = false) {
    if (!this.available) await this.load();
    if (!this.available || this.closed || !this.options.provider) return;
    if (!force && this.find(userId, this.options.now() + 60000)) return;
    if (this.pending) {
      const sameUser = this.pending.userId === userId;
      await this.pending.work;
      if (!sameUser && !this.closed) await this.warm(userId, force);
      return;
    }
    if (!force && this.retryUser === userId && this.options.now() < this.retryAt) return;
    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => controller.abort(), 8000);
    timer.unref();
    const work = (async () => {
      try {
        const cancelled = new Promise<never>((_, reject) =>
          controller.signal.addEventListener('abort', () => reject(Error('Aborted')), {
            once: true,
          }),
        );
        const raw = await Promise.race([
          this.options.provider!(this.options.installationId, userId, controller.signal),
          cancelled,
        ]);
        if (this.closed || controller.signal.aborted || !object(raw) || raw.schemaVersion !== 2)
          return;
        const next = ticket(raw, this.options.installationId, userId);
        if (!this.covers(next, this.options.now())) throw Error('Expired proof');
        await this.writing;
        if (this.closed || controller.signal.aborted) return;
        const retained = this.tickets.filter((t) => t.deliverUntil > this.options.now());
        if (retained.length >= 128) throw Error('Proof capacity');
        await this.persist([...retained, next]); // Durable before any normal-queue reference is published.
      } catch {
        /* Attribution is optional; never mutate the cloud session. */
      } finally {
        this.retryUser = userId;
        this.retryAt = this.options.now() + 60000;
        clearTimeout(timer);
        if (this.controller === controller) this.controller = undefined;
      }
    })();
    this.pending = { userId, work };
    try {
      await work;
    } finally {
      if (this.pending?.work === work) this.pending = undefined;
    }
  }
  async reference(userId: string, at: number, currentUserId?: string) {
    if (!this.available) await this.load();
    if (!this.available && this.options.vault) return this.deferredRef(userId);
    // A previous receipt may already be retiring an unreferenced ticket from disk.
    // Choose the new event's reference only after that existing write has settled.
    await this.writing;
    let found = this.find(userId, at);
    if (!found && currentUserId === userId) await this.warm(userId);
    else if (!found && this.pending?.userId === userId) await this.pending.work;
    found = this.find(userId, at);
    return found?.id;
  }
  async prune(references: Set<string>, users: Set<string>) {
    if (!this.available || this.closed || this.pending || this.pruning) return;
    const latest = new Set([...users].map((userId) => this.find(userId, this.options.now())));
    const next = this.tickets.filter(
      (t) => t.deliverUntil > this.options.now() &&
        (references.has(t.id) || references.has(this.deferredRef(t.userId)) || latest.has(t)),
    );
    if (next.length !== this.tickets.length) {
      this.pruning = true;
      try { await this.persist(next); } finally { this.pruning = false; }
    }
  }
  async close() {
    this.closed = true;
    this.lifetime.abort();
    this.controller?.abort();
    await this.writing;
  }
}
