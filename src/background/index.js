// Clicking the extension icon should open the drawer even if the dropdown injection fails.
// This is the guaranteed fallback entry point.
if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab || !tab.id) return;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "BDS_OPEN_DRAWER" });
    } catch (_) {
      // Content script may not be ready yet (e.g. wrong domain) — ignore
    }
  });
}

const MAX_SKILL_BYTES = 1024 * 1024; // 1 MB
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

const LOCALE_UPDATE_URL =
  "https://raw.githubusercontent.com/Ifaz2611/Deepseek-supervisor-V2/main/static/remote-locales.json";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  // Only accept messages from this extension's content script on DeepSeek.
  if (!isTrustedSender(sender)) return false;

  if (message.type === "BDS_UPDATE_LANGUAGES") {
    fetchPublicText(LOCALE_UPDATE_URL)
      .then(({ text }) => {
        let updates = {};
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            updates = parsed;
          }
        } catch {
          updates = {};
        }
        // Save to storage — the content script's storage listener
        // will pick it up and call i18n.loadUpdatedLocales() there.
        chrome.storage.local.set({ bds_locale_updates: updates || {} });
        chrome.storage.local.set({ bds_locale_update_last_checked: new Date().toLocaleDateString() });
        sendResponse({ success: true });
      })
      .catch((error) => sendResponse({ success: false, error: String(error.message || error) }));
    return true;
  }

  if (message.type === "BDS_RESET_LANGUAGES") {
    chrome.storage.local.remove("bds_locale_updates");
    sendResponse({ success: true });
    return true;
  }

  // ── Fetch remote skill URL ──
  // The content script cannot fetch arbitrary URLs due to CORS.
  // The background service worker is not subject to CORS, so it
  // acts as a proxy to fetch the content and return it.
  if (message.type === "BDS_FETCH_SKILL_URL") {
    const rawUrl = String(message.url || "").trim();
    if (!rawUrl) {
      sendResponse({ success: false, error: "No URL provided." });
      return false;
    }

    const fetchUrl = normalizeSkillUrl(rawUrl);

    fetchPublicText(fetchUrl)
      .then(({ text: rawText, contentType }) => {
        let text = rawText;

        // If HTML, try to extract main text content
        if (contentType.includes("text/html")) {
          text = extractTextFromHtml(text);
        }

        text = text.trim();
        if (!text) {
          sendResponse({ success: false, error: "Fetched content is empty." });
          return;
        }

        // Derive a name from the URL
        const name = deriveSkillName(rawUrl);

        sendResponse({ success: true, name, content: text });
      })
      .catch((err) => {
        sendResponse({ success: false, error: String(err.message || err) });
      });

    return true; // Keep message channel open for async response
  }

  return false;
});

/**
 * Verify that a message comes from this extension's content script running on
 * a DeepSeek page.
 */
function isTrustedSender(sender) {
  if (!sender) return false;
  if (sender.id && chrome.runtime && sender.id !== chrome.runtime.id) return false;
  try {
    const url = new URL(sender.url || sender.origin || "");
    return (
      url.protocol === "https:" &&
      (url.hostname === "chat.deepseek.com" || url.hostname.endsWith(".deepseek.com"))
    );
  } catch {
    return false;
  }
}

function isPrivateHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }

  if (host.includes(":")) {
    if (
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:127.") ||
      host.startsWith("::ffff:10.") ||
      host.startsWith("::ffff:192.168.") ||
      host.startsWith("::ffff:169.254.")
    ) {
      return true;
    }
  }

  return false;
}

function validatePublicHttpUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;
  if (isPrivateHostname(parsed.hostname)) return null;
  return parsed;
}

async function readTextLimited(res, maxBytes) {
  const contentLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("Response is too large.");
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (text.length > maxBytes) throw new Error("Response is too large.");
    return text;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new Error("Response is too large.");
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchPublicText(initialUrl) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsed = validatePublicHttpUrl(currentUrl);
    if (!parsed) {
      throw new Error("Blocked URL: only public http(s) URLs are allowed.");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(parsed.toString(), {
        headers: { Accept: "text/plain, text/markdown, text/html, */*" },
        redirect: "manual",
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) throw new Error(`HTTP ${res.status}: redirect without location`);
        currentUrl = new URL(location, parsed).toString();
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }

      const contentType = res.headers.get("content-type") || "";
      const text = await readTextLimited(res, MAX_SKILL_BYTES);
      return { text, contentType };
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("Request timed out.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error("Too many redirects.");
}

/**
 * Normalize skill URLs:
 * - GitHub repo page → raw README URL
 * - GitHub blob URL → raw content URL
 * - Other URLs → pass through as-is
 */
function normalizeSkillUrl(url) {
  // GitHub blob: https://github.com/user/repo/blob/branch/path → raw
  const blobMatch = url.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/
  );
  if (blobMatch) {
    return `https://raw.githubusercontent.com/${blobMatch[1]}/${blobMatch[2]}/${blobMatch[3]}/${blobMatch[4]}`;
  }

  // GitHub repo root: https://github.com/user/repo → raw README
  const repoMatch = url.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/?$/
  );
  if (repoMatch) {
    return `https://raw.githubusercontent.com/${repoMatch[1]}/${repoMatch[2]}/main/README.md`;
  }

  // Already raw.githubusercontent.com or any other URL — pass through
  return url;
}

/**
 * Derive a human-readable skill name from a URL.
 */
function deriveSkillName(url) {
  try {
    const parsed = new URL(url);
    // GitHub: user/repo
    const ghMatch = parsed.pathname.match(/^\/([^/]+)\/([^/]+)/);
    if (parsed.hostname.includes("github")) {
      if (ghMatch) return `${ghMatch[1]}/${ghMatch[2]}`;
    }
    // Fallback: last path segment or hostname
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length > 0) {
      const last = segments[segments.length - 1];
      return last.replace(/\.(md|txt|html?)$/i, "") || parsed.hostname;
    }
    return parsed.hostname;
  } catch {
    return "Remote Skill";
  }
}

/**
 * Extract readable text from HTML.
 * Strips scripts/styles, then gets textContent.
 */
function extractTextFromHtml(html) {
  try {
    // Use a simple regex-based approach since we don't have DOMParser in SW
    let cleaned = html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[\s\S]*?<\/nav>/gi, "")
      .replace(/<header[\s\S]*?<\/header>/gi, "")
      .replace(/<footer[\s\S]*?<\/footer>/gi, "")
      .replace(/<svg[\s\S]*?<\/svg>/gi, "");

    // Try to find the main/article content
    const mainMatch = cleaned.match(/<(?:main|article)[^>]*>([\s\S]*?)<\/(?:main|article)>/i);
    if (mainMatch) {
      cleaned = mainMatch[1];
    }

    // Convert common elements to text
    cleaned = cleaned
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?(p|div|h[1-6]|li|tr|blockquote)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return cleaned;
  } catch {
    return html;
  }
}
