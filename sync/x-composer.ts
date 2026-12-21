import type { Page } from "puppeteer";
import { evaluateXChat } from "./x-chat-dom";

export const X_COMPOSER_SELECTOR = [
  '[data-testid="dm-composer-textarea"]',
  'textarea[aria-label="Message"]',
  '[data-testid="dm-conversation-panel"] [contenteditable="true"]',
  '[data-testid="dm-conversation-panel"] [role="textbox"]',
  '[data-testid="dmComposerTextInput"]',
].join(",");

export const X_ACCEPT_SELECTOR = '[data-testid="dm-message-request-accept-button"]';

export function inspectXReplySurface(page: Page, conversationId: string, request: boolean) {
  const path = `/i/chat/${conversationId}`;
  return evaluateXChat(page, (target, accept, composer, pendingRequest, root) => {
    if (location.origin !== "https://x.com" || location.pathname !== target) return "changed";
    const panel = root.querySelector('[data-testid="dm-conversation-content"]') || root;
    if (panel.querySelector(accept)) return "request";
    if (panel.querySelector('[data-testid="dm-message-request-prompt"],[aria-label="Loading messages"],[data-testid="dm-message-list"][aria-busy="true"]') ||
        /loading messages/i.test(panel.querySelector('[data-testid="dm-message-list-spinner-slot"]')?.textContent || "")) return "loading";
    // Already accepted on another device? Wait for the actual conversation,
    // not the temporary empty shell, before trusting its editor.
    if (pendingRequest && !panel.querySelector('[data-testid^="message-"],[role="article"]')) return "loading";
    const field = panel.querySelector<HTMLTextAreaElement>(composer);
    if (!field || field.disabled || field.readOnly || !field.getClientRects().length ||
        getComputedStyle(field).visibility === "hidden") return "loading";
    return "ready";
  }, path, X_ACCEPT_SELECTOR, X_COMPOSER_SELECTOR, request);
}

// An untrusted chat can live at /i/chat/<id> too. X briefly paints a usable
// textarea while loading, then replaces it with the real request prompt.
// Only an explicit outbound reply may call this routine. History never does.
export async function prepareXReply(
  page: Page, conversationId: string, checkReady: () => void,
  { request = false, timeoutMs = 15_000 }: { request?: boolean; timeoutMs?: number } = {}
) {
  const path = `/i/chat/${conversationId}`;
  const deadline = Date.now() + timeoutMs;
  let clicked = false;
  let readySince = 0;
  do {
    checkReady();
    const state = await inspectXReplySurface(page, conversationId, request && !clicked);
    if (state === "changed") throw new Error("X changed conversations before the message was prepared");
    if (state === "ready") {
      // Allow a render cycle for the editor to be replaced after acceptance.
      if (readySince && Date.now() - readySince >= 200) return;
      readySince ||= Date.now();
    } else {
      readySince = 0;
      if (state === "request" && !clicked) {
        const button = await page.$(`pierce/${X_ACCEPT_SELECTOR}`);
        try {
          if (button && await button.evaluate((el, target) => {
            const rect = el.getBoundingClientRect();
            return location.origin === "https://x.com" && location.pathname === target &&
              el.isConnected && rect.width > 0 && rect.height > 0 &&
              !el.matches(':disabled,[aria-disabled="true"]') && getComputedStyle(el).visibility !== "hidden";
          }, path)) {
            checkReady();
            clicked = true;
            await button.click();
          }
        } finally {
          await button?.dispose();
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 125));
  } while (Date.now() < deadline);
  throw new Error(clicked
    ? "X did not open the composer after accepting the request"
    : "X did not finish loading the message or request prompt");
}

/** Activating an unlocked X tab can replace its composer. Focus the current
 * visible input, without a mouse click that can hit a transient overlay. This
 * only prepares the draft: it never presses Send or changes conversations. */
export async function focusXComposer(page: Page, conversationId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    const path = new URL(page.url()).pathname;
    if (path !== `/i/chat/${conversationId}`) {
      throw new Error(/\/i\/chat\/(?:pin|passcode|recovery)/.test(path)
        ? "X Chat is locked. Open Connections > X to unlock it."
        : "X changed conversations before the message was prepared");
    }
    const inputs = await page.$$(`pierce/${X_COMPOSER_SELECTOR}`);
    try {
      for (const input of inputs) {
        try {
          if (!await input.evaluate(el => {
            const field = el as HTMLTextAreaElement;
            const rect = field.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && !field.disabled && !field.readOnly && getComputedStyle(field).visibility !== "hidden";
          })) continue;
          await input.focus();
          if (await input.evaluate(el => {
            if (!el.isConnected) return false;
            const root = el.getRootNode();
            return (root instanceof ShadowRoot ? root : document).activeElement === el;
          })) return;
        } catch (error) {
          if (!/detached|not.*element|no element/i.test(String(error))) throw error;
        }
      }
    } finally { await Promise.all(inputs.map(input => input.dispose().catch(() => null))); }
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  throw new Error("XChat composer did not finish becoming ready");
}
