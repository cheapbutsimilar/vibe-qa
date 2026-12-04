import type { Page } from 'playwright';
import { installInPageHelpers, type InPageApi } from './inpage.js';

/**
 * Calls one of the helpers installed by `installInPageHelpers` inside the page.
 * The helpers are (re)installed on demand, so this keeps working across navigations.
 */
export async function callInPage<K extends keyof InPageApi>(
  page: Page,
  method: K,
  ...args: Parameters<InPageApi[K]>
): Promise<ReturnType<InPageApi[K]>> {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.evaluate(installInPageHelpers);
      return (await page.evaluate(
        ([name, params]) => {
          const api = (window as unknown as { __vibeqa: Record<string, (...a: unknown[]) => unknown> }).__vibeqa;
          return api[name](...params);
        },
        [method, args] as [string, unknown[]],
      )) as ReturnType<InPageApi[K]>;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const navigating = /Execution context was destroyed|because of a navigation|Cannot find context/i.test(message);
      if (!navigating || attempt >= 2) throw error;
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    }
  }
}
