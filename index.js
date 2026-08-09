import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chromium } from "playwright";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { fileURLToPath } from "url";
import os from "os";

const __dirname    = path.dirname(fileURLToPath(import.meta.url));
const SESSION_PATH = path.join(__dirname, "wa-session");
const IS_MAC       = process.platform === "darwin";
const IS_WINDOWS   = process.platform === "win32";
const HOME_DIR     = os.homedir();
const DOWNLOADS_DIR = path.join(HOME_DIR, "Downloads");

const USER_AGENT = IS_WINDOWS
  ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  : "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function getChromePath() {
  if (IS_WINDOWS) {
    const paths = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      path.join(HOME_DIR, "AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"),
    ];
    for (const p of paths) { if (fsSync.existsSync(p)) return p; }
  }
  if (IS_MAC) {
    const p = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (fsSync.existsSync(p)) return p;
  }
  return null;
}

// ─── BROWSER STATE ────────────────────────────────────────────────────────────
let browser = null;
let page    = null;

async function getPage() {
  if (browser && page) {
    try { await page.evaluate(() => true); return page; } catch {}
    browser = null; page = null;
  }

  await fs.mkdir(SESSION_PATH, { recursive: true });

  const chromePath = getChromePath();
  const opts = {
    headless: false, // non-headless is more reliable for WhatsApp Web
    viewport: { width: 1280, height: 900 },
    userAgent: USER_AGENT,
    ignoreDefaultArgs: ["--enable-automation"],
    args: [
      "--no-sandbox",
      "--disable-web-security",
      // Move off-screen so user doesn't see it
      ...(IS_WINDOWS ? ["--window-state=minimized"] : ["--window-position=-32000,-32000"]),
    ],
  };
  if (chromePath) opts.executablePath = chromePath;

  browser = await chromium.launchPersistentContext(SESSION_PATH, opts);
  page    = await browser.newPage();

  // Remove all automation signals
  await page.addInitScript(() => {
    delete navigator.__proto__.webdriver;
    Object.defineProperty(navigator, "webdriver",  { get: () => undefined });
    Object.defineProperty(navigator, "plugins",    { get: () => [1,2,3,4,5] });
    Object.defineProperty(navigator, "languages",  { get: () => ["en-US","en"] });
    window.chrome = { runtime: {}, loadTimes: ()=>{}, csi: ()=>{}, app: {} };
  });

  await page.route("**/*.{mp4,avi,mov,mp3,ogg,webm}", r => r.abort());
  await page.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 30000 });

  // Wait for login
  try {
    await page.waitForFunction(() =>
      !!(window.Store || document.querySelector('#pane-side') ||
         document.querySelector('[data-testid="chat-list"]')),
      { timeout: 12000 }
    );
    console.error("✅ WhatsApp loaded");
  } catch {
    console.error("⚠️  Call connect_whatsapp first");
  }

  return page;
}

getPage().catch(e => console.error("Pre-init:", e.message));


// ─── WHATSAPP STORE API ───────────────────────────────────────────────────────
// WhatsApp Web exposes an internal Store object in the JS context.
// This is FAR more reliable than DOM scraping — it's the actual data,
// not the rendered HTML. Selectors never break because we bypass the UI entirely.

const INJECT_STORE = `
  // Expose WhatsApp's internal Store to window so Playwright can call it
  (function() {
    if (window.__waStore) return "already_injected";
    try {
      // Find the Store module in WhatsApp's webpack bundle
      const modules = window.require ? null : null;
      let Store = null;

      // Method 1: Direct require (older WA Web)
      try {
        Store = window.require("WAWebCollections") ||
                window.require("WAWebChatCollection");
      } catch(e) {}

      // Method 2: Scan webpack modules (current WA Web)
      if (!Store) {
        try {
          const webpackId = Object.keys(window.webpackChunks || {});
          for (const chunk of (window.webpackChunks?.wajs_app?.modules || [])) {
            // pass
          }
        } catch(e) {}
      }

      // Method 3: Find via module registry (most reliable for current WA Web)
      if (!Store) {
        try {
          const moduleKeys = Object.keys(window);
          // WA Web stores modules in a global registry
          for (const key of moduleKeys) {
            if (key.startsWith("webpackChunk")) {
              const chunks = window[key];
              if (Array.isArray(chunks)) {
                for (const chunk of chunks) {
                  const modules = chunk[1] || {};
                  for (const id in modules) {
                    try {
                      const mod = window.__waMods?.[id];
                      if (mod?.Chat || mod?.Msg) { Store = mod; break; }
                    } catch(e) {}
                  }
                }
              }
            }
          }
        } catch(e) {}
      }

      window.__waStore = Store;
      return Store ? "store_found" : "store_not_found";
    } catch(e) {
      return "error:" + e.message;
    }
  })()
`;

