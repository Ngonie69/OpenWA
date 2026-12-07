import { ChildProcess, spawn } from 'child_process';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';

// Stands in for whatsapp-web.js. Each test decides how the browser answers a close, and hands over a
// real process as the browser so that ending it is proved against the operating system.
const fakeClient = {
  destroy: jest.fn<Promise<void>, []>(),
  browserProcess: null as ChildProcess | null,
};

jest.mock('whatsapp-web.js', () => ({
  Client: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    initialize: jest.fn().mockResolvedValue(undefined),
    destroy: (): Promise<void> => fakeClient.destroy(),
    get pupBrowser() {
      return fakeClient.browserProcess ? { process: () => fakeClient.browserProcess } : undefined;
    },
  })),
  LocalAuth: jest.fn(),
  MessageMedia: jest.fn(),
}));

const CLOSE_TIMEOUT_MS = 200;

function spawnStandInBrowser(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}

/** A browser that shuts down by itself after a while, with exit code 0, as Chrome does when closed. */
function spawnBrowserThatExitsAfter(ms: number): ChildProcess {
  return spawn(process.execPath, ['-e', `setTimeout(() => process.exit(0), ${ms})`], { stdio: 'ignore' });
}

/** True when the process ended by itself rather than being killed. */
function exitedByItself(child: ChildProcess): boolean {
  return child.exitCode === 0 && child.signalCode === null;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function startedAdapter(closeTimeoutMs = CLOSE_TIMEOUT_MS): Promise<WhatsAppWebJsAdapter> {
  const adapter = new WhatsAppWebJsAdapter({
    sessionId: 'teardown',
    sessionDataPath: './data/test-sessions',
    browserCloseTimeoutMs: closeTimeoutMs,
  });
  await adapter.initialize({});
  return adapter;
}

describe('WhatsAppWebJsAdapter closing its browser', () => {
  let browser: ChildProcess;

  beforeEach(() => {
    browser = spawnStandInBrowser();
    fakeClient.browserProcess = browser;
    fakeClient.destroy.mockReset();
  });

  afterEach(async () => {
    if (isRunning(browser)) {
      browser.kill('SIGKILL');
    }
    await exited(browser);
    fakeClient.browserProcess = null;
  });

  describe('when the browser never finishes closing', () => {
    beforeEach(() => {
      // What Puppeteer does: the close settles only once the browser's process has exited
      fakeClient.destroy.mockImplementation(() => exited(browser));
    });

    it('disconnect ends the process and returns', async () => {
      const adapter = await startedAdapter();
      const startedAt = Date.now();

      await adapter.disconnect();

      expect(isRunning(browser)).toBe(false);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(CLOSE_TIMEOUT_MS - 20);
    }, 15000);

    it('destroy ends the process and returns', async () => {
      const adapter = await startedAdapter();

      await adapter.destroy();

      expect(isRunning(browser)).toBe(false);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    }, 15000);

    it('a second disconnect while the first is waiting also returns', async () => {
      const adapter = await startedAdapter();

      await Promise.all([adapter.disconnect(), adapter.disconnect()]);

      expect(isRunning(browser)).toBe(false);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    }, 15000);
  });

  describe('when the browser has no process to end', () => {
    it('disconnect still returns once the time is up', async () => {
      fakeClient.browserProcess = null;
      fakeClient.destroy.mockImplementation(() => new Promise<void>(() => {}));
      const adapter = await startedAdapter();

      await adapter.disconnect();

      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    }, 15000);
  });

  describe('when the browser closes in time', () => {
    /** The close that Puppeteer makes: the browser shuts down, and the close settles once it has. */
    function closeEndsBrowser(outcome: 'resolves' | 'rejects'): void {
      fakeClient.destroy.mockImplementation(async () => {
        browser.kill();
        await exited(browser);
        if (outcome === 'rejects') throw new Error('Target closed');
      });
    }

    it('disconnect returns as soon as the browser has gone', async () => {
      closeEndsBrowser('resolves');
      const adapter = await startedAdapter(10_000);
      const startedAt = Date.now();

      await adapter.disconnect();

      expect(fakeClient.destroy).toHaveBeenCalledTimes(1);
      expect(isRunning(browser)).toBe(false);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
      expect(Date.now() - startedAt).toBeLessThan(5000);
    }, 15000);

    it('destroy still reports a close that failed', async () => {
      closeEndsBrowser('rejects');
      const adapter = await startedAdapter();

      await expect(adapter.destroy()).rejects.toThrow('Target closed');
    }, 15000);

    it('disconnect swallows a close that failed', async () => {
      closeEndsBrowser('rejects');
      const adapter = await startedAdapter();

      await adapter.disconnect();

      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    }, 15000);
  });

  // whatsapp-web.js's destroy skips the close, and returns at once, when its connection to the browser
  // has already dropped. After a disconnect that is always so: it is closing the browser itself.
  describe('when the close returns while the browser is still running', () => {
    it('disconnect ends a browser that does not exit in time', async () => {
      fakeClient.destroy.mockResolvedValue(undefined);
      const adapter = await startedAdapter();

      await adapter.disconnect();

      expect(isRunning(browser)).toBe(false);
      expect(adapter.getStatus()).toBe(EngineStatus.DISCONNECTED);
    }, 15000);

    it('destroy ends a browser that does not exit in time, even when the close failed', async () => {
      fakeClient.destroy.mockRejectedValue(new Error('Target closed'));
      const adapter = await startedAdapter();

      await adapter.destroy();

      expect(isRunning(browser)).toBe(false);
    }, 15000);

    it('waits for a browser that exits by itself, so the next start finds the profile free', async () => {
      browser.kill();
      await exited(browser);
      browser = spawnBrowserThatExitsAfter(500);
      fakeClient.browserProcess = browser;
      fakeClient.destroy.mockResolvedValue(undefined);
      const adapter = await startedAdapter(10_000);

      await adapter.disconnect();

      expect(isRunning(browser)).toBe(false);
      expect(exitedByItself(browser)).toBe(true);
    }, 15000);

    it('destroy gives the browser the longer time it is asked for', async () => {
      browser.kill();
      await exited(browser);
      browser = spawnBrowserThatExitsAfter(800);
      fakeClient.browserProcess = browser;
      fakeClient.destroy.mockResolvedValue(undefined);
      // The engine's own time is too short for this browser, the one destroy is given is not
      const adapter = await startedAdapter(CLOSE_TIMEOUT_MS);

      await adapter.destroy({ closeTimeoutMs: 10_000 });

      expect(exitedByItself(browser)).toBe(true);
    }, 15000);
  });
});
