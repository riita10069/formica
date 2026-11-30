// sandbox の中で動き続けるブラウザ。一つの Chromium と一つのページを持ち、操作のあいだもページの状態を保つ。builder と judge は、
// 起動した製品をこのブラウザで利用者と同じように歩き回り、スクショを撮って確かめる。受け付けは sandbox の中の unix socket だけで、
// TCP の口は開けない。ページが読み込めるのは sandbox の中の製品と、rig が書いた host だけ。
// 使い方: node daemon.ts <状態のディレクトリ> [作業ツリー]。cli.ts が要るときに起動する。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { hostAllowed, SCREENSHOT_NAME, type BrowserAction, type BrowserReply, type PageElement, type PageSnapshot } from "./protocol.ts";

const dir = process.argv[2];
if (dir === undefined) {
  process.stderr.write("usage: daemon.ts <state dir>\n");
  process.exit(2);
}
mkdirSync(dir, { recursive: true });
const socket = join(dir, "browser.sock");
const shots = join(dir, "shots");
mkdirSync(shots, { recursive: true });
const hosts = (process.env.FORMICA_BROWSER_HOSTS ?? "").split(",").map((h) => h.trim()).filter((h) => h !== "");
const base = process.env.FORMICA_BROWSER_BASE ?? "http://127.0.0.1:3000";
/** 操作一つの上限。答えないページで止まらない。 */
const ACTION_MS = Number(process.env.FORMICA_BROWSER_ACTION_MS ?? 15_000);
/** 使われないまま置いておく時間。過ぎたら Chromium ごと止まる。 */
const IDLE_MS = Number(process.env.FORMICA_BROWSER_IDLE_MS ?? 30 * 60_000);

let browser: Browser | undefined;
let context: BrowserContext | undefined;
let page: Page | undefined;
let shot = 0;
const problems = { console: [] as string[], errors: [] as string[], failedRequests: [] as string[] };
const push = (list: string[], line: string) => {
  if (list.length < 50) list.push(line.slice(0, 500));
};

// ブラウザの言葉と色の設定。画面を英語と日本語、明るい色と暗い色の両方で確かめられるよう、open で替えられる。
// 既定は en-US にする。QA は scenario を英語で書き、rig の browser の probe は open で言葉を選べないので、ja-JP で開くと
// 言葉を聞いて訳す製品の画面は日本語になり、slidev-spot の #23 では正しい画面が英語の scenario に落とされた。
// rig の env の FORMICA_BROWSER_LOCALE で、製品ごとに既定を替えられる。
const settings: { locale: string; colorScheme: "light" | "dark" } = { locale: process.env.FORMICA_BROWSER_LOCALE || "en-US", colorScheme: "light" };

let recording = process.env.FORMICA_BROWSER_VIDEO === "1";