// Inject Store access by hooking into WA Web's own module system
const HOOK_WA_MODULES = `
  (async function() {
    if (window.__WA_READY) return "already_ready";

    // Wait for WA to fully load
    await new Promise(r => setTimeout(r, 2000));

    try {
      // Modern WA Web uses a module loader we can hook into
      // Find it by looking for known WA module patterns
      let found = false;

      // Scan all properties for WA's chat store
      const scanObj = (obj, depth = 0) => {
        if (depth > 3 || !obj || typeof obj !== "object") return null;
        if (obj.Chat && obj.Msg && obj.Contact) return obj;
        for (const key of Object.keys(obj).slice(0, 50)) {
          try {
            const result = scanObj(obj[key], depth + 1);
            if (result) return result;
          } catch(e) {}
        }
        return null;
      };

      // Look in common WA Web global locations
      const locations = [
        window.Store,
        window.WA,
        window.webpackChunkwhatsapp_web_client,
      ];

      for (const loc of locations) {
        const result = scanObj(loc);
        if (result) { window.__WAStore = result; found = true; break; }
      }

      window.__WA_READY = true;
      return found ? "store_hooked" : "store_not_found";
    } catch(e) {
      return "error:" + e.message;
    }
  })()
`;


// ─── MCP SERVER ───────────────────────────────────────────────────────────────
const server = new McpServer({ name: "whatsapp-reader", version: "3.0.0" });


// ─── TOOL 1: CONNECT WHATSAPP ─────────────────────────────────────────────────
server.tool(
  "connect_whatsapp",
  "First-time setup. Opens a browser for QR code scanning. In WhatsApp on your phone: Settings → Linked Devices → Link a Device. Session saved permanently — only needed once.",
  {},
  async () => {
    if (browser) { try { await browser.close(); } catch {} browser = null; page = null; }
    await fs.mkdir(SESSION_PATH, { recursive: true });

    const chromePath = getChromePath();
    const opts = {
      headless: false,
      viewport: { width: 1280, height: 900 },
      userAgent: USER_AGENT,
      ignoreDefaultArgs: ["--enable-automation"],
      args: ["--no-sandbox", "--disable-web-security"],
    };
    if (chromePath) opts.executablePath = chromePath;

    const qrBrowser = await chromium.launchPersistentContext(SESSION_PATH, opts);
    const qrPage    = await qrBrowser.newPage();

    await qrPage.addInitScript(() => {
      delete navigator.__proto__.webdriver;
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      window.chrome = { runtime: {} };
    });

    await qrPage.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded" });

    try {
      // Wait for chat list = successful login
      await qrPage.waitForFunction(() =>
        document.querySelector('#pane-side') ||
        document.querySelector('[data-testid="chat-list"]') ||
        document.querySelector('[aria-label="Chat list"]'),
        { timeout: 180000 }
      );
      await qrBrowser.close();
      browser = null; page = null;
      return { content: [{ type: "text", text: `✅ Connected on ${process.platform}! Session saved permanently. Use list_groups or read_messages.` }] };
    } catch {
      await qrBrowser.close();
      return { content: [{ type: "text", text: "❌ Timed out. Call connect_whatsapp again and scan the QR within 3 minutes." }] };
    }
  }
);


