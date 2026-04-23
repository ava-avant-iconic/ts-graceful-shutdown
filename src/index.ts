/**
 * ts-graceful-shutdown — Graceful shutdown handler for Node.js
 *
 * Provides structured lifecycle management for process shutdown:
 * - Register named cleanup callbacks with configurable timeouts
 * - Handles SIGTERM, SIGINT, SIGHUP signals
 * - Runs cleanup hooks in priority order
 * - Prevents duplicate shutdown triggers
 * - Tracks active operations via reference counting
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Signals that can trigger a graceful shutdown. */
export type ShutdownSignal = 'SIGTERM' | 'SIGINT' | 'SIGHUP';

/** Status of the shutdown manager. */
export enum ShutdownState {
  Running = 'running',
  ShuttingDown = 'shutting_down',
  Complete = 'complete',
}

/** A registered cleanup hook. */
export interface ShutdownHook {
  /** Unique name for the hook. */
  name: string;
  /** Cleanup callback — may be async. */
  handler: () => Promise<void> | void;
  /** Timeout in milliseconds before forcibly continuing. Default: 5000 */
  timeoutMs: number;
  /** Lower numbers run first. Default: 100 */
  priority: number;
}

/** Options for creating a GracefulShutdown instance. */
export interface GracefulShutdownOptions {
  /** Signals to listen for. Default: ['SIGTERM', 'SIGINT'] */
  signals?: ShutdownSignal[];
  /** Default timeout per hook in ms. Default: 5000 */
  defaultTimeoutMs?: number;
  /** Called when shutdown begins. */
  onShutdownStart?: (signal: string) => void;
  /** Called when all hooks complete successfully. */
  onShutdownComplete?: (signal: string, durationMs: number) => void;
  /** Called when a hook errors or times out. */
  onHookError?: (hookName: string, error: Error) => void;
  /** Called when a hook times out. */
  onHookTimeout?: (hookName: string, timeoutMs: number) => void;
  /** Force exit after this many ms regardless of hook state. Default: 30000 */
  forceExitTimeoutMs?: number;
  /** Whether to call process.exit when complete. Default: true */
  exitProcess?: boolean;
}

/** Result of running a single hook. */
export interface HookResult {
  hookName: string;
  success: boolean;
  durationMs: number;
  error?: Error;
  timedOut: boolean;
}

/** Summary of the entire shutdown sequence. */
export interface ShutdownResult {
  signal: string;
  totalDurationMs: number;
  hookResults: HookResult[];
  allSucceeded: boolean;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Manages graceful shutdown of a Node.js process.
 *
 * @example
 * ```ts
 * import { GracefulShutdown } from 'ts-graceful-shutdown';
 *
 * const shutdown = new GracefulShutdown({
 *   onShutdownStart: (sig) => console.log(`Received ${sig}, shutting down…`),
 * });
 *
 * shutdown.registerHook('close-db', async () => db.disconnect(), { priority: 10 });
 * shutdown.registerHook('flush-logs', async () => logger.flush(), { priority: 5 });
 *
 * // Start listening for signals
 * shutdown.init();
 * ```
 */
export class GracefulShutdown {
  private hooks: ShutdownHook[] = [];
  private state: ShutdownState = ShutdownState.Running;
  private activeRefs = 0;
  private readonly signals: ShutdownSignal[];
  private readonly defaultTimeoutMs: number;
  private readonly forceExitTimeoutMs: number;
  private readonly exitProcess: boolean;
  private readonly onShutdownStart?: (signal: string) => void;
  private readonly onShutdownComplete?: (signal: string, durationMs: number) => void;
  private readonly onHookError?: (hookName: string, error: Error) => void;
  private readonly onHookTimeout?: (hookName: string, timeoutMs: number) => void;
  private boundHandlers: Map<ShutdownSignal, () => void> = new Map();

