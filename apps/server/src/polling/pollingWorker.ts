import { randomUUID } from 'node:crypto';
import type { FlightDataProvider } from '../adapters/provider/FlightDataProvider.ts';
import type { PgRepository } from '../db/repository.ts';
import type { FlightRef } from '../domain/model.ts';
import { nextPollDelaySeconds } from './cadence.ts';

export interface PollSummary {
  claimed: number;
  polled: number;
  accepted: number;
  enqueued: number;
  terminal: number;
  notFound: number;
}

export interface PollingWorkerOptions {
  workerId?: string;
  /** Lease pushed onto a claimed flight so a concurrent poller skips it / a failed poll retries. */
  leaseSeconds?: number;
  batchLimit?: number;
  intervalMs?: number;
  now?: () => string;
}

/**
 * Turns tracked flights into observations: claim due, non-terminal flights, fetch each from
 * the provider, apply the observation (which enqueues alerts on transitions), and set the next
 * poll time from the adaptive cadence. This is what makes a subscription actually produce
 * alerts. Vendor-agnostic — it drives whatever `FlightDataProvider` is configured.
 */
export class PollingWorker {
  private readonly repo: PgRepository;
  private readonly provider: FlightDataProvider;
  private readonly workerId: string;
  private readonly leaseSeconds: number;
  private readonly batchLimit: number;
  private readonly intervalMs: number;
  private readonly now: () => string;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(repo: PgRepository, provider: FlightDataProvider, opts: PollingWorkerOptions = {}) {
    this.repo = repo;
    this.provider = provider;
    this.workerId = opts.workerId ?? `poller-${randomUUID()}`;
    this.leaseSeconds = opts.leaseSeconds ?? 30;
    this.batchLimit = opts.batchLimit ?? 50;
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  async tick(): Promise<PollSummary> {
    const now = this.now();
    const nowMs = Date.parse(now);
    const summary: PollSummary = { claimed: 0, polled: 0, accepted: 0, enqueued: 0, terminal: 0, notFound: 0 };
    const flights = await this.repo.claimFlightsToPoll(now, { leaseSeconds: this.leaseSeconds, limit: this.batchLimit });
    summary.claimed = flights.length;

    for (const f of flights) {
      const ref: FlightRef = {
        flightNumber: f.flightIata,
        departureAirport: f.depAirport,
        date: f.flightLocalDate,
        ...(f.providerRef !== null ? { providerRef: f.providerRef } : {}),
      };
      const snapshot = await this.provider.fetch(ref);
      if (snapshot === null) {
        summary.notFound += 1;
        continue; // leave the lease; retried next window
      }
      summary.polled += 1;
      const result = await this.repo.applyObservationTx(snapshot);
      if (result.accepted) summary.accepted += 1;
      summary.enqueued += result.enqueued;

      // A terminal observation has already stamped terminal_at (excluded from future claims);
      // otherwise schedule the next poll from the adaptive cadence.
      const delaySec = nextPollDelaySeconds(snapshot, nowMs);
      if (delaySec === null) {
        summary.terminal += 1;
      } else {
        const next = new Date(nowMs + delaySec * 1000).toISOString();
        await this.repo.setNextPoll(f.id, next);
      }
    }
    return summary;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      if (!this.running) return;
      this.inFlight = this.tick()
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.inFlight = null;
          if (this.running) this.timer = setTimeout(loop, this.intervalMs);
        });
    };
    this.timer = setTimeout(loop, this.intervalMs);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) await this.inFlight;
  }

  get id(): string {
    return this.workerId;
  }
}
