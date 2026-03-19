/**
 * content.js — LinkedIn Noise Filter
 *
 * Responsibilities:
 *  1. Hide job cards whose company is on the blocklist.
 *  2. Hide job cards whose title / description contains a scam keyword.
 *  3. Inject a 🚫 button next to every company name on job cards.
 *  4. Inject a “Block Company” button on LinkedIn company profile pages.
 *  5. Re-run on every DOM mutation (infinite scroll support via MutationObserver).
 *  6. Listen for BLOCK_COMPANY messages from background.js (context-menu flow).
 */

"use strict";

// ---------------------------------------------------------------------------
// LinkedIn DOM selectors
//
// LinkedIn uses two layouts depending on page / A/B test:
//
//  [LEGACY]  Card = .job-card-container  (semantic BEM classes)
//  [NEW]     Card = a[href*="currentJobId"]  (obfuscated atomic classes)
//
// For the NEW layout, class names change every deploy, so we use a
// paragraph-order heuristic instead of class names for company/title.
// ---------------------------------------------------------------------------
const SEL_CARD = [
  'a[href*="currentJobId"]', // new LinkedIn SPA card (2024+)
  ".job-card-container", // legacy main card wrapper
  ".jobs-job-board-list__item", // legacy list-view item
  ".scaffold-layout__list-item", // legacy alternate wrapper
].join(", ");

// Legacy class-based selectors for company name (kept as fallback).
const SEL_COMPANY = [
  ".job-card-container__company-name",
  ".artdeco-entity-lockup__subtitle",
  ".job-card-list__subtitle",
  '[data-tracking-control-name="public_jobs_jserp-module_job-result-card-subtitle"]',
];

// Legacy class-based selectors for job title (kept as fallback).
const SEL_TITLE = [
  ".job-card-list__title",
  ".job-card-container__link",
  ".artdeco-entity-lockup__title",
];

// Bullet separators LinkedIn renders between metadata paragraphs.
const BULLET_SEPARATORS = new Set(["•", " • ", "·", " · "]);

// Attribute we stamp on cards we have already processed, to avoid duplicate buttons.
const PROCESSED_ATTR = "data-noise-filter-processed";

// Selector for LinkedIn main-feed activity posts.
// Each feed post is wrapped in a div with data-id="urn:li:activity:..."
const SEL_FEED_POST = 'div[data-id^="urn:li:activity"]';

// ---------------------------------------------------------------------------
// State — refreshed on every scan cycle from chrome.storage.local
// ---------------------------------------------------------------------------
let blockedCompanies = []; // lower-cased for comparison
let blockedKeywords = []; // lower-cased for comparison
let hidePromoted = false;

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

/** Read the latest blocklist and settings from storage and update module-level state. */
function loadBlockedData() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      { blockedCompanies: [], blockedKeywords: [], hidePromoted: false },
      (data) => {
        blockedCompanies = data.blockedCompanies.map((c) =>
          c.toLowerCase().trim(),
        );
        blockedKeywords = data.blockedKeywords.map((k) =>
          k.toLowerCase().trim(),
        );
        hidePromoted = data.hidePromoted;
        resolve();
      },
    );
  });
}

/**
 * Append a company name to the persistent blocklist (deduplicates).
 * @param {string} company
 */
