import assert from "node:assert/strict";
import test from "node:test";
import puppeteer, { type Browser } from "puppeteer";
import { XAdapter } from "./adapters/x";
import { focusXComposer, inspectXReplySurface, prepareXReply } from "./x-composer";

// Synthetic native DOM only. All traffic is intercepted; these tests cannot
// access an account or send to X.
async function fixture(browser: Browser, delayMs = 0, unlabelled = false) {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on("request", request => {
    if (request.resourceType() !== "document") { void request.abort(); return; }
    void request.respond({ contentType: "text/html", body: `<!doctype html><div id="chat-host" ${unlabelled ? "" : 'data-testid="xchatEmbedRoute"'}></div><script>
      window.sends=0;
      const root=document.querySelector('#chat-host').attachShadow({mode:'open'});
      root.innerHTML='<div data-testid="dm-message-list"></div>';
      function mount(){
        const box=document.createElement('div');
        box.innerHTML='<textarea data-testid="dm-composer-textarea"></textarea><button data-testid="dm-composer-send-button">Send</button>';
        root.append(box);
        box.querySelector('button').onclick=()=>{window.sends++;const text=box.querySelector('textarea').value;window.sentText=text;
          const row=document.createElement('div');row.dataset.testid='message-11111111-1111-4111-8111-111111111111';
          row.innerHTML='<div data-side="end"><div data-testid="message-text-11111111-1111-4111-8111-111111111111"><span dir="auto"></span></div></div>';
          row.querySelector('span').textContent=text;root.querySelector('[data-testid="dm-message-list"]').append(row);box.querySelector('textarea').value='';
        };
      }
      setTimeout(mount,${delayMs});
    </script>` });
  });
  await page.goto("https://x.com/i/chat/111-222");
  return page;
}

test("composer can hydrate past the old 750ms retry limit, including a covered input", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await fixture(browser, 1100);
    await page.evaluate(() => {
      const overlay=document.createElement("div"); overlay.style.cssText="position:fixed;inset:0;z-index:999"; document.body.append(overlay);
    });
    await focusXComposer(page, "111-222", 3000);
    assert.equal(await page.evaluate(() => Reflect.get(window, "sends")), 0);
    await page.evaluate(() => history.replaceState({}, "", "/i/chat/333-444"));
    await assert.rejects(focusXComposer(page, "111-222"), /changed conversations/);
    await page.evaluate(() => history.replaceState({}, "", "/i/chat/pin/recovery"));
    await assert.rejects(focusXComposer(page, "111-222"), /locked/);
    assert.equal(await page.evaluate(() => Reflect.get(window, "sends")), 0);
  } finally { await browser.close(); }
});

test("send survives the composer being removed on activation and clicks Send exactly once", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await fixture(browser);
    await page.waitForSelector('pierce/textarea');
    const front = page.bringToFront.bind(page);
    page.bringToFront = async () => {
      await front();
      await page.evaluate(() => {
        const root=document.querySelector('[data-testid="xchatEmbedRoute"]')!.shadowRoot!;
        const input=root.querySelector('textarea')!; const parent=input.parentElement!;
        input.remove(); setTimeout(() => parent.prepend(input), 1100);
      });
    };
    const adapter = Object.assign(Object.create(XAdapter.prototype), { assertNotCoolingDown() {}, nativeMessageTimes: new Map() }) as any;
    const text = "https://example.invalid/start\nPlease check this link.";
    const receipt = await adapter.sendFromOpenConversation(page, "111-222", text);
    await assert.rejects(adapter.sendFromOpenConversation(page, "111-222", text, undefined, false, true), /duplicate/);
    assert.equal(receipt.messageExternalId, "x:11111111-1111-4111-8111-111111111111");
    assert.deepEqual(await page.evaluate(() => [Reflect.get(window, "sends"), Reflect.get(window, "sentText")]), [1, text]);
  } finally { await browser.close(); }
});