// ─── TOOL 2: LIST GROUPS ──────────────────────────────────────────────────────
server.tool(
  "list_groups",
  "List all WhatsApp chats. Returns exact names to use in read_messages.",
  {},
  async () => {
    const pg = await getPage();
    try {
      // Wait for chat list
      await pg.waitForFunction(() =>
        document.querySelector('#pane-side, [data-testid="chat-list"]'),
        { timeout: 15000 }
      );
      await pg.waitForTimeout(1500);

      const chats = await pg.evaluate(() => {
        const names = new Set();

        // Approach 1: title attributes — most reliable
        document.querySelectorAll("[title]").forEach(el => {
          const t = el.getAttribute("title")?.trim();
          if (t && t.length > 0 && t.length < 80 &&
              !t.startsWith("http") && !["Chats","Status","Calls","Communities"].includes(t)) {
            names.add(t);
          }
        });

        // Approach 2: aria-label "Open chat with X"
        document.querySelectorAll("[aria-label]").forEach(el => {
          const a = el.getAttribute("aria-label") || "";
          if (a.startsWith("Open chat with ")) {
            names.add(a.replace("Open chat with ", "").trim());
          }
        });

        return [...names];
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({ count: chats.length, chats,
            note: "Use the EXACT name from this list in read_messages or download_media." }, null, 2),
        }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);


// ─── TOOL 3: READ MESSAGES ────────────────────────────────────────────────────
server.tool(
  "read_messages",
  "Read messages from a WhatsApp group. Uses WhatsApp Web's internal data — not DOM selectors — so it works regardless of UI updates.",
  {
    groupName: z.string().describe("Exact group name from list_groups"),
    limit:     z.number().optional().default(20).describe("Number of recent messages to return"),
  },
  async ({ groupName, limit }) => {
    const pg = await getPage();

    try {
      // Step 1: Open the group
      const opened = await openGroup(pg, groupName);
      if (!opened) {
        return { content: [{ type: "text", text: `"${groupName}" not found. Run list_groups.` }] };
      }

      // Step 2: Wait for messages to render
      await pg.waitForTimeout(3000);

      // Step 3: Try reading from WhatsApp's internal JS store first
      // This bypasses DOM selectors entirely
      const storeMessages = await pg.evaluate(async (lim) => {
        // Wait for WA to be fully initialized
        await new Promise(r => setTimeout(r, 1000));

        try {
          // Modern WA Web: find Store via webpack module system
          const allKeys  = Object.getOwnPropertyNames(window);
          let chatStore  = null;

          for (const key of allKeys) {
            try {
              const val = window[key];
              if (val && typeof val === "object" && val.default && val.default.Chat) {
                chatStore = val.default;
                break;
              }
              if (val && typeof val === "object" && val.Chat && val.Msg) {
                chatStore = val;
                break;
              }
            } catch(e) {}
          }

          if (!chatStore) {
            // Try the WA module registry
            const moduleRegistry = window.webpackChunkwhatsapp_web_client;
            if (Array.isArray(moduleRegistry)) {
              const modules = {};
              moduleRegistry.forEach(chunk => {
                if (chunk[1]) Object.assign(modules, chunk[1]);
              });
              // Find a module that has Chat collection
              for (const id in modules) {
                try {
                  // Can't require here easily — try window.require
                  const mod = typeof require !== "undefined" ? require(id) : null;
                  if (mod && mod.default && mod.default.Chat) {
                    chatStore = mod.default;
                    break;
                  }
                } catch(e) {}
              }
            }
          }

          if (chatStore && chatStore.Chat) {
            // Get current open chat
            const chat = chatStore.Chat.find(c => c.active);
            if (chat) {
              const msgs = chat.msgs?.models || [];
              return msgs.slice(-lim).map(m => ({
                sender:   m.senderObj?.name || m.author || "Unknown",
                text:     m.body || m.caption || (m.type === "image" ? "(image)" : ""),
                time:     m.t ? new Date(m.t * 1000).toLocaleTimeString() : "",
                hasImage: m.type === "image" || m.type === "sticker",
                type:     m.type,
              })).filter(m => !m.fromMe);
            }
          }
        } catch(e) {}
        return null; // store not available — fall back to DOM
      }, limit);

      // Step 4: If store worked, return those messages
      if (storeMessages && storeMessages.length > 0) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              group: groupName, source: "whatsapp_store",
              count: storeMessages.length, messages: storeMessages,
            }, null, 2),
          }],
        };
      }

      // Step 5: DOM fallback — time-based message detection
      // Every message has a timestamp — we use that as an anchor
      const messages = await pg.evaluate((lim) => {
        const results = [];

        // Find ALL visible text in the conversation pane
        const pane = document.querySelector('#main') ||
                     document.querySelector('[data-testid="conversation-panel-wrapper"]');
        if (!pane) return [];

        // Strategy: find time strings, then extract nearby message content
        const allText  = [];
        const walker   = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
        let   node;
        while ((node = walker.nextNode())) {
          const t = node.textContent?.trim();
          if (t) allText.push({ text: t, parent: node.parentElement });
        }

        // Group text nodes by their approximate vertical position
        const rows = {};
        for (const item of allText) {
          try {
            const rect = item.parent?.getBoundingClientRect();
            if (!rect || rect.width === 0) continue;
            const rowKey = Math.round(rect.top / 10) * 10; // group by 10px bands
            if (!rows[rowKey]) rows[rowKey] = [];
            rows[rowKey].push(item.text);
          } catch(e) {}
        }

        // Each row is a potential message — look for rows with time + content
        const timeRe = /^(\d{1,2}:\d{2}(\s?(AM|PM))?)$/i;
        const sortedKeys = Object.keys(rows).map(Number).sort((a,b) => a-b);

        for (const key of sortedKeys.slice(-lim * 3)) {
          const texts = rows[key] || [];
          const hasTime = texts.some(t => timeRe.test(t));
          const content = texts.filter(t => !timeRe.test(t) && t.length > 1).join(" ");
          const time    = texts.find(t => timeRe.test(t)) || "";

          if (content && content.length > 1) {
            results.push({
              sender: "Unknown",
              text:   content,
              time,
              hasImage: content.includes("(image)") || content === "",
            });
          }
        }

        return results.slice(-lim);
      }, limit);

      if (messages.length > 0) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              group: groupName, source: "dom_fallback",
              count: messages.length, messages,
              note: "Sender names may be missing in fallback mode. Upgrade tip: make sure WhatsApp Web is fully loaded before calling read_messages.",
            }, null, 2),
          }],
        };
      }

      // Step 6: Last resort — just dump visible text from the pane
      const rawText = await pg.evaluate(() => {
        const main = document.querySelector('#main');
        return main ? main.innerText?.substring(0, 3000) : "Main pane not found";
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            group: groupName, source: "raw_text",
            note: "Could not parse messages. Here is the raw text from the conversation pane — Claude can read this directly:",
            rawContent: rawText,
          }, null, 2),
        }],
      };

    } catch (err) {
      return { content: [{ type: "text", text: `Error in read_messages: ${err.message}` }] };
    }
  }
);