function addCompanyToBlocklist(company) {
  const trimmed = company.trim();
  if (!trimmed) return;
  chrome.storage.local.get({ blockedCompanies: [] }, (data) => {
    const list = data.blockedCompanies;
    if (!list.map((c) => c.toLowerCase()).includes(trimmed.toLowerCase())) {
      list.push(trimmed);
      chrome.storage.local.set({ blockedCompanies: list });
    }
  });
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

/**
 * Extract text from the first matching selector in a parent element.
 * Used only for the legacy LinkedIn layout.
 * @param {Element} parent
 * @param {string[]} selectors
 * @returns {string}
 */
function getText(parent, selectors) {
  for (const sel of selectors) {
    const el = parent.querySelector(sel);
    if (el && el.textContent.trim()) {
      return el.textContent.trim();
    }
  }
  return "";
}

/**
 * Extract job title, company name, and the company <p> element from a card.
 *
 * Strategy:
 *  1. Try legacy BEM class selectors (old LinkedIn layout).
 *  2. Fall back to paragraph-order heuristic for the new obfuscated layout:
 *     LinkedIn renders: p[title], p[company], p[•], p[location], p[•], p[salary]
 *     We skip bullet separators and use positional order.
 *  3. As a last resort, parse the title from the dismiss button's aria-label.
 *
 * @param {Element} card
 * @returns {{ title: string, company: string, companyEl: Element|null }}
 */
function extractCardInfo(card) {
  // --- 1. Try legacy class-based selectors ---
  const legacyCompany = getText(card, SEL_COMPANY);
  const legacyTitle = getText(card, SEL_TITLE);
  if (legacyCompany || legacyTitle) {
    let companyEl = null;
    for (const sel of SEL_COMPANY) {
      companyEl = card.querySelector(sel);
      if (companyEl) break;
    }
    return { title: legacyTitle, company: legacyCompany, companyEl };
  }

  // --- 2. Paragraph-order heuristic for new obfuscated-class layout ---
  // Filter <p> tags to only meaningful content (drop bullet separators).
  const contentParas = Array.from(card.querySelectorAll("p")).filter((p) => {
    const t = p.textContent.trim();
    return t && !BULLET_SEPARATORS.has(t);
  });
  // contentParas[0] = job title, contentParas[1] = company name
  const titleEl = contentParas[0] || null;
  const companyEl = contentParas[1] || null;

  // --- 3. Dismiss-button aria-label as title fallback: "Dismiss {title} job" ---
  const dismissBtn = card.querySelector('button[aria-label^="Dismiss "]');
  const btnTitle = dismissBtn
    ? dismissBtn
        .getAttribute("aria-label")
        .replace(/^Dismiss\s+/i, "")
        .replace(/\s+job$/i, "")
        .trim()
    : "";

  return {
    title: titleEl?.textContent.trim() || btnTitle,
    company: companyEl?.textContent.trim() || "",
    companyEl,
  };
}

/**
 * Detect whether a card is a promoted/sponsored posting.
 * Works for both the legacy BEM layout and the new obfuscated-class layout.
 * @param {Element} card
 * @returns {boolean}
 */
function isPromotedCard(card) {
  // Legacy layout: footer list items such as .job-card-container__footer-item
  const footerItems = card.querySelectorAll(".job-card-container__footer-item");
  for (const li of footerItems) {
    if (li.textContent.trim().toLowerCase() === "promoted") return true;
  }
  // New obfuscated-class layout: "Promoted" appears in a standalone <p> tag.
  const paras = card.querySelectorAll("p");
  for (const p of paras) {
    if (p.textContent.trim().toLowerCase() === "promoted") return true;
  }
  return false;
}

/**
 * Determine whether a job card should be hidden based on current blocklists.
 * @param {Element} card
 * @returns {boolean}
 */
function shouldHideCard(card) {
  const { title, company } = extractCardInfo(card);
  const companyLC = company.toLowerCase();
  const titleLC = title.toLowerCase();

  // Also check any aria-label / data attribute on the card element itself.
  const cardAttr = (
    card.getAttribute("aria-label") ||
    card.getAttribute("data-job-title") ||
    ""
  ).toLowerCase();

  const fullText = `${titleLC} ${cardAttr}`;

  // Check promoted filter
  if (hidePromoted && isPromotedCard(card)) return true;

  // Check company blocklist
  if (companyLC && blockedCompanies.some((b) => companyLC.includes(b)))
    return true;

  // Check keyword blocklist against title + card attributes
  if (blockedKeywords.some((kw) => fullText.includes(kw))) return true;

  return false;
}

/**
 * Inject the 🚫 block button next to the company name element in a card.
 * No-ops if already injected or company element not found.
 * @param {Element} card
 */
function injectBlockButton(card) {
  // Resolve the company element using the same unified extractor.
  const { companyEl } = extractCardInfo(card);
  if (!companyEl) return;
  if (companyEl.querySelector(".noise-filter-block-btn")) return; // already injected

  const btn = document.createElement("button");
  btn.className = "noise-filter-block-btn";
  btn.title = "Block this company";
  btn.textContent = "🚫";
  btn.style.cssText = [
    "display:inline-flex",
    "align-items:center",
    "justify-content:center",
    "margin-left:6px",
    "padding:0 3px",
    "background:transparent",
    "border:none",
    "cursor:pointer",
    "font-size:12px",
    "line-height:1",
    "opacity:0.55",
    "transition:opacity 0.15s",
    "vertical-align:middle",
  ].join(";");

  btn.addEventListener("mouseenter", () => (btn.style.opacity = "1"));
  btn.addEventListener("mouseleave", () => (btn.style.opacity = "0.55"));

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const companyName = companyEl.textContent.replace("🚫", "").trim();
    if (!companyName) return;
    const confirmed = window.confirm(
      `Block all jobs from "${companyName}"?\n\nThis company will be added to your blocklist.`,
    );
    if (!confirmed) return;
    addCompanyToBlocklist(companyName);
    blockedCompanies.push(companyName.toLowerCase()); // update in-memory state immediately
    hideCard(card);
  });

  companyEl.appendChild(btn);
}

