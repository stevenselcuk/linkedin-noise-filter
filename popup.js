/**
 * popup.js — LinkedIn Noise Filter
 *
 * Manages the popup UI:
 *  - Renders the current blocklists from chrome.storage.local on open.
 *  - Handles Add / Delete for both the company list and keyword list.
 *  - "Clear all" wipes everything after confirmation.
 *  - Updates the footer stat counter after every change.
 */

"use strict";

// ── Storage helpers ──────────────────────────────────────────────────────────

/** Read both lists and settings from storage. */
function getStorage() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      { blockedCompanies: [], blockedKeywords: [], hidePromoted: false },
      (data) => resolve(data),
    );
  });
}

/** Persist both lists to storage (leaves hidePromoted untouched). */
function setStorage(blockedCompanies, blockedKeywords) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ blockedCompanies, blockedKeywords }, resolve);
  });
}

// ── Render helpers ───────────────────────────────────────────────────────────

/**
 * Render a list of string items into a container element.
 * Each item gets a delete (✕) button.
 *
 * @param {HTMLElement} container
 * @param {string[]} items
 * @param {function(number): void} onDelete  — called with the item index
 */
function renderList(container, items, onDelete) {
  container.innerHTML = "";

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Nothing blocked yet.";
    container.appendChild(empty);
    return;
  }

  items.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = "item";

    const text = document.createElement("span");
    text.className = "item-text";
    text.textContent = item;
    text.title = item;

    const del = document.createElement("button");
    del.className = "btn-del";
    del.textContent = "✕";
    del.title = `Remove "${item}"`;
    del.addEventListener("click", () => onDelete(idx));

    row.appendChild(text);
    row.appendChild(del);
    container.appendChild(row);
  });
}

/** Update the footer stat line. */
function updateStats(companies, keywords, promoted) {
  const el = document.getElementById("footer-stats");
  const c = companies.length;
  const k = keywords.length;
  const p = promoted ? " · promoted hidden" : "";
  el.textContent = `${c} compan${c === 1 ? "y" : "ies"} · ${k} keyword${k === 1 ? "" : "s"} blocked${p}`;
}

// ── Main render ──────────────────────────────────────────────────────────────

/** Full re-render of both lists (called after every mutation). */
async function render() {
  const { blockedCompanies, blockedKeywords, hidePromoted } =
    await getStorage();

  // Sync the toggle state
  const toggle = document.getElementById("toggle-promoted");
  if (toggle) toggle.checked = hidePromoted;

  renderList(
    document.getElementById("company-list"),
    blockedCompanies,
    async (idx) => {
      const updated = blockedCompanies.filter((_, i) => i !== idx);
      await setStorage(updated, blockedKeywords);
      render();
    },
  );

  renderList(
    document.getElementById("keyword-list"),
    blockedKeywords,
    async (idx) => {
      const updated = blockedKeywords.filter((_, i) => i !== idx);
      await setStorage(blockedCompanies, updated);
      render();
    },
  );

  updateStats(blockedCompanies, blockedKeywords, hidePromoted);
}

// ── Add handlers ─────────────────────────────────────────────────────────────

/**
 * Generic "add item" handler factory.
 * @param {string} inputId
 * @param {"blockedCompanies"|"blockedKeywords"} storageKey
 */
function makeAddHandler(inputId, storageKey) {
  return async function addItem() {
    const input = document.getElementById(inputId);
    const value = input.value.trim();
    if (!value) return;

    const data = await getStorage();
    const list = data[storageKey];

    // Deduplicate (case-insensitive)
    if (
      list.some((existing) => existing.toLowerCase() === value.toLowerCase())
    ) {
      input.value = "";
      return;
    }

    list.push(value);
    const companies =
      storageKey === "blockedCompanies" ? list : data.blockedCompanies;
    const keywords =
      storageKey === "blockedKeywords" ? list : data.blockedKeywords;

    await setStorage(companies, keywords);
    input.value = "";
    render();
  };
}

// ── Boot ─────────────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {
  // Initial render
  render();

  // Company add
  const addCompany = makeAddHandler("company-input", "blockedCompanies");
  document.getElementById("company-add").addEventListener("click", addCompany);
  document.getElementById("company-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") addCompany();
  });

  // Keyword add
  const addKeyword = makeAddHandler("keyword-input", "blockedKeywords");
  document.getElementById("keyword-add").addEventListener("click", addKeyword);
  document.getElementById("keyword-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") addKeyword();
  });

  // Clear all
  document.getElementById("clear-all").addEventListener("click", async () => {
    const confirmed = window.confirm(
      "Clear all blocked companies and keywords?\n\nThis cannot be undone.",
    );
    if (!confirmed) return;
    await setStorage([], []);
    render();
  });

  // Hide Promoted toggle
  document
    .getElementById("toggle-promoted")
    .addEventListener("change", async (e) => {
      await chrome.storage.local.set({ hidePromoted: e.target.checked });
      // No need to call render() — chrome.storage.onChanged in content.js handles it.
      // But we do update the footer stat.
      render();
    });
});