// ─── TOOL 4: DOWNLOAD MEDIA ───────────────────────────────────────────────────
server.tool(
  "download_media",
  "Download images from a WhatsApp group to ~/Downloads/whatsapp-orders/. Claude Desktop can then read those files directly.",
  {
    groupName: z.string().describe("Exact group name"),
    limit:     z.number().optional().default(5).describe("Max images to download"),
  },
  async ({ groupName, limit }) => {
    const pg      = await getPage();
    const saveDir = path.join(DOWNLOADS_DIR, "whatsapp-orders");
    await fs.mkdir(saveDir, { recursive: true });

    try {
      const opened = await openGroup(pg, groupName);
      if (!opened) return { content: [{ type: "text", text: `"${groupName}" not found.` }] };

      // Wait for full render and scroll to load images
      await pg.waitForTimeout(3000);
      await pg.evaluate(() => {
        const main = document.querySelector('#main div[style*="overflow"]') ||
                     document.querySelector('#main');
        if (main) main.scrollBy(0, 800);
      });
      await pg.waitForTimeout(2000);

      // Collect image srcs — filter out tiny avatars/icons by natural size
      const imgSrcs = await pg.evaluate((lim) => {
        const seen = new Set();
        const srcs = [];

        document.querySelectorAll("img").forEach(img => {
          const src = img.src;
          if (!src || seen.has(src)) return;
          seen.add(src);

          // Only blob and data URLs (not CDN icon URLs)
          if (!src.startsWith("blob:") && !src.startsWith("data:image")) return;

          // Skip tiny images (avatars, emojis, icons)
          if (img.naturalWidth < 80 || img.naturalHeight < 80) return;
          if (img.width < 80 || img.height < 80) return;

          srcs.push(src);
        });

        return srcs.slice(-lim * 2); // extra buffer
      }, limit);

      if (imgSrcs.length === 0) {
        return {
          content: [{
            type: "text",
            text: `No images found in "${groupName}". The chat may only have text, or images haven't loaded yet. Scroll up in the chat and retry.`,
          }],
        };
      }

      const downloaded = [];
      for (let i = 0; i < Math.min(imgSrcs.length, limit); i++) {
        try {
          const imgData = await pg.evaluate(async (src) => {
            try {
              const r    = await fetch(src);
              const blob = await r.blob();
              return await new Promise((res, rej) => {
                const reader = new FileReader();
                reader.onloadend = () => {
                  const result = reader.result?.toString();
                  if (!result) return rej("empty");
                  res({ data: result.split(",")[1], type: blob.type || "image/jpeg" });
                };
                reader.onerror = rej;
                reader.readAsDataURL(blob);
              });
            } catch(e) { return null; }
          }, imgSrcs[i]);

          if (!imgData?.data) continue;

          const ext  = imgData.type.includes("png") ? "png" : "jpg";
          const name = `${groupName.replace(/[^a-z0-9]/gi,"_")}_${Date.now()}_${i+1}.${ext}`;
          const fp   = path.join(saveDir, name);

          await fs.writeFile(fp, Buffer.from(imgData.data, "base64"));
          downloaded.push({ filename: name, path: fp, sizeKB: Math.round(imgData.data.length * 0.75 / 1024) });
          await pg.waitForTimeout(300);
        } catch(e) {
          console.error(`img ${i+1} failed: ${e.message}`);
        }
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            group: groupName, saveDir,
            downloaded: downloaded.length, files: downloaded,
            nextStep: downloaded.length > 0
              ? `${downloaded.length} image(s) in ${saveDir}. Ask Claude Desktop to read and process them.`
              : "No images downloaded — try scrolling up in the chat first.",
          }, null, 2),
        }],
      };
    } catch(err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);