/**
 * Hide a job card by setting display:none.
 * @param {Element} card
 */
function hideCard(card) {
  card.style.display = "none";
}

// ---------------------------------------------------------------------------
// Company profile page — block button in org-top-card
// ---------------------------------------------------------------------------

/**
 * Returns true when the current page is a LinkedIn company profile.
 * Matches: /company/<slug>/**
 */
function isCompanyPage() {
  return /^\/company\/[^/]+/.test(location.pathname);
}

/** * If the current company page belongs to a blocked company, cover the entire
 * page content with a blurred overlay and a "You blocked this company" notice.
 * The user can click "See Anyway" to dismiss the overlay.
 * No-ops if already injected or not a blocked company page.
 */
function injectBlockedCompanyOverlay() {
  if (!isCompanyPage()) return;
  if (document.getElementById("noise-filter-blocked-overlay")) return;

  // Resolve company name from the org-top-card h1.
  const h1 = document.querySelector(".org-top-card-summary__title");
  if (!h1) return; // not rendered yet

  const companyName = (h1.getAttribute("title") || h1.textContent).trim();
  if (!companyName) return;

  // Check if this company is on the blocklist.
  if (!blockedCompanies.some((b) => companyName.toLowerCase().includes(b)))
    return;

  // --- Build overlay ---
  const overlay = document.createElement("div");
  overlay.id = "noise-filter-blocked-overlay";
  overlay.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:99999",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "justify-content:center",
    "gap:16px",
    "background:rgba(255,255,255,0.18)",
    "backdrop-filter:blur(18px)",
    "-webkit-backdrop-filter:blur(18px)",
    "pointer-events:all",
  ].join(";");

  // Card
  const card = document.createElement("div");
  card.style.cssText = [
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "gap:14px",
    "background:rgba(255,255,255,0.92)",
    "border:1px solid rgba(0,0,0,0.10)",
    "border-radius:16px",
    "padding:36px 48px",
    "box-shadow:0 8px 40px rgba(0,0,0,0.18)",
    "max-width:420px",
    "text-align:center",
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
  ].join(";");

  const icon = document.createElement("div");
  icon.textContent = "🚫";
  icon.style.cssText = "font-size:48px;line-height:1;";

  const title = document.createElement("p");
  title.textContent = "You blocked this company";
  title.style.cssText = [
    "margin:0",
    "font-size:20px",
    "font-weight:700",
    "color:#1a1a1a",
  ].join(";");

  const sub = document.createElement("p");
  sub.textContent = `"${companyName}" is on your blocklist.`;
  sub.style.cssText = ["margin:0", "font-size:14px", "color:#555"].join(";");

  const seeBtn = document.createElement("button");
  seeBtn.type = "button";
  seeBtn.textContent = "See Anyway";
  seeBtn.style.cssText = [
    "margin-top:6px",
    "padding:10px 28px",
    "background:#0a66c2",
    "color:#fff",
    "border:none",
    "border-radius:24px",
    "font-size:15px",
    "font-weight:600",
    "font-family:inherit",
    "cursor:pointer",
    "transition:background 0.15s",
  ].join(";");
  seeBtn.addEventListener("mouseenter", () => {
    seeBtn.style.background = "#004182";
  });
  seeBtn.addEventListener("mouseleave", () => {
    seeBtn.style.background = "#0a66c2";
  });
  seeBtn.addEventListener("click", () => {
    overlay.remove();
  });

  card.append(icon, title, sub, seeBtn);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
}

/** * Inject a "Block this Company" button inside the company profile header.
 * Uses `.org-top-card-primary-actions__inner` as the insertion point so it
 * sits naturally next to Follow / Message.
 * No-ops if already injected or the actions container isn’t in the DOM yet.
 */
