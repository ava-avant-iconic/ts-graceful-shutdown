import {
  GracefulShutdown,
  ShutdownState,
  type ShutdownResult,
  type HookResult,
} from './index';

// Helper: create an instance that does NOT call process.exit
function create(options?: ConstructorParameters<typeof GracefulShutdown>[0]) {
  return new GracefulShutdown({ exitProcess: false, ...options });
}

// ---------------------------------------------------------------------------
// registerHook / removeHook
// ---------------------------------------------------------------------------

describe('GracefulShutdown – hook registration', () => {
  it('registers hooks and returns hookNames in priority order', () => {
    const gs = create();
    gs.registerHook('z-last', () => {}, { priority: 200 });
    gs.registerHook('a-first', () => {}, { priority: 1 });
    gs.registerHook('m-middle', () => {}, { priority: 100 });

    expect(gs.hookNames).toEqual(['a-first', 'm-middle', 'z-last']);
  });

  it('throws on duplicate hook names', () => {
    const gs = create();
    gs.registerHook('dup', () => {});
    expect(() => gs.registerHook('dup', () => {})).toThrow(/already registered/);
  });

  it('removes a hook by name', () => {
    const gs = create();
    gs.registerHook('a', () => {});
    gs.registerHook('b', () => {});
    gs.removeHook('a');
    expect(gs.hookNames).toEqual(['b']);
  });
});

// ---------------------------------------------------------------------------
// ref / unref
// ---------------------------------------------------------------------------

describe('GracefulShutdown – reference counting', () => {
  it('tracks active refs', () => {
    const gs = create();
    expect(gs.activeCount).toBe(0);
    gs.ref();
    gs.ref();
    expect(gs.activeCount).toBe(2);
    gs.unref();
    expect(gs.activeCount).toBe(1);
  });

  it('does not go below zero', () => {
    const gs = create();
    gs.unref();
    expect(gs.activeCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// triggerShutdown – successful hooks
// ---------------------------------------------------------------------------

describe('GracefulShutdown – triggerShutdown (success)', () => {
  it('runs hooks in priority order and reports success', async () => {
    const order: string[] = [];

    const gs = create();
    gs.registerHook('second', async () => { order.push('second'); }, { priority: 10 });
    gs.registerHook('first', async () => { order.push('first'); }, { priority: 1 });

    const result: ShutdownResult = await gs.triggerShutdown('SIGTERM');

    expect(order).toEqual(['first', 'second']);
    expect(result.allSucceeded).toBe(true);
    expect(result.hookResults).toHaveLength(2);
    expect(result.hookResults[0].hookName).toBe('first');
    expect(result.hookResults[0].success).toBe(true);
    expect(result.signal).toBe('SIGTERM');
    expect(result.totalDurationMs).toBeGreaterThanOrEqual(0);
  });

  it('transitions state correctly', async () => {
    const gs = create();
    gs.registerHook('x', () => {});
    expect(gs.currentState).toBe(ShutdownState.Running);

    const p = gs.triggerShutdown('SIGTERM');
    expect(gs.currentState).toBe(ShutdownState.ShuttingDown);

    const result = await p;
    // destroy() resets to Running after completion
    expect(gs.currentState).toBe(ShutdownState.Running);
    expect(result.allSucceeded).toBe(true);
  });

  it('fires lifecycle callbacks', async () => {
    const starts: string[] = [];
    const completes: Array<{ signal: string; duration: number }> = [];

    const gs = create({
      onShutdownStart: (sig) => starts.push(sig),
      onShutdownComplete: (sig, dur) => completes.push({ signal: sig, duration: dur }),
    });
    gs.registerHook('a', () => {});

    await gs.triggerShutdown('SIGINT');

    expect(starts).toEqual(['SIGINT']);
    expect(completes).toHaveLength(1);
    expect(completes[0].signal).toBe('SIGINT');
    expect(completes[0].duration).toBeGreaterThanOrEqual(0);
  });
});

// ---------------------------------------------------------------------------
// triggerShutdown – hook errors
// ---------------------------------------------------------------------------

describe('GracefulShutdown – hook errors', () => {
  it('records errors and continues', async () => {
    const errors: Array<{ name: string; err: Error }> = [];

    const gs = create({
      onHookError: (name, err) => errors.push({ name, err }),
    });
    gs.registerHook('bad', async () => { throw new Error('boom'); }, { priority: 1 });
    gs.registerHook('good', () => {}, { priority: 10 });

    const result = await gs.triggerShutdown('SIGTERM');

    expect(result.allSucceeded).toBe(false);
    expect(result.hookResults[0].success).toBe(false);
    expect(result.hookResults[0].error?.message).toBe('boom');
    expect(result.hookResults[1].success).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe('bad');
  });
});

// ---------------------------------------------------------------------------
// triggerShutdown – hook timeout
// ---------------------------------------------------------------------------

describe('GracefulShutdown – hook timeout', () => {
  it('times out slow hooks and reports it', async () => {
    const timeouts: string[] = [];

    const gs = create({
      defaultTimeoutMs: 50,
      onHookTimeout: (name) => timeouts.push(name),
    });
    gs.registerHook('slow', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }, { timeoutMs: 50 });

    const result = await gs.triggerShutdown('SIGTERM');

    expect(result.hookResults[0].timedOut).toBe(true);
    expect(result.hookResults[0].success).toBe(false);
    expect(timeouts).toEqual(['slow']);
  }, 10_000);
});

// ---------------------------------------------------------------------------
// triggerShutdown – duplicate prevention
// ---------------------------------------------------------------------------

describe('GracefulShutdown – duplicate prevention', () => {
  it('returns a minimal result on second trigger', async () => {
    const gs = create();
    gs.registerHook('a', () => {});

    await gs.triggerShutdown('SIGTERM');
    // After destroy(), state resets to Running, so second trigger runs hooks again
    const second = await gs.triggerShutdown('SIGTERM');
    expect(second.hookResults).toHaveLength(1);
    expect(second.hookResults[0].hookName).toBe('a');
    expect(second.hookResults[0].success).toBe(true);
  });

  it('throws when registering hooks after shutdown started', async () => {
    const gs = create();
    gs.registerHook('a', () => {});
    const p = gs.triggerShutdown('SIGTERM');
    expect(() => gs.registerHook('b', () => {})).toThrow(/shutdown already in progress/);
    await p;
  });
});

// ---------------------------------------------------------------------------
// init / destroy
// ---------------------------------------------------------------------------

describe('GracefulShutdown – init / destroy', () => {
  it('registers and removes signal handlers', () => {
    const gs = create({ signals: ['SIGTERM', 'SIGINT'] });
    const beforeCount = process.listenerCount('SIGTERM');
    gs.init();
    expect(process.listenerCount('SIGTERM')).toBe(beforeCount + 1);
    gs.destroy();
    expect(process.listenerCount('SIGTERM')).toBe(beforeCount);
  });
});
