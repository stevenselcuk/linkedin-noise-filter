/**
 * background.js — LinkedIn Noise Filter (Service Worker)
 *
 * Responsibilities:
 *  1. Create the "Block this Company" context menu item on install.
 *  2. Handle context menu click: save selected text to blocklist, then
 *     broadcast a BLOCK_COMPANY message to all active LinkedIn tabs so
 *     the content script hides matching cards without a page reload.
 */

"use strict";

const CONTEXT_MENU_ID = "noise-filter-block-company";

// ---------------------------------------------------------------------------
// Context menu setup
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  // Remove any stale items before creating to avoid duplicate errors on reload.
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: "🚫 Block '%s' on LinkedIn",
      contexts: ["selection"],
      // Only show the item when the user is on LinkedIn
      documentUrlPatterns: ["*://*.linkedin.com/*"],
    });
  });

  // Inject the content script into any LinkedIn tabs that are already open.
  // Without this, open tabs require a manual refresh before the extension works.
  chrome.tabs.query({ url: "*://*.linkedin.com/*" }, (tabs) => {
    for (const tab of tabs) {
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ["content.js"] })
        .catch(() => {
          // Tab may be discarded, navigating, or otherwise unavailable — ignore.
        });
    }
  });
});

// ---------------------------------------------------------------------------
// Context menu click handler
// ---------------------------------------------------------------------------

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;

  const company = (info.selectionText || "").trim();
  if (!company) return;

  // 1. Persist to storage (deduplicated)
  chrome.storage.local.get({ blockedCompanies: [] }, (data) => {
    const list = data.blockedCompanies;
    if (!list.map((c) => c.toLowerCase()).includes(company.toLowerCase())) {
      list.push(company);
      chrome.storage.local.set({ blockedCompanies: list });
    }
  });

  // 2. Broadcast to all LinkedIn tabs so content scripts can react immediately.
  chrome.tabs.query({ url: "*://*.linkedin.com/*" }, (tabs) => {
    for (const linkedInTab of tabs) {
      chrome.tabs
        .sendMessage(linkedInTab.id, {
          type: "BLOCK_COMPANY",
          company: company,
        })
        .catch(() => {
          // Tab might not have the content script loaded yet (e.g. non-job page).
          // Silently ignore — storage already updated, next page load will pick it up.
        });
    }
  });
});