function injectCompanyPageBlockButton() {
  if (!isCompanyPage()) return;
  if (document.getElementById("noise-filter-org-block-btn")) return; // already present

  // Company name — stable BEM selector on both old and new org-top-card layouts.
  const h1 = document.querySelector(".org-top-card-summary__title");
  if (!h1) return; // not rendered yet

  const companyName = h1.getAttribute("title") || h1.textContent.trim();
  if (!companyName) return;

  // Actions bar — where Follow/Message live.
  const actionsInner = document.querySelector(
    ".org-top-card-primary-actions__inner",
  );
  if (!actionsInner) return;

  const btn = document.createElement("button");
  btn.id = "noise-filter-org-block-btn";
  btn.type = "button";
  btn.textContent = "🚫 Block Company";
  btn.style.cssText = [
    "display:inline-flex",
    "align-items:center",
    "gap:6px",
    "margin-left:8px",
    "padding:6px 14px",
    "background:transparent",
    "border:1px solid #c0392b",
    "border-radius:20px",
    "color:#c0392b",
    "font-size:14px",
    "font-weight:600",
    "font-family:inherit",
    "cursor:pointer",
    "transition:background 0.15s,color 0.15s",
    "white-space:nowrap",
    "vertical-align:middle",
  ].join(";");

  btn.addEventListener("mouseenter", () => {
    btn.style.background = "#c0392b";
    btn.style.color = "#fff";
  });
  btn.addEventListener("mouseleave", () => {
    btn.style.background = "transparent";
    btn.style.color = "#c0392b";
  });

  btn.addEventListener("click", () => {
    const confirmed = window.confirm(
      `Block all jobs from "${companyName}"?\n\nThis company will be added to your blocklist.`,
    );
    if (!confirmed) return;
    addCompanyToBlocklist(companyName);
    blockedCompanies.push(companyName.toLowerCase());
    // Visual feedback: mark the button as blocked
    btn.textContent = "✅ Blocked";
    btn.style.cssText = btn.style.cssText
      .replace("#c0392b", "#27ae60")
      .replace("cursor:pointer", "cursor:default");
    btn.disabled = true;
  });

  actionsInner.appendChild(btn);
}

// ---------------------------------------------------------------------------
// Feed post helpers
// ---------------------------------------------------------------------------

/**
 * Extract the poster/company name from a LinkedIn feed post.
 * Primary source: aria-hidden span inside .update-components-actor__title
 * Fallback: aria-label on .update-components-actor__meta-link (strip "View: " prefix)
 * @param {Element} post — div[data-id^="urn:li:activity"]
 * @returns {string}
 */
function getFeedActorName(post) {
  // Primary: the visible name span inside the title block
  const nameSpan = post.querySelector(
    '.update-components-actor__title .update-components-actor__single-line-truncate span[aria-hidden="true"]',
  );
  if (nameSpan) {
    const name = nameSpan.textContent.trim();
    if (name) return name;
  }

  // Fallback: parse aria-label="View: NAME ..."
  const metaLink = post.querySelector(".update-components-actor__meta-link");
  if (metaLink) {
    const label = metaLink.getAttribute("aria-label") || "";
    // Strip leading "View: " or "View "
    const stripped = label.replace(/^View:\s*/i, "").replace(/^View\s+/i, "");
    // Take text up to the first occurrence of a follower count digit, degree marker,
    // or keywords that follow the name.
    const match = stripped.match(
      /^(.+?)(?:\s+\d|\s+Following|\s+Premium|\s+Verified|\s+1st|\s+2nd|\s+3rd)/i,
    );
    if (match) return match[1].trim();
    // If no suffix matched, take the whole string (may be noisy but better than nothing)
    if (stripped) return stripped.trim();
  }

  return "";
}

/**
 * Detect whether a LinkedIn feed post is marked as Promoted/Sponsored.
 * The "Promoted" text appears in .update-components-actor__sub-description > span[aria-hidden].
 * @param {Element} post
 * @returns {boolean}
 */
function isFeedPostPromoted(post) {
  const subDesc = post.querySelector(
    ".update-components-actor__sub-description",
  );
  if (!subDesc) return false;
  const span = subDesc.querySelector('span[aria-hidden="true"]');
  return span ? span.textContent.trim().toLowerCase() === "promoted" : false;
}

/**
 * Scan all LinkedIn feed posts currently in the DOM.
 * Hides posts from blocked companies and (when enabled) promoted posts.
 */
