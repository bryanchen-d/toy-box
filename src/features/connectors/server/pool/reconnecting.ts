// The lifecycle every node's link shares, whatever its connection is: one connection held at a
// time, reconnected with backoff when it drops, a status that turns unreachable after a while out
// of reach, and whoever waits for the connected client. Each kind of node supplies `hold`, which
// opens one connection, hands its client over once it's ready, and returns or throws when it ends.

import { backoffDelay, RECONNECT_BACKOFF, type ConnectorStatus } from "../../model";

export type HoldConnection<Client> = (
  signal: AbortSignal,
  /** Hands over the connected client; the link is connected from then until the hold ends. */
  connected: (client: Client) => void,
) => Promise<void>;

export const LINK_TIMING = {
  /** Out of reach this long, a node needs someone to restore it rather than another retry. */
  unreachableAfterMs: 15 * 60_000,
  reconnectBackoff: RECONNECT_BACKOFF,
};

export class ReconnectingLink<Client> {
  readonly #hold: HoldConnection<Client>;
  readonly #onChange: () => void;
  readonly #now: () => Date;
  readonly #timing: typeof LINK_TIMING;
  readonly #abort = new AbortController();
  #status: ConnectorStatus;
  #client: Client | undefined;
  readonly #waiting = new Set<(client: Client | undefined) => void>();
  readonly #connectedListeners = new Set<(client: Client) => void>();
  #failures = 0;
  #running: Promise<void> | undefined;
  #unreachableTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    hold: HoldConnection<Client>,
    options: {
      onChange: () => void;
      now?: () => Date;
      timing?: Partial<typeof LINK_TIMING>;
    },
  ) {
    this.#hold = hold;
    this.#onChange = options.onChange;
    this.#now = options.now ?? (() => new Date());
    this.#timing = { ...LINK_TIMING, ...options.timing };
    this.#status = { state: "connecting", since: this.#now().toISOString() };
  }

  get status(): ConnectorStatus {
    return this.#status;
  }

  /** The connected client, or undefined while the node is out of reach. */
  get client(): Client | undefined {
    return this.#client;
  }

  /**
   * The connected client, once the node is connected; undefined once it is unreachable or the
   * link stops, or when `signal` aborts first.
   */
  whenConnected(signal?: AbortSignal): Promise<Client | undefined> {
    if (this.#client) return Promise.resolve(this.#client);
    if (this.#abort.signal.aborted || this.#status.state === "unreachable" || signal?.aborted) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const settle = (client: Client | undefined) => {
        this.#waiting.delete(settle);
        signal?.removeEventListener("abort", abandon);
        resolve(client);
      };
      const abandon = () => settle(undefined);
      this.#waiting.add(settle);
      signal?.addEventListener("abort", abandon, { once: true });
    });
  }

  /** Calls `listener` with the client each time the node connects, until it unsubscribes. */
  onConnected(listener: (client: Client) => void): () => void {
    this.#connectedListeners.add(listener);
    return () => this.#connectedListeners.delete(listener);
  }

  start(): void {
    this.#running ??= this.#run();
    this.#watchReachability();
  }

  /** Stops reconnecting; `close` ends the connection held now, so its hold returns. */
  async stop(close?: (client: Client) => Promise<unknown>): Promise<void> {
    this.#abort.abort();
    clearTimeout(this.#unreachableTimer);
    this.#settleWaiting(undefined);
    if (this.#client) await close?.(this.#client).catch(() => {});
    await this.#running;
  }

  async #run(): Promise<void> {
    const signal = this.#abort.signal;
    while (!signal.aborted) {
      try {
        await this.#hold(signal, (client) => this.#connected(client));
        if (!signal.aborted) throw new Error("The connection ended.");
      } catch (error) {
        if (signal.aborted) break;
        this.#disconnected(error);
      } finally {
        this.#client = undefined;
      }
      await sleep(backoffDelay(this.#failures, this.#timing.reconnectBackoff), signal);
    }
  }

  #connected(client: Client): void {
    if (this.#abort.signal.aborted) return;
    this.#client = client;
    this.#failures = 0;
    clearTimeout(this.#unreachableTimer);
    this.#setStatus({ state: "connected", since: this.#now().toISOString() });
    this.#settleWaiting(client);
    for (const listener of [...this.#connectedListeners]) listener(client);
  }

  #disconnected(error: unknown): void {
    this.#failures++;
    const status = this.#status;
    if (status.state !== "connected") {
      this.#setStatus({ ...status, error: errorMessage(error) });
      return;
    }
    this.#setStatus({
      state: "connecting",
      since: this.#now().toISOString(),
      error: errorMessage(error),
    });
    this.#watchReachability();
  }

  #watchReachability(): void {
    clearTimeout(this.#unreachableTimer);
    this.#unreachableTimer = setTimeout(() => {
      const status = this.#status;
      if (status.state === "connecting") this.#setStatus({ ...status, state: "unreachable" });
    }, this.#timing.unreachableAfterMs);
    this.#unreachableTimer.unref?.();
  }

  #setStatus(status: ConnectorStatus): void {
    this.#status = status;
    if (status.state === "unreachable") this.#settleWaiting(undefined);
    this.#onChange();
  }

  #settleWaiting(client: Client | undefined): void {
    for (const settle of [...this.#waiting]) settle(client);
  }
}

/** Waits `ms`, or less once `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