test("a locked send page fails before Send instead of waiting through repeated reloads", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await fixture(browser);
    await page.evaluate(() => history.replaceState({}, "", "/i/chat/pin/recovery"));
    // Simulate navigation finishing at the PIN gate.
    page.goto = async () => null;
    let gates = 0;
    const adapter = Object.assign(Object.create(XAdapter.prototype), {
      assertNotCoolingDown() {}, unlockBackgroundPage: async () => { gates++; return false; },
    }) as any;
    await assert.rejects(adapter.openGeneralConversation(page, "111-222"), /locked/);
    assert.equal(gates, 1);
    assert.equal(await page.evaluate(() => Reflect.get(window, "sends")), 0);
  } finally { await browser.close(); }
});

test("a browser error after mouse dispatch stays uncertain and never repeats Send", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await fixture(browser);
    const click = page.click.bind(page);
    page.click = async (selector, options) => {
      await click(selector, options);
      throw new Error("Transport response lost after dispatch");
    };
    const adapter = Object.assign(Object.create(XAdapter.prototype), { assertNotCoolingDown() {}, nativeMessageTimes: new Map() }) as any;
    await assert.rejects(adapter.sendFromOpenConversation(page, "111-222", "Fixture message"), /sending message failed/);
    assert.equal(await page.evaluate(() => Reflect.get(window, "sends")), 1);
  } finally { await browser.close(); }
});

test("clearing the draft without a native message never reports sent or repeats Send", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await fixture(browser, 0, true);
    await page.waitForSelector('pierce/textarea');
    await page.evaluate(() => {
      const root = document.querySelector('#chat-host')!.shadowRoot!;
      root.querySelector('button')!.onclick = () => {
        Reflect.set(window, 'sends', Number(Reflect.get(window, 'sends')) + 1);
        root.querySelector('textarea')!.value = '';
      };
    });
    const adapter = Object.assign(Object.create(XAdapter.prototype), { assertNotCoolingDown() {}, nativeMessageTimes: new Map() }) as any;
    await assert.rejects(adapter.sendFromOpenConversation(page, '111-222', 'Unconfirmed fixture'), /waiting for X acceptance failed.*did not return a message confirmation/);
    assert.equal(await page.evaluate(() => Reflect.get(window, 'sends')), 1);
  } finally { await browser.close(); }
});

// On the regular route X renders a temporary textarea while loading the
// conversation, then swaps it for a request prompt. This also happens when
// a stale cache already puts the conversation in General.
async function requestFixture(browser: Browser) {
  const page = await fixture(browser, 0, true);
  await page.waitForSelector("pierce/textarea");
  await page.evaluate(() => {
    const root = document.querySelector("#chat-host")!.shadowRoot!;
    const editor = root.querySelector("textarea")!.parentElement!;
    const list = root.querySelector('[data-testid="dm-message-list"]')!;
    list.innerHTML = '<div role="status" aria-label="Loading messages">Loading messages</div>';
    const prompt = document.createElement("div");
    prompt.dataset.testid = "dm-message-request-prompt";
    prompt.innerHTML = '<button data-testid="dm-message-request-delete-button">Delete</button><button data-testid="dm-message-request-accept-button">Accept</button>';
    Reflect.set(window, "accepts", 0);
    Reflect.set(window, "premature", false);
    editor.addEventListener("input", () => {
      if (!Reflect.get(window, "accepted")) Reflect.set(window, "premature", true);
    });
    prompt.querySelectorAll("button")[1].onclick = event => {
      Reflect.set(window, "accepts", Number(Reflect.get(window, "accepts")) + 1);
      Reflect.set(window, "trusted", event.isTrusted);
      setTimeout(() => {
        Reflect.set(window, "accepted", true);
        prompt.replaceWith(editor);
      }, 450);
    };
    setTimeout(() => {
      editor.replaceWith(prompt);
      list.innerHTML = '<div data-testid="message-123456789012345678">Incoming request</div>';
    }, 650);
  });
  return page;
}