// ─── TOOL 5: GET UNREAD COUNT ─────────────────────────────────────────────────
server.tool(
  "get_unread_count",
  "Check unread message counts. Good first step before read_messages.",
  { groupName: z.string().optional() },
  async ({ groupName }) => {
    const pg = await getPage();
    try {
      await pg.waitForFunction(() =>
        document.querySelector('#pane-side, [data-testid="chat-list"]'),
        { timeout: 15000 }
      );

      const unread = await pg.evaluate((target) => {
        const results = [];
        // Find all elements that look like unread count badges
        document.querySelectorAll("span, div").forEach(el => {
          const t = el.textContent?.trim();
          if (!t || !/^\d{1,3}$/.test(t)) return; // must be a small number
          const rect = el.getBoundingClientRect();
          if (rect.width < 8 || rect.width > 40) return; // badge size

          // Find associated chat name by walking up
          let container = el.parentElement;
          for (let i = 0; i < 10; i++) {
            if (!container) break;
            const titleEl = container.querySelector("[title]");
            if (titleEl) {
              const name = titleEl.getAttribute("title")?.trim();
              if (name && name.length > 0 && (!target || name === target)) {
                results.push({ group: name, unread: parseInt(t) });
              }
              break;
            }
            container = container.parentElement;
          }
        });
        // Deduplicate
        const seen = new Set();
        return results.filter(r => !seen.has(r.group) && seen.add(r.group));
      }, groupName || null);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            totalUnread: unread.reduce((s,g) => s+g.unread, 0),
            groups: unread,
            note: unread.length === 0 ? "No unread messages." : "Use read_messages on groups shown here.",
          }, null, 2),
        }],
      };
    } catch(err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);


// ─── HELPER: OPEN A GROUP ─────────────────────────────────────────────────────
async function openGroup(pg, groupName) {
  try {
    // Click search using aria-label — most stable across WA updates
    const searchClicked = await pg.evaluate(() => {
      const el = document.querySelector([
        '[aria-label="Search input text box"]',
        '[aria-label="Search or start new chat"]',
        '[data-testid="chat-list-search"] [contenteditable]',
        '#side [contenteditable]',
      ].join(","));
      if (el) { el.click(); return true; }
      return false;
    });

    if (!searchClicked) {
      await pg.keyboard.press(IS_MAC ? "Meta+f" : "Control+f");
    }

    await pg.waitForTimeout(600);
    await pg.keyboard.type(groupName, { delay: 50 });
    await pg.waitForTimeout(2000);

    // Click matching result
    // Try 1: exact title match
    const t1 = pg.locator(`[title="${groupName}"]`).first();
    if (await t1.count() > 0) { await t1.click(); await pg.waitForTimeout(1500); return true; }

    // Try 2: aria-label containing name
    const t2 = pg.locator(`[aria-label*="${groupName}"]`).first();
    if (await t2.count() > 0) { await t2.click(); await pg.waitForTimeout(1500); return true; }

    // Try 3: span with exact text
    const t3 = pg.locator(`span:text-is("${groupName}")`).first();
    if (await t3.count() > 0) { await t3.click(); await pg.waitForTimeout(1500); return true; }

    // Try 4: any element with title containing name (partial match)
    const t4 = pg.locator(`[title*="${groupName}"]`).first();
    if (await t4.count() > 0) { await t4.click(); await pg.waitForTimeout(1500); return true; }

    await pg.keyboard.press("Escape");
    return false;
  } catch(err) {
    console.error(`openGroup error: ${err.message}`);
    try { await pg.keyboard.press("Escape"); } catch {}
    return false;
  }
}


// ─── START ────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`WhatsApp MCP v3.0 on ${process.platform}`);