function scanFeedPosts() {
  document.querySelectorAll(SEL_FEED_POST).forEach((post) => {
    if (post.style.display === "none") return; // already hidden
    // Hide promoted posts if the toggle is on
    if (hidePromoted && isFeedPostPromoted(post)) {
      post.style.display = "none";
      return;
    }
    // Hide posts from blocked companies
    const actorName = getFeedActorName(post).toLowerCase();
    if (actorName && blockedCompanies.some((b) => actorName.includes(b))) {
      post.style.display = "none";
    }
  });
}

// ---------------------------------------------------------------------------
// Core scan
// ---------------------------------------------------------------------------

/**
 * Process a single job card: decide hide/show, inject button.
 * @param {Element} card
 */
function processCard(card) {
  if (shouldHideCard(card)) {
    hideCard(card);
    return; // no point injecting a button on a hidden card
  }
  injectBlockButton(card);
}

/**
 * Scan all job cards currently in the DOM, and inject the company-page
 * block button if we're on a company profile.
 */
function scanAll() {
  // Company profile page: overlay (if blocked) + block button
  injectBlockedCompanyOverlay();
  injectCompanyPageBlockButton();

  const cards = document.querySelectorAll(SEL_CARD);
  cards.forEach((card) => {
    // Avoid double-processing by stamping the card.
    // We still re-check visibility in case blocklist changed since last scan.
    if (card.style.display === "none") return; // already hidden
    processCard(card);
    card.setAttribute(PROCESSED_ATTR, "1");
  });

  // Also filter the main feed
  scanFeedPosts();
}

// ---------------------------------------------------------------------------
// MutationObserver — handles infinite scroll / React re-renders
// ---------------------------------------------------------------------------

let scanPending = false;

/**
 * Debounce scan via setTimeout so skeleton loaders have time to populate
 * with real content before we inspect the DOM.
 */
function scheduleScan() {
  if (scanPending) return;
  scanPending = true;
  setTimeout(() => {
    scanPending = false;
    scanAll();
  }, 300);
}

let lastHref = location.href;

const observer = new MutationObserver(() => {
  // Detect SPA navigations (URL change without a full page reload).
  const currentHref = location.href;
  if (currentHref !== lastHref) {
    lastHref = currentHref;
    // Reset processed stamps so cards on the new view are re-evaluated.
    document
      .querySelectorAll(`[${PROCESSED_ATTR}]`)
      .forEach((el) => el.removeAttribute(PROCESSED_ATTR));
  }
  // Schedule on any mutation — covers attribute/text changes from skeleton loaders.
  scheduleScan();
});

// Also watch for the org-top-card to appear on company profile pages.
// This fires the same scheduleScan which calls injectCompanyPageBlockButton.
// No separate observer needed — scheduleScan handles both paths.

// ---------------------------------------------------------------------------
// Message listener — receives BLOCK_COMPANY from background.js (context menu)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "BLOCK_COMPANY" && message.company) {
    const lc = message.company.toLowerCase().trim();
    if (lc && !blockedCompanies.includes(lc)) {
      blockedCompanies.push(lc);
    }
    // Re-scan to hide any matching cards now visible on the page.
    scanAll();
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

(async function init() {
  // Guard against double-execution (e.g. programmatic re-injection into an
  // already-open tab at extension install time).
  if (window.__noiseFilterInit) return;
  window.__noiseFilterInit = true;

  await loadBlockedData();
  scanAll();

  // Watch the entire document for new job cards (infinite scroll, SPA nav).
  // Fall back to documentElement in the unlikely event body is not yet present.
  const observerRoot = document.body || document.documentElement;
  observer.observe(observerRoot, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href", "class"],
    characterData: true,
  });

  // Also re-scan when storage changes (e.g. popup adds a keyword while jobs page is open).
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local") return;
    if (
      changes.blockedCompanies ||
      changes.blockedKeywords ||
      changes.hidePromoted
    ) {
      await loadBlockedData();
      // If blocklist changed while on a company page, reset the overlay so
      // scanAll() can re-evaluate whether to show or hide it.
      const existingOverlay = document.getElementById(
        "noise-filter-blocked-overlay",
      );
      if (existingOverlay) existingOverlay.remove();
      // Un-hide everything and re-evaluate so removals from the list take effect.
      document.querySelectorAll(SEL_CARD).forEach((card) => {
        if (card.style.display === "none") {
          card.style.display = ""; // restore visibility before re-checking
        }
      });
      // Also un-hide feed posts before re-evaluating
      document.querySelectorAll(SEL_FEED_POST).forEach((post) => {
        if (post.style.display === "none") {
          post.style.display = "";
        }
      });
      scanAll();
    }
  });
})();