test("a delayed Accept replaces the loading composer on both Requests and stale General chats", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const requestPage = await fixture(browser, 0, true);
    await requestPage.evaluate(() => history.replaceState({}, "", "/i/chat/requests"));
    for (const inboxCategory of ["spam", "general"]) {
      const sendPage = await requestFixture(browser);
      const adapter = Object.assign(Object.create(XAdapter.prototype), {
        ensureReady: async () => {}, assertNotCoolingDown() {}, nativeMessageTimes: new Map(),
        sendPage, requestPage, pageRun: 0, restoreRequestList: async () => {},
      }) as any;
      const receipt = await adapter.performSend("111-222", "Request reply", undefined, { inboxCategory });
      assert.equal(receipt.messageExternalId, "x:11111111-1111-4111-8111-111111111111");
      assert.deepEqual(await sendPage.evaluate(() => ["accepts", "trusted", "premature", "sends", "sentText"].map(k => Reflect.get(window, k))),
        [1, true, false, 1, "Request reply"]);
      assert.equal(adapter.busy, false);
      await sendPage.close();
    }
  } finally { await browser.close(); }
});

test("a cold browser handoff sends the requested reply before starting either inbox scan", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  const adapter = new XAdapter({ firstSendChat: "111-222" }) as any;
  try {
    const page = await requestFixture(browser);
    const order: string[] = [];
    Object.assign(adapter, { browser, page, chatPage: page, requestPage: page, sendPage: page,
      loadInboxes: async () => { order.push("scan"); },
      scheduleSendPagePark: () => {},
    });
    await adapter.startChatPages(() => true);
    assert.equal(adapter.getStatus().state, "ready");
    assert.equal(order.length, 0);
    const send = adapter.sendFromOpenConversation.bind(adapter);
    adapter.sendFromOpenConversation = async (...args: any[]) => {
      const receipt = await send(...args);
      order.push("receipt");
      return receipt;
    };
    const receipt = await adapter.send("111-222", "Synthetic reply", undefined, undefined, undefined, { inboxCategory: "spam" });
    assert.match(receipt.messageExternalId, /^x:/);
    assert.deepEqual(order, ["receipt", "scan"]);
    assert.equal(await page.evaluate(() => Reflect.get(window, "sends")), 1);
  } finally { await browser.close(); }
});

test("reading a request on the regular route never accepts it, and a different destination cannot be accepted", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await requestFixture(browser);
    await page.waitForSelector('pierce/[data-testid="dm-message-request-accept-button"]', { visible: true, timeout: 3000 });
    const adapter = Object.assign(Object.create(XAdapter.prototype), { assertNotCoolingDown() {} }) as any;
    await adapter.openGeneralConversation(page, "111-222", false);
    assert.equal(await inspectXReplySurface(page, "111-222", true), "request");
    await page.evaluate(() => history.replaceState({}, "", "/i/chat/333-444"));
    await assert.rejects(adapter.sendFromOpenConversation(page, "111-222", "Fixture"), /changed conversations/);
    assert.deepEqual(await page.evaluate(() => [Reflect.get(window, "accepts"), Reflect.get(window, "sends")]), [0, 0]);
  } finally { await browser.close(); }
});

test("X keeping the request prompt open stops before drafting or sending and never repeats Accept", async () => {
  const browser = await puppeteer.launch({ channel: "chrome", headless: true });
  try {
    const page = await requestFixture(browser);
    await page.waitForSelector('pierce/[data-testid="dm-message-request-accept-button"]', { visible: true, timeout: 3000 });
    await page.evaluate(() => {
      const root = document.querySelector("#chat-host")!.shadowRoot!;
      root.querySelector<HTMLButtonElement>('[data-testid="dm-message-request-accept-button"]')!.onclick = () => {
        Reflect.set(window, "accepts", Number(Reflect.get(window, "accepts")) + 1);
      };
    });
    await assert.rejects(prepareXReply(page, "111-222", () => {}, { request: true, timeoutMs: 800 }), /after accepting/);
    assert.deepEqual(await page.evaluate(() => [Reflect.get(window, "accepts"), Reflect.get(window, "sends"), Reflect.get(window, "premature")]), [1, 0, false]);
  } finally { await browser.close(); }
});