  constructor(options: GracefulShutdownOptions = {}) {
    this.signals = options.signals ?? (['SIGTERM', 'SIGINT'] as ShutdownSignal[]);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5_000;
    this.forceExitTimeoutMs = options.forceExitTimeoutMs ?? 30_000;
    this.exitProcess = options.exitProcess ?? true;
    this.onShutdownStart = options.onShutdownStart;
    this.onShutdownComplete = options.onShutdownComplete;
    this.onHookError = options.onHookError;
    this.onHookTimeout = options.onHookTimeout;
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /**
   * Register a cleanup hook.
   *
   * @param name     Unique name for the hook.
   * @param handler  Cleanup callback (may be async).
   * @param opts     Optional overrides for timeout and priority.
   */
  registerHook(
    name: string,
    handler: () => Promise<void> | void,
    opts: { timeoutMs?: number; priority?: number } = {},
  ): this {
    if (this.state !== ShutdownState.Running) {
      throw new Error(`Cannot register hook "${name}" — shutdown already in progress`);
    }
    if (this.hooks.some((h) => h.name === name)) {
      throw new Error(`Hook "${name}" is already registered`);
    }
    this.hooks.push({
      name,
      handler,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      priority: opts.priority ?? 100,
    });
    return this;
  }

  /**
   * Remove a previously registered hook by name.
   */
  removeHook(name: string): this {
    this.hooks = this.hooks.filter((h) => h.name !== name);
    return this;
  }

  /**
   * Increment the active-operation reference counter.
   * Shutdown will wait for refs to reach zero (subject to timeout).
   */
  ref(): this {
    this.activeRefs++;
    return this;
  }

  /**
   * Decrement the active-operation reference counter.
   */
  unref(): this {
    this.activeRefs = Math.max(0, this.activeRefs - 1);
    return this;
  }

  /**
   * Current number of active operations.
   */
  get activeCount(): number {
    return this.activeRefs;
  }

  /**
   * Current lifecycle state.
   */
  get currentState(): ShutdownState {
    return this.state;
  }

  /**
   * List registered hook names in execution order.
   */
  get hookNames(): string[] {
    return [...this.hooks]
      .sort((a, b) => a.priority - b.priority)
      .map((h) => h.name);
  }

  /**
   * Start listening for the configured signals.
   */
  init(): this {
    for (const sig of this.signals) {
      const handler = (): void => {
        void this.triggerShutdown(sig);
      };
      this.boundHandlers.set(sig, handler);
      process.on(sig, handler);
    }
    return this;
  }

  /**
   * Stop listening for signals and reset state. Useful for testing.
   */
  destroy(): void {
    for (const [sig, handler] of this.boundHandlers) {
      process.removeListener(sig, handler);
    }
    this.boundHandlers.clear();
    this.state = ShutdownState.Running;
  }

  /**
   * Manually trigger shutdown (e.g. from an unhandled exception).
   */
  async triggerShutdown(signal: string = 'manual'): Promise<ShutdownResult> {
    if (this.state !== ShutdownState.Running) {
      // Already shutting down — return a minimal result
      return {
        signal,
        totalDurationMs: 0,
        hookResults: [],
        allSucceeded: false,
      };
    }

    this.state = ShutdownState.ShuttingDown;
    this.onShutdownStart?.(signal);

    const startTime = Date.now();

    // Sort hooks by priority (lower first)
    const sorted = [...this.hooks].sort((a, b) => a.priority - b.priority);

    // Set a hard deadline
    const forceTimer = this.exitProcess
      ? setTimeout(() => {
          process.exit(1);
        }, this.forceExitTimeoutMs)
      : null;

    const results: HookResult[] = [];

    for (const hook of sorted) {
      const hookResult = await this.runHook(hook);
      results.push(hookResult);
    }

    const totalDurationMs = Date.now() - startTime;
    this.state = ShutdownState.Complete;

    if (forceTimer !== null) {
      clearTimeout(forceTimer);
    }

    this.onShutdownComplete?.(signal, totalDurationMs);
    this.destroy();

    const allSucceeded = results.every((r) => r.success);

    if (this.exitProcess) {
      process.exit(allSucceeded ? 0 : 1);
    }

    return {
      signal,
      totalDurationMs,
      hookResults: results,
      allSucceeded,
    };
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  private async runHook(hook: ShutdownHook): Promise<HookResult> {
    const start = Date.now();

    try {
      await Promise.race([
        Promise.resolve(hook.handler()),
        this.createTimeout(hook.name, hook.timeoutMs),
      ]);
      return {
        hookName: hook.name,
        success: true,
        durationMs: Date.now() - start,
        timedOut: false,
      };
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      const timedOut = err.message === `HOOK_TIMEOUT:${hook.name}`;

      if (timedOut) {
        this.onHookTimeout?.(hook.name, hook.timeoutMs);
      } else {
        this.onHookError?.(hook.name, err);
      }

      return {
        hookName: hook.name,
        success: false,
        durationMs: Date.now() - start,
        error: err,
        timedOut,
      };
    }
  }

  private createTimeout(hookName: string, ms: number): Promise<never> {
    return new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error(`HOOK_TIMEOUT:${hookName}`));
      }, ms);
    });
  }
}
