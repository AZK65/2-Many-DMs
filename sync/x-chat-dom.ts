import type { Page } from "puppeteer";

type ChatRoot = Document | ShadowRoot;

// Runs in the page with no imported closures. X no longer labels the shadow
// host xchatEmbedRoute; find the root from the chat controls inside it instead.
export function findXChatRoot(): ChatRoot {
  const roots: ChatRoot[] = [document];
  for (const root of roots) {
    if (root.querySelector('[data-testid="dm-message-list"],[data-testid="dm-message-list-container"],[data-testid="dm-conversation-scroller"],[data-testid="dm-message-requests-scroller"],a[href^="/i/chat/requests/"]')) return root;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  return document.querySelector('[data-testid="xchatEmbedRoute"]')?.shadowRoot || document;
}

/** Resolve the current root for each read so navigation/remounts cannot leave
 * a cached host behind. Pass it as a handle, never inject helpers into X. */
export async function evaluateXChat<Args extends unknown[], Result>(
  page: Page,
  read: (...args: [...Args, ChatRoot]) => Result,
  ...args: Args
): Promise<Awaited<Result>> {
  const root = await page.evaluateHandle(findXChatRoot);
  try {
    return await page.evaluate(read as (...values: any[]) => Result, ...args, root);
  } finally {
    await root.dispose();
  }
}