async function current(): Promise<Page> {
  if (page !== undefined && !page.isClosed()) return page;
  browser ??= await chromium.launch({
    headless: true,
    ...(process.env.FORMICA_CHROMIUM === undefined || process.env.FORMICA_CHROMIUM === "" ? {} : { executablePath: process.env.FORMICA_CHROMIUM }),
    // sandbox は専用カーネルの microVM で、Chromium の setuid の sandbox は使えない。registry の proxy にも向けない。
    chromiumSandbox: false,
    args: ["--no-proxy-server", "--disable-dev-shm-usage"],
  });
  // FORMICA_BROWSER_VIDEO=1 のときは、画面の動きを録る。builder は PR に、作ったものが動くところの動画を残す。動画は context を
  // 閉じたときに書き出されるので、残す前に close する。
  const open = async () => {
    const video = recording ? { recordVideo: { dir: join(dir!, "videos"), size: { width: 1280, height: 800 } } } : {};
    context ??= await browser!.newContext({ viewport: { width: 1280, height: 800 }, locale: settings.locale, colorScheme: settings.colorScheme, serviceWorkers: "block", ...video });
    // 許していない host への要求は、送る前に止める。sandbox の外へは出られないが、出ようとしたことは落ちた要求として見せる。
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (hostAllowed(url, hosts)) return route.continue();
      push(problems.failedRequests, `blocked ${url}`);
      return route.abort("blockedbyclient");
    });
    return context.newPage();
  };
  page = await open().catch(async (error: unknown) => {
    // 動画を書く ffmpeg が無いイメージでは、ページが一つも開かない。録るのをやめて開き直し、動画が無いだけで製品の確かめを落とさない。
    if (!recording || !/ffmpeg/i.test(String(error))) throw error;
    recording = false;
    process.stderr.write(`video recording is off: ${String(error).split("\n")[0]}\n`);
    await context?.close().catch(() => undefined);
    context = undefined;
    return open();
  });
  page.setDefaultTimeout(ACTION_MS);
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") push(problems.console, `${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => push(problems.errors, e.message));
  // Playwright の route は redirect の先の要求を通さない。許していない host への redirect も、止めた要求として見せる。つながる
  // かどうかは sandbox の egress が決め、ページが外に出たままなら操作を誤りにする。
  page.on("request", (r) => {
    if (r.redirectedFrom() !== null && !hostAllowed(r.url(), hosts)) push(problems.failedRequests, `blocked ${r.url()}`);
  });
  page.on("requestfailed", (r) => {
    if (!(r.failure()?.errorText ?? "").includes("BLOCKED_BY_CLIENT")) push(problems.failedRequests, `${r.method()} ${r.url()}: ${r.failure()?.errorText ?? "failed"}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) push(problems.failedRequests, `${r.request().method()} ${r.url()}: HTTP ${r.status()}`);
  });
  return page;
}

/** ページの中で流す script。harness の process の型には DOM が無いので、文字列で渡す。 */
const SNAPSHOT_SCRIPT = `(() => {
  const selector = "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=option],[contenteditable=true]";
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const labelOf = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    const id = el.getAttribute("id");
    if (id) {
      const label = document.querySelector('label[for="' + CSS.escape(id) + '"]');
      if (label && label.textContent) return label.textContent;
    }
    const wrapping = el.closest("label");
    if (wrapping && wrapping.textContent) return wrapping.textContent;
    if (el.innerText) return el.innerText;
    return el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "";
  };
  document.querySelectorAll("[data-formica-ref]").forEach((el) => el.removeAttribute("data-formica-ref"));
  const elements = [];
  for (const el of Array.from(document.querySelectorAll(selector))) {
    if (elements.length >= 150 || !visible(el)) continue;
    const ref = elements.length + 1;
    el.setAttribute("data-formica-ref", String(ref));
    const item = { ref, tag: el.tagName.toLowerCase(), name: labelOf(el).replace(/\\s+/g, " ").trim().slice(0, 120) };
    if (el.getAttribute("role")) item.role = el.getAttribute("role");
    if (el.type) item.type = el.type;
    if (typeof el.value === "string" && el.value !== "" && el.type !== "password") item.value = el.value.slice(0, 120);
    if (el.disabled) item.disabled = true;
    elements.push(item);
  }
  const text = (document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").slice(0, 8000);
  return { title: document.title, text, elements };
})()`;

/** redirect や link で、ページが sandbox の外の host に移っていれば誤りにする。外のページの中身はモデルに見せない。 */
const wentOutside = (p: Page): boolean => {
  const url = p.url();
  return url !== "about:blank" && !url.startsWith("chrome-error://") && !hostAllowed(url, hosts);
};
function outside(p: Page): void {
  if (wentOutside(p)) throw new Error(`the page went to ${p.url()}, outside the sandbox`);
}

/** 見えている操作できる要素に番号を振り、ページの文章と一緒に返す。番号は次の snapshot まで有効。 */
async function snapshot(p: Page): Promise<PageSnapshot> {
  // page.evaluate は既定の timeout を使わない。ページの script が止まらないと答えが返らず、一つの queue の後ろでブラウザへの
  // 要求がすべて止まる。上限を過ぎたらページを閉じて誤りにし、次の要求は新しいページで始める。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void p.close().catch(() => undefined);
      reject(new Error(`the page did not answer the snapshot within ${ACTION_MS} ms`));
    }, ACTION_MS);
  });
  try {
    const read = await Promise.race([p.evaluate<{ title: string; text: string; elements: PageElement[] }>(SNAPSHOT_SCRIPT), deadline]);
    return { url: p.url(), title: read.title, text: read.text, elements: read.elements };
  } finally {
    clearTimeout(timer);
  }
}

function target(p: Page, a: BrowserAction) {
  if (a.ref !== undefined) return p.locator(`[data-formica-ref="${a.ref}"]`);
  if (a.selector !== undefined) return p.locator(a.selector).first();
  if (a.label !== undefined) return p.getByLabel(a.label).first();
  if (a.text !== undefined) return p.getByText(a.text).first();
  throw new Error(`${a.action} needs a ref, a selector, a label or a text`);
}

async function run(a: BrowserAction): Promise<Omit<BrowserReply, "problems">> {
  if (a.action === "close") {
    // 動画は context を閉じたときに書き出される。browser ごと閉じる前に context を閉じ、録った動画を書き終えてから返す。
    await context?.close().catch(() => undefined);
    await browser?.close();
    browser = undefined;
    context = undefined;
    page = undefined;
    return { ok: true };
  }
  if (a.action === "open" && ((a.locale !== undefined && a.locale !== settings.locale) || (a.colorScheme !== undefined && a.colorScheme !== settings.colorScheme))) {
    // 言葉と色は context を作るときにしか決められないので、作り直す。開いていたページの状態は持ち越さない。
    if (a.locale !== undefined) settings.locale = a.locale;
    if (a.colorScheme !== undefined) settings.colorScheme = a.colorScheme;
    await context?.close();
    context = undefined;
    page = undefined;
  }
  const p = await current();
  switch (a.action) {
    case "open": {
      const url = new URL(a.url ?? "/", base).toString();
      if (!hostAllowed(url, hosts)) throw new Error(`${url} is outside the sandbox; open the product on 127.0.0.1 or a host the rig names`);
      await p.goto(url, { waitUntil: "load" });
      break;
    }
    case "snapshot":
    case "console":
      break;
    case "click":
      await target(p, a).click();
      break;
    case "fill":
      await target(p, a).fill(a.value ?? "");
      break;
    case "press":
      if (a.ref !== undefined || a.selector !== undefined || a.label !== undefined) await target(p, a).press(a.key ?? "Enter");
      else await p.keyboard.press(a.key ?? "Enter");
      break;
    case "select":
      await target(p, a).selectOption(a.value ?? "");
      break;
    case "check":
      await target(p, a).check();
      break;
    case "hover":
      await target(p, a).hover();
      break;
    case "wait":
      if (a.text !== undefined) await p.getByText(a.text).first().waitFor();
      else if (a.selector !== undefined) await p.locator(a.selector).first().waitFor();
      else await p.waitForTimeout(Math.min(a.ms ?? 500, 10_000));
      break;
    case "back":
      await p.goBack();
      break;
    case "reload":
      await p.reload();
      break;
    case "screenshot": {
      shot++;
      const name = a.name !== undefined && SCREENSHOT_NAME.test(a.name) ? a.name : `shot-${shot}`;
      const path = join(shots, `${name}.png`);
      outside(p);
      await p.screenshot({ path, fullPage: a.fullPage === true });
      return { ok: true, screenshot: path, page: await snapshot(p) };
    }
  }
  // 操作のあとの描き直しを少し待つ。
  await p.waitForLoadState("domcontentloaded").catch(() => undefined);
  outside(p);
  return { ok: true, page: await snapshot(p) };
}

// 作業ツリーが消えたら、使い手の sandbox はもう無い。手元の sandbox は作業ツリーを消して終わるので、使われないまま置いておく
// 時間を待たずに Chromium ごと止まる。待つと、試験を流すたびに止まらないブラウザが積み重なり、手元の memory を食い尽くす。
const worktree = process.argv[3];
if (worktree !== undefined) {
  setInterval(() => {
    if (!existsSync(worktree)) void shutdown();
  }, Number(process.env.FORMICA_BROWSER_WATCH_MS ?? 5_000)).unref();
}

// 使われない時間は、最後の操作が終わってから数える。操作の途中で数え終えると、Chromium の起動に手間取る間に止まり、
// その操作がブラウザごと失われる。
let idle: NodeJS.Timeout | undefined;
let busy = 0;
const touch = () => {
  clearTimeout(idle);
  if (busy === 0) idle = setTimeout(() => void shutdown(), IDLE_MS);
};
async function shutdown(): Promise<void> {
  await context?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  server.close();
  rmSync(socket, { force: true });
  process.exit(0);
}

// 一度に一つの操作だけを流す。同じページを二つの操作が取り合わない。
let queue: Promise<unknown> = Promise.resolve();
const server = createServer((request, response) => {
  busy++;
  touch();
  let body = "";
  let ended = false;
  // 本文を送り終える前に使い手が切れたら、操作は流れないので、使っている数から外す。
  request.on("close", () => {
    if (ended) return;
    busy--;
    touch();
  });
  request.on("data", (c: Buffer) => (body += c.toString("utf8")));
  request.on("end", () => {
    ended = true;
    queue = queue.then(async () => {
      let reply: BrowserReply;
      try {
        const action = JSON.parse(body) as BrowserAction;
        reply = { ...(await run(action)), problems: { console: problems.console.splice(0), errors: problems.errors.splice(0), failedRequests: problems.failedRequests.splice(0) } };
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 500);
        let after: PageSnapshot | undefined;
        try {
          after = page === undefined || wentOutside(page) ? undefined : await snapshot(page);
        } catch {
          after = undefined;
        }
        reply = { ok: false, error: message, ...(after === undefined ? {} : { page: after }), problems: { console: problems.console.splice(0), errors: problems.errors.splice(0), failedRequests: problems.failedRequests.splice(0) } };
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      busy--;
      touch();
    });
  });
});
rmSync(socket, { force: true });
server.listen(socket, () => {
  writeFileSync(join(dir, "browser.pid"), String(process.pid));
  touch();
});
process.on("SIGTERM", () => void shutdown());
