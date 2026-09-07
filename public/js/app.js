/* ============================================================
   Technical Delivery Architect — Frontend Logic
   Powered by Work IQ — no Graph API permissions needed.
   ============================================================ */

(function () {
  "use strict";

  // Initialize marked.js
  if (typeof marked !== "undefined") {
    marked.use({ breaks: true, gfm: true });
  }

  // DOM refs
  const userArea = document.getElementById("userArea");
  const loginOverlay = document.getElementById("loginOverlay");
  const meetingList = document.getElementById("meetingList");
  const meetingsLoading = document.getElementById("meetingsLoading");
  const emptyState = document.getElementById("emptyState");
  const transcriptContent = document.getElementById("transcriptContent");
  const transcriptHeader = document.getElementById("transcriptHeader");
  const transcriptBody = document.getElementById("transcriptBody");
  const transcriptLoading = document.getElementById("transcriptLoading");
  const btnRefresh = document.getElementById("btnRefresh");
  const meetingFilter = document.getElementById("meetingFilter");
  const meetingSearch = document.getElementById("meetingSearch");
  const btnSearch = document.getElementById("btnSearch");

  // DOM refs — new: model selector, tabs, plan
  const modelSelector = document.getElementById("modelSelector");
  const btnGeneratePlan = document.getElementById("btnGeneratePlan");
  const btnDownloadReport = document.getElementById("btnDownloadReport");
  const btnDownloadMarkdown = document.getElementById("btnDownloadMarkdown");
  const downloadGroup = document.getElementById("downloadGroup");
  const tabTranscript = document.getElementById("tabTranscript");
  const tabPlan = document.getElementById("tabPlan");
  const transcriptTab = document.getElementById("transcriptTab");
  const planTab = document.getElementById("planTab");
  const planBody = document.getElementById("planBody");
  const planLoading = document.getElementById("planLoading");
  const planLoadingText = document.getElementById("planLoadingText");
  const themeToggle = document.getElementById("themeToggle");

  // Parsed meetings (extracted from Work IQ text)
  let meetings = [];
  let activeMeetingIdx = null;
  let currentTranscriptText = "";
  let currentMeeting = null;
  let currentPlanMarkdown = "";
  let isGeneratingPlan = false;

  // Theme state
  const THEME_KEY = "demo-prep-theme"; // light | dark | system
  let themeMode = "system";

  // DOM refs — login screen
  const btnLogin = document.getElementById("btnLogin");
  const loginStatus = document.getElementById("loginStatus");
  const loginStatusText = document.getElementById("loginStatusText");
  const loginError = document.getElementById("loginError");

  // Stored draw.io XML blocks (shared between renderPlanMarkdown and renderDrawioDiagrams)
  let drawioXmlBlocks = [];

  // Detect if running inside Electron
  const isElectron = !!(window.electronAPI);

  // ===================== Boot =====================
  async function init() {
    initTheme();

    if (isElectron) {
      const status = await window.electronAPI.getAuthStatus();
      if (status.authenticated) {
        loginOverlay.classList.add("hidden");
        showUser(status.name);
        loadMeetings();
        loadModels();
        return;
      }
      loginOverlay.classList.remove("hidden");
      return;
    }

    // Browser fallback
    const me = await api("/api/me");
    if (me.authenticated) {
      loginOverlay.classList.add("hidden");
      showUser(me.name);
      loadMeetings();
      loadModels();
    }
  }

  function initTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark" || saved === "system") {
        themeMode = saved;
      }
    } catch {}

    applyTheme(themeMode);

    if (themeToggle) {
      themeToggle.addEventListener("click", cycleTheme);
      updateThemeToggleLabel();
    }

    const media = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
    if (media && media.addEventListener) {
      media.addEventListener("change", () => {
        if (themeMode === "system") applyTheme("system");
      });
    }
  }

  function getResolvedTheme(mode) {
    if (mode === "light" || mode === "dark") return mode;
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    return prefersDark ? "dark" : "light";
  }

  function applyTheme(mode) {
    const resolved = getResolvedTheme(mode);
    document.body.setAttribute("data-theme", resolved);
    updateThemeToggleLabel();
    // Sync Mermaid theme
    if (typeof mermaid !== "undefined") {
      mermaid.initialize({
        startOnLoad: false,
        theme: resolved === "dark" ? "dark" : "default",
        securityLevel: "loose",
        fontFamily: '"Segoe UI", sans-serif',
      });
    }
  }

  function cycleTheme() {
    const order = ["system", "light", "dark"];
    const idx = order.indexOf(themeMode);
    themeMode = order[(idx + 1) % order.length];
    try {
      localStorage.setItem(THEME_KEY, themeMode);
    } catch {}
    applyTheme(themeMode);
  }

  function updateThemeToggleLabel() {
    if (!themeToggle) return;
    const labels = {
      system: "🌓 System",
      light: "☀️ Light",
      dark: "🌙 Dark",
    };
    themeToggle.textContent = labels[themeMode] || "🌓 System";
  }

  // ===================== Login button handler =====================
  async function handleLogin() {
    btnLogin.classList.add("hidden");
    loginError.classList.add("hidden");
    loginStatus.classList.remove("hidden");
    loginStatusText.textContent = "Opening browser for sign-in…";

    try {
      const result = await window.electronAPI.login();

      if (result.success) {
        loginStatusText.textContent = `Welcome, ${result.name}!`;
        setTimeout(() => {
          loginOverlay.classList.add("hidden");
          showUser(result.name);
          loadMeetings();
          loadModels();
        }, 600);
      } else {
        loginStatus.classList.add("hidden");
        btnLogin.classList.remove("hidden");
        loginError.textContent = result.error || "Sign-in failed. Please try again.";
        loginError.classList.remove("hidden");
      }
    } catch (err) {
      loginStatus.classList.add("hidden");
      btnLogin.classList.remove("hidden");
      loginError.textContent = err.message || "Sign-in failed. Please try again.";
      loginError.classList.remove("hidden");
    }
  }

  if (btnLogin) {
    btnLogin.addEventListener("click", handleLogin);
  }

  function showUser(name) {
    userArea.innerHTML = `
      <span class="user-name">${escHtml(name)}</span>
      <a href="#" id="logoutLink">Sign out</a>
    `;
    document.getElementById("logoutLink").addEventListener("click", async (e) => {
      e.preventDefault();
      if (isElectron) {
        await window.electronAPI.logout();
      } else {
        await fetch("/auth/logout");
      }
      loginOverlay.classList.remove("hidden");
      btnLogin.classList.remove("hidden");
      loginStatus.classList.add("hidden");
      loginError.classList.add("hidden");
      meetingList.innerHTML = "";
      emptyState.classList.remove("hidden");
      transcriptContent.classList.add("hidden");
      userArea.innerHTML = "";
    });
  }

  // ===================== Load meetings via Work IQ =====================
  async function loadMeetings() {
    meetingList.innerHTML = "";
    meetingsLoading.classList.remove("hidden");

    try {
      const search = meetingSearch ? meetingSearch.value.trim() : "";
      let url = "/api/meetings";
      if (search) {
        url += "?search=" + encodeURIComponent(search);
      } else {
        const filter = meetingFilter ? meetingFilter.value : "today";
        url += "?filter=" + encodeURIComponent(filter);
      }
      const data = await api(url);
      let text = data.text || "";

      // Work IQ may return text wrapped in a JSON object like {"response":"..."}
      text = unwrapWorkIQResponse(text);

      console.log("[Meetings] Raw Work IQ response:", text);

      // Try to parse meeting entries from Work IQ text
      meetings = parseMeetingsFromText(text);
      console.log("[Meetings] Parsed:", meetings.length, "meetings", meetings);

      if (meetings.length > 0) {
        renderTimeline();
      } else {
        // Show raw text if we couldn't parse structured data
        renderRawMeetings(text);
      }
    } catch (err) {
      meetingList.innerHTML = `<div class="no-meetings">Failed to load meetings.<br>${escHtml(err.message)}</div>`;
    } finally {
      meetingsLoading.classList.add("hidden");
    }
  }

  /**
   * Unwrap Work IQ response that may come as JSON with a "response" field,
   * or with inline markdown footnote URLs like [1](https://...).
   */
  function unwrapWorkIQResponse(text) {
    if (!text) return text;

    // Try to parse as JSON and extract "response" field
    const trimmed = text.trim();
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj.response) return obj.response;
        if (obj.text) return obj.text;
      } catch {
        // Not valid JSON — might be JSON-like prefix, try to extract
        const match = trimmed.match(/^\{"response"\s*:\s*"([\s\S]*)"\s*\}$/);
        if (match) {
          return match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
        }
      }
    }

    return text;
  }

  // ===================== Parse meetings from Work IQ markdown table =====================
  /**
   * Work IQ returns a markdown table like:
   *   | # | Subject | Start | End | Organizer |
   *   |---|---------|-------|-----|-----------|
   *   | 1 | Title   | 2026-01-26T08:00:00 | 2026-01-26T09:00:00 | Name |
   *
   * Or sometimes without #, or with extra columns. We detect the header row
   * and map columns by name.
   */
  function parseMeetingsFromText(text) {
    if (!text) return [];

    // Pre-clean: remove inline footnote URLs like [1](https://...) and standalone (https://...) references
    let cleaned = text
      .replace(/\[\d+\]\(https?:\/\/[^)]*\)/g, "")   // [1](url)
      .replace(/\(https?:\/\/[^)]*\)/g, "")           // (url)
      .replace(/https?:\/\/\S+/g, "");                 // bare URLs

    const lines = cleaned.split("\n").map((l) => l.trim()).filter(Boolean);

    // Find the header row (contains "Subject" or "Title" and "Start")
    let headerIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/\|/.test(lines[i]) && /subject|title/i.test(lines[i]) && /start/i.test(lines[i])) {
        headerIdx = i;
        break;
      }
    }

    // If no markdown table found, try fallback parsing
    if (headerIdx === -1) return parseMeetingsFallback(text);

    // Parse header to get column indices
    const headerCells = splitTableRow(lines[headerIdx]);
    const colMap = {};
    headerCells.forEach((cell, idx) => {
      const c = cell.toLowerCase();
      if (c.includes("subject") || c.includes("title")) colMap.subject = idx;
      else if (c.includes("start")) colMap.start = idx;
      else if (c.includes("end")) colMap.end = idx;
      else if (c.includes("organizer") || c.includes("organized")) colMap.organizer = idx;
    });

    if (colMap.subject === undefined || colMap.start === undefined) {
      return parseMeetingsFallback(text);
    }

    // Parse data rows (skip header and separator)
    const results = [];
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      // Skip separator rows like |---|---|---|
      if (/^\|?[\s\-:]+\|/.test(line) && !/[a-zA-Z0-9]/.test(line.replace(/[|\-:\s]/g, ""))) continue;
      // Must be a table row
      if (!line.includes("|")) continue;

      const cells = splitTableRow(line);
      const subject = cleanCell(cells[colMap.subject] || "");
      if (!subject) continue;

      const startRaw = cleanCell(cells[colMap.start] || "");
      const endRaw = colMap.end !== undefined ? cleanCell(cells[colMap.end] || "") : "";
      const organizer = colMap.organizer !== undefined ? cleanCell(cells[colMap.organizer] || "") : "";

      // Parse dates
      const startDate = parseFlexDate(startRaw);
      const endDate = parseFlexDate(endRaw);

      results.push({
        subject,
        start: startDate,
        end: endDate,
        organizer,
        startRaw,
        endRaw,
      });
    }

    return results;
  }

  /** Split a markdown table row into cells, ignoring pipes inside [text](url) links */
  function splitTableRow(row) {
    // First, strip all markdown links [text](url) to avoid pipes inside URLs breaking the split
    const stripped = row.replace(/\[[^\]]*\]\([^)]*\)/g, "");
    // Remove leading/trailing pipes and split
    return stripped.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  }

  /** Clean a cell: remove bold markers, link syntax, etc. */
  function cleanCell(cell) {
    return cell
      .replace(/\*\*/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // [text](url) → text
      .replace(/\s*\[\d+\]/g, "")                // [1] footnotes
      .replace(/\(https?:\/\/[^)]*\)/g, "")      // (url) standalone
      .replace(/https?:\/\/\S+/g, "")             // bare URLs
      .trim();
  }

  /** Parse a date string into a Date object. Handles ISO, relative dates, many formats. */
  function parseFlexDate(str) {
    if (!str) return null;

    // Normalize: replace en-dashes, non-breaking hyphens, em-dashes with regular hyphens
    let s = str
      .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015]/g, "-")
      .replace(/\*\*/g, "")
      .replace(/\s*\[\d+\]\([^)]*\)/g, "") // remove [1](url) refs
      .replace(/\s*\[\d+\]/g, "")           // remove [1] refs
      .trim();

    if (!s) return null;

    // ---- Relative date parsing ----
    // "yesterday at 3:00 PM", "today at 10:00 AM", "Last Monday at 2:30 PM"
    const relMatch = s.match(/^(today|yesterday|last\s+\w+)(?:\s+at)?\s+(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
    if (relMatch) {
      const baseDate = resolveRelativeDay(relMatch[1]);
      if (baseDate) {
        let hour = parseInt(relMatch[2], 10);
        const min = parseInt(relMatch[3], 10);
        const ampm = (relMatch[4] || "").toUpperCase();
        if (ampm === "PM" && hour < 12) hour += 12;
        if (ampm === "AM" && hour === 12) hour = 0;
        baseDate.setHours(hour, min, 0, 0);
        return baseDate;
      }
    }

    // "yesterday", "today" without time
    const relDayOnly = s.match(/^(today|yesterday|last\s+\w+)$/i);
    if (relDayOnly) {
      const d = resolveRelativeDay(relDayOnly[1]);
      if (d) return d;
    }

    // Try direct parse (works for ISO-8601 and many standard formats)
    let d = new Date(s);
    if (!isNaN(d.getTime())) return d;

    // Try "YYYY-MM-DD HH:MM" without T
    let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (m) {
      d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      if (!isNaN(d.getTime())) return d;
    }

    // Try "YYYY-MM-DD, HH:MM-HH:MM" (range — take start)
    m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2}),?\s*(\d{1,2}):(\d{2})/);
    if (m) {
      d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
      if (!isNaN(d.getTime())) return d;
    }

    // Try "Mon DD, YYYY HH:MM AM/PM" or "DD Mon YYYY HH:MM"
    m = s.match(/(\w+)\s+(\d{1,2}),?\s*(\d{4}),?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
    if (m) {
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const mon = months[m[1].toLowerCase().slice(0, 3)];
      if (mon !== undefined) {
        let hour = +m[4];
        if (m[6] && m[6].toUpperCase() === "PM" && hour < 12) hour += 12;
        if (m[6] && m[6].toUpperCase() === "AM" && hour === 12) hour = 0;
        d = new Date(+m[3], mon, +m[2], hour, +m[5]);
        if (!isNaN(d.getTime())) return d;
      }
    }

    // Try "DD/MM/YYYY HH:MM" or "MM/DD/YYYY HH:MM"
    m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})/);
    if (m) {
      d = new Date(+m[3], +m[1] - 1, +m[2], +m[4], +m[5]);
      if (!isNaN(d.getTime())) return d;
    }

    // Try just date "YYYY-MM-DD"
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) {
      d = new Date(+m[1], +m[2] - 1, +m[3]);
      if (!isNaN(d.getTime())) return d;
    }

    // Try "Tue, 17 Feb 2026" or "17 Feb 2026" style
    m = s.match(/(?:\w+,?\s+)?(\d{1,2})\s+(\w+)\s+(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})\s*(AM|PM)?)?/i);
    if (m) {
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const mon = months[m[2].toLowerCase().slice(0, 3)];
      if (mon !== undefined) {
        let hour = m[4] ? +m[4] : 0;
        const min = m[5] ? +m[5] : 0;
        if (m[6] && m[6].toUpperCase() === "PM" && hour < 12) hour += 12;
        if (m[6] && m[6].toUpperCase() === "AM" && hour === 12) hour = 0;
        d = new Date(+m[3], mon, +m[1], hour, min);
        if (!isNaN(d.getTime())) return d;
      }
    }

    return null;
  }

  /** Resolve a relative day reference to a Date at midnight */
  function resolveRelativeDay(rel) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const lower = rel.toLowerCase().trim();

    if (lower === "today") return today;
    if (lower === "yesterday") {
      today.setDate(today.getDate() - 1);
      return today;
    }

    // "last monday", "last tuesday", etc.
    const dayMatch = lower.match(/^last\s+(\w+)$/);
    if (dayMatch) {
      const dayNames = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
      const targetDay = dayNames[dayMatch[1].toLowerCase()];
      if (targetDay !== undefined) {
        const currentDay = today.getDay();
        let diff = currentDay - targetDay;
        if (diff <= 0) diff += 7; // "last X" means the previous occurrence
        today.setDate(today.getDate() - diff);
        return today;
      }
    }

    return null;
  }

  /** Fallback parser for non-table Work IQ responses */
  function parseMeetingsFallback(text) {
    // Try to find lines that look like meeting entries
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const results = [];
    for (const line of lines) {
      // Skip noise lines
      if (/^\|?[\s\-:]+\|?$/.test(line)) continue;
      if (/^(here|i found|below|>|online|timezone)/i.test(line)) continue;
      if (/^\| *#/i.test(line)) continue;

      const m = line.match(/^\|?\s*\d+\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|/i);
      if (m) {
        const subject = cleanCell(m[1]);
        const startDate = parseFlexDate(cleanCell(m[2]));
        const endDate = parseFlexDate(cleanCell(m[3]));
        results.push({ subject, start: startDate, end: endDate, organizer: "", startRaw: m[2], endRaw: m[3] });
      }
    }
    return results;
  }

  // ===================== Render timeline view =====================
  function renderTimeline() {
    if (!meetings.length) {
      meetingList.innerHTML =
        '<div class="no-meetings">No online meetings found in the last 7 days.</div>';
      return;
    }

    // Group meetings by day (date string key → array of meetings)
    const dayGroups = new Map();
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 0; i < meetings.length; i++) {
      const m = meetings[i];
      let dayKey;
      if (m.start) {
        const d = new Date(m.start);
        d.setHours(0, 0, 0, 0);
        dayKey = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); // local YYYY-MM-DD
      } else {
        dayKey = "unknown";
      }
      if (!dayGroups.has(dayKey)) dayGroups.set(dayKey, []);
      dayGroups.get(dayKey).push({ ...m, _idx: i });
    }

    // Sort days newest first
    const sortedDays = [...dayGroups.keys()].sort((a, b) => {
      if (a === "unknown") return 1;
      if (b === "unknown") return -1;
      return b.localeCompare(a);
    });

    let html = "";

    for (const dayKey of sortedDays) {
      const dayMeetings = dayGroups.get(dayKey);
      const label = getDayLabel(dayKey, today);

      html += `<div class="day-group">`;
      html += `<div class="day-header">${escHtml(label)}</div>`;

      // If this is the "unknown" group (dates not parsed), show as simple list
      if (dayKey === "unknown") {
        for (const m of dayMeetings) {
          html += `<div class="slot-meeting" data-idx="${m._idx}" style="margin:4px 0">`;
          html += `<div class="slot-subject">${escHtml(m.subject)}</div>`;
          if (m.startRaw) html += `<div class="slot-time">${escHtml(m.startRaw)}${m.endRaw ? " – " + escHtml(m.endRaw) : ""}</div>`;
          if (m.organizer) html += `<div class="slot-organizer">${escHtml(m.organizer)}</div>`;
          html += `</div>`;
        }
        html += `</div>`; // .day-group
        continue;
      }

      // Determine hour range for this day (from earliest start to latest end)
      let minHour = 24, maxHour = 0;
      for (const m of dayMeetings) {
        if (m.start) {
          const h = new Date(m.start).getHours();
          if (h < minHour) minHour = h;
        }
        if (m.end) {
          const h = new Date(m.end).getHours();
          const min = new Date(m.end).getMinutes();
          const endH = min > 0 ? h + 1 : h;
          if (endH > maxHour) maxHour = endH;
        } else if (m.start) {
          const h = new Date(m.start).getHours() + 1;
          if (h > maxHour) maxHour = h;
        }
      }

      // Clamp to reasonable range
      if (minHour > maxHour) { minHour = 8; maxHour = 18; }
      minHour = Math.max(0, minHour);
      maxHour = Math.min(24, maxHour);

      // Render hourly slots
      for (let hour = minHour; hour < maxHour; hour++) {
        const slotStart = hour;
        const slotEnd = hour + 1;
        const timeLabel = `${pad2(slotStart)}:00 – ${pad2(slotEnd)}:00`;

        // Find meetings overlapping this slot
        const overlapping = dayMeetings.filter((m) => {
          if (!m.start) return false;
          const mStart = new Date(m.start);
          const mEnd = m.end ? new Date(m.end) : new Date(mStart.getTime() + 3600000);
          const slotS = new Date(mStart); slotS.setHours(slotStart, 0, 0, 0);
          const slotE = new Date(mStart); slotE.setHours(slotEnd, 0, 0, 0);
          return mStart < slotE && mEnd > slotS;
        });

        html += `<div class="time-slot">`;
        html += `<div class="time-label">${timeLabel}</div>`;

        if (overlapping.length === 0) {
          html += `<div class="slot-empty">No meetings</div>`;
        } else {
          for (const m of overlapping) {
            const mTime = m.start
              ? `${formatTimeShort(m.start)}${m.end ? " – " + formatTimeShort(m.end) : ""}`
              : "";
            html += `<div class="slot-meeting" data-idx="${m._idx}">`;
            html += `<div class="slot-subject">${escHtml(m.subject)}</div>`;
            if (mTime) html += `<div class="slot-time">${escHtml(mTime)}</div>`;
            if (m.organizer) html += `<div class="slot-organizer">${escHtml(m.organizer)}</div>`;
            html += `</div>`;
          }
        }

        html += `</div>`; // .time-slot
      }

      html += `</div>`; // .day-group
    }

    meetingList.innerHTML = html;

    // Click handlers on meeting pills
    meetingList.querySelectorAll(".slot-meeting").forEach((el) => {
      el.addEventListener("click", () => {
        selectMeeting(parseInt(el.dataset.idx, 10));
      });
    });
  }

  /** Get a friendly label for a day key */
  function getDayLabel(dayKey, today) {
    if (dayKey === "unknown") return "Other";
    const d = new Date(dayKey + "T00:00:00");
    const diff = Math.round((today - d) / 86400000);
    const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
    const dateStr = d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    if (diff === 0) return `Today — ${dateStr}`;
    if (diff === 1) return `Yesterday — ${dateStr}`;
    return `${weekday} — ${dateStr}`;
  }

  function pad2(n) { return n.toString().padStart(2, "0"); }

  function formatTimeShort(dateOrStr) {
    const d = dateOrStr instanceof Date ? dateOrStr : new Date(dateOrStr);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
  }

  // Fallback: show raw Work IQ text in sidebar
  function renderRawMeetings(text) {
    meetingList.innerHTML = `<div class="workiq-raw">${formatWorkIQText(text)}</div>`;
  }

  // ===================== Select meeting & load transcript =====================
  async function selectMeeting(idx) {
    activeMeetingIdx = idx;
    meetingList.querySelectorAll(".slot-meeting").forEach((c) => {
      c.classList.toggle("active", parseInt(c.dataset.idx, 10) === idx);
    });

    const meeting = meetings[idx];
    if (!meeting) return;

    // Reset transcript cache when changing meeting to avoid stale plan input
    currentTranscriptText = "";
    currentMeeting = meeting;

    emptyState.classList.add("hidden");
    transcriptContent.classList.add("hidden");
    transcriptLoading.classList.remove("hidden");

    // Reset plan tab when selecting a new meeting
    if (planBody) planBody.innerHTML = "";
    switchTab("transcript");

    try {
      const params = new URLSearchParams({ subject: meeting.subject });
      if (meeting.startRaw) params.set("date", meeting.startRaw);
      else if (meeting.start) params.set("date", meeting.start.toISOString());

      const data = await api(`/api/meetings/transcript?${params}`);

      showTranscript(meeting, data.text, data.source, data.transcriptUrl, data.parts);
    } catch (err) {
      showTranscriptMessage(
        meeting,
        `Error loading transcript: ${err.message}`
      );
    } finally {
      transcriptLoading.classList.add("hidden");
    }
  }

  // ===================== Display transcript =====================
  function showTranscript(meeting, text, source, transcriptUrl, parts) {
    // Store for plan generation
    currentTranscriptText = text;
    currentMeeting = meeting;

    transcriptLoading.classList.add("hidden");
    emptyState.classList.add("hidden");
    transcriptContent.classList.remove("hidden");

    const dateDisp = meeting.start ? meeting.start.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" }) : "";
    const timeDisp = meeting.start
      ? `${formatTimeShort(meeting.start)}${meeting.end ? " – " + formatTimeShort(meeting.end) : ""}`
      : "";

    const partsInfo = parts && parts > 1 ? `<span><strong>Parts:</strong> ${parts}</span>` : "";

    transcriptHeader.innerHTML = `
      <h2>${escHtml(meeting.subject)}</h2>
      <div class="meta">
        ${dateDisp ? `<span><strong>Date:</strong> ${escHtml(dateDisp)}</span>` : ""}
        ${timeDisp ? `<span><strong>Time:</strong> ${escHtml(timeDisp)}</span>` : ""}
        ${meeting.organizer ? `<span><strong>Organizer:</strong> ${escHtml(meeting.organizer)}</span>` : ""}
        ${source ? `<span><strong>Source:</strong> ${escHtml(source)}</span>` : ""}
        ${partsInfo}
      </div>
      ${transcriptUrl ? `<div class="meta" style="margin-top:6px;"><span><strong>Transcript Link:</strong> <a href="${escHtml(transcriptUrl)}" target="_blank" rel="noopener noreferrer">${escHtml(transcriptUrl)}</a></span></div>` : ""}
    `;

    // Try VTT parse first (in case Work IQ returns VTT)
    const vttBlocks = parseVTT(text);
    if (vttBlocks.length > 0) {
      transcriptBody.innerHTML = '<div class="chat-thread">' +
        renderChatBubbles(vttBlocks.map(function (b) {
          return { speaker: b.speaker || 'Unknown', text: b.text, timestamp: b.timestamp };
        })) + '</div>';
      return;
    }

    // Try to extract speaker lines from Work IQ response
    const speakerLines = parseWorkIQTranscript(text);
    if (speakerLines.length > 0) {
      let html = '';
      const contextNote = extractContextNote(text);
      if (contextNote) {
        html += '<div class="transcript-note">' + formatWorkIQText(contextNote) + '</div>';
      }
      html += '<div class="chat-thread">' + renderChatBubbles(speakerLines) + '</div>';
      transcriptBody.innerHTML = html;
    } else {
      transcriptBody.innerHTML = '<div class="workiq-transcript">' + formatWorkIQText(text) + '</div>';
    }
  }

  // ===================== Chat-style rendering helpers =====================
  var CHAT_COLORS = [
    '#5b45ff', '#e16b3a', '#1a9e5c', '#c026d3', '#0078d4',
    '#d4682a', '#0f766e', '#7c3aed', '#be185d', '#047857'
  ];
  var speakerColorMap = {};
  var colorIdx = 0;

  function getSpeakerColor(name) {
    var key = name.toLowerCase();
    if (!speakerColorMap[key]) {
      speakerColorMap[key] = CHAT_COLORS[colorIdx % CHAT_COLORS.length];
      colorIdx++;
    }
    return speakerColorMap[key];
  }

  function getSpeakerInitials(name) {
    var parts = name.trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return name.substring(0, 2).toUpperCase();
  }

  function renderChatBubbles(entries) {
    var html = '';
    var lastSpeaker = '';
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var speaker = e.speaker || 'Unknown';
      var isNewSpeaker = speaker !== lastSpeaker;
      var color = getSpeakerColor(speaker);
      var initials = getSpeakerInitials(speaker);

      if (isNewSpeaker) {
        html += '<div class="chat-msg">' +
          '<div class="chat-avatar" style="background:' + color + ';">' + escHtml(initials) + '</div>' +
          '<div class="chat-body">' +
          '<div class="chat-speaker" style="color:' + color + ';">' + escHtml(speaker);
        if (e.timestamp) html += ' <span class="chat-time">' + escHtml(e.timestamp) + '</span>';
        html += '</div>';
      } else {
        html += '<div class="chat-msg chat-continuation">' +
          '<div class="chat-avatar-spacer"></div>' +
          '<div class="chat-body">';
      }

      html += '<div class="chat-bubble">' + escHtml(e.text) + '</div>';
      html += '</div></div>';
      lastSpeaker = speaker;
    }
    return html;
  }

  /**
   * Parse speaker lines from Work IQ transcript response.
   * Handles formats:
   *   > Speaker: text [1](url)
   *   Speaker: text
   *   - Speaker: text
   *   **Speaker**: text
   *   Name: dialogue {id=N}
   *   De: Name. {id=N} (Spanish prefix for speaker changes)
   */
  function parseWorkIQTranscript(text) {
    if (!text) return [];

    const lines = text.split("\n");
    const results = [];
    let lastSpeaker = "";

    for (let line of lines) {
      line = line.trim();
      if (!line) continue;

      // Remove {id=N} markers
      line = line.replace(/\s*\{id=\d+\}/g, "");
      // Remove markdown link references [N](url...)
      line = line.replace(/\s*\[\d+\]\([^)]*\)/g, "");
      line = line.trim();
      if (!line) continue;

      // "De:" lines are speaker change markers in Spanish Work IQ transcripts
      // e.g. "De: Nombre Apellido." or "De: Nombre."
      let m = line.match(/^De:\s*(.+?)\.?\s*$/i);
      if (m && m[1].length < 60 && !m[1].includes(",") && !/\b(tipo|que|lo|es|la|el|por|si|se|un|no)\b/i.test(m[1])) {
        lastSpeaker = cleanTranscriptText(m[1]);
        continue;
      }

      // Blockquote format: > Speaker: text
      m = line.match(/^>\s*(?:\*\*)?([^:*]+?)(?:\*\*)?:\s*(.+)/i);
      if (m) {
        lastSpeaker = cleanTranscriptText(m[1]);
        results.push({ speaker: lastSpeaker, text: cleanTranscriptText(m[2]) });
        continue;
      }

      // Bullet format: - Speaker: text or - **Speaker**: text
      m = line.match(/^[-•]\s*(?:\*\*)?([^:*]+?)(?:\*\*)?:\s*(.+)/i);
      if (m && !isMetaLine(m[1])) {
        lastSpeaker = cleanTranscriptText(m[1]);
        results.push({ speaker: lastSpeaker, text: cleanTranscriptText(m[2]) });
        continue;
      }

      // Speaker: dialogue — name with colon
      m = line.match(/^(?:\*\*)?([A-ZÀ-Ö][a-záéíóúñüA-ZÀ-Ö\s()\/,]+?)(?:\*\*)?:\s+(.+)/);
      if (m && !isMetaLine(m[1]) && m[1].length < 60) {
        lastSpeaker = cleanTranscriptText(m[1]);
        results.push({ speaker: lastSpeaker, text: cleanTranscriptText(m[2]) });
        continue;
      }

      // Continuation line (no speaker prefix) — keep it to avoid dropping content
      if (lastSpeaker && results.length > 0) {
        results.push({ speaker: lastSpeaker, text: cleanTranscriptText(line) });
        continue;
      }

      // Fallback: preserve otherwise unmatched lines instead of discarding them
      results.push({ speaker: "Unknown", text: cleanTranscriptText(line) });
    }

    return results;
  }

  /** Check if a label is a metadata heading rather than a speaker */
  function isMetaLine(label) {
    const lower = label.toLowerCase().trim();
    return /^(meeting|time|date|organizer|subject|start|end|transcribed|transcript|what|why|fastest|note|important)/i.test(lower);
  }

  /** Clean transcript text: remove footnote links [1](url), bold markers, etc. */
  function cleanTranscriptText(str) {
    return str
      .replace(/\s*\[\d+\]\([^)]*\)/g, "")     // [1](url) footnotes
      .replace(/\s*\[\d+\]/g, "")               // [1] footnotes
      .replace(/\*\*/g, "")                       // bold markers
      .replace(/\s+$/, "")                        // trailing whitespace
      .trim();
  }

  /** Extract the context/explanation note from before the transcript lines */
  function extractContextNote(text) {
    const lines = text.split("\n");
    const noteLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      // Stop when we hit the first speaker line or blockquote
      if (/^>/.test(trimmed)) break;
      if (/^[-•]\s*[A-Z]/.test(trimmed) && trimmed.includes(":")) break;
      // Skip empty lines and markdown headers at the start
      if (!trimmed || /^#{1,3}\s/.test(trimmed)) {
        if (noteLines.length > 0) noteLines.push(trimmed);
        continue;
      }
      noteLines.push(trimmed);
    }
    const note = noteLines.join("\n").trim();
    // Only return if there's meaningful text (not just a line or two)
    return note.length > 20 ? note : "";
  }

  function showTranscriptMessage(meeting, message) {
    transcriptLoading.classList.add("hidden");
    emptyState.classList.add("hidden");
    transcriptContent.classList.remove("hidden");

    transcriptHeader.innerHTML = `<h2>${escHtml(meeting?.subject || "Meeting")}</h2>`;
    transcriptBody.innerHTML = `
      <div style="text-align:center;padding:48px;color:#616161;">
        <p>${escHtml(message)}</p>
      </div>
    `;
  }

  // ===================== Format Work IQ text for display =====================
  function formatWorkIQText(text) {
    if (!text) return '<span style="color:#999">No content available.</span>';

    return text
      .split("\n")
      .map((line) => {
        let html = escHtml(line);
        // Bold **text**
        html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
        // Italic *text*
        html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");
        // Linkify URLs
        html = html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
        return html;
      })
      .join("<br>");
  }

  // ===================== VTT Parser =====================
  function parseVTT(raw) {
    if (!raw || typeof raw !== "string") return [];

    const blocks = [];
    const parts = raw.split(/\n\n+/);

    for (const part of parts) {
      const lines = part.trim().split("\n");
      if (lines.length < 2) continue;

      let timestampIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes("-->")) {
          timestampIdx = i;
          break;
        }
      }
      if (timestampIdx === -1) continue;

      const timestamp = lines[timestampIdx].trim();
      const textLines = lines.slice(timestampIdx + 1);
      let speaker = "";
      let text = textLines.join(" ").trim();

      const speakerMatch = text.match(/^<v\s+([^>]+)>(.*)/s);
      if (speakerMatch) {
        speaker = speakerMatch[1].trim();
        text = speakerMatch[2].replace(/<\/v>/g, "").trim();
      }

      blocks.push({ timestamp, speaker, text });
    }

    return blocks;
  }

  // ===================== Helpers =====================
  async function api(url) {
    const resp = await fetch(url);
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      throw new Error(body.details || body.error || resp.statusText);
    }
    return resp.json();
  }

  function escHtml(str) {
    if (!str) return "";
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  // ===================== Model selector =====================
  async function loadModels() {
    try {
      const data = await api("/api/models");
      const models = data.models || [];
      console.log("[Models] Received from API:", models.map((m) => m.id));
      modelSelector.innerHTML = '<option value="">— Select AI Model —</option>';

      const providers = {};
      for (const m of models) {
        if (!providers[m.provider]) providers[m.provider] = [];
        providers[m.provider].push(m);
      }

      for (const [provider, providerModels] of Object.entries(providers)) {
        const group = document.createElement("optgroup");
        group.label = provider;
        for (const m of providerModels) {
          const opt = document.createElement("option");
          opt.value = m.id;
          opt.textContent = m.name;
          if (m.description) opt.title = m.description;
          group.appendChild(opt);
        }
        modelSelector.appendChild(group);
      }

      modelSelector.disabled = false;
      if (models.some((m) => m.id === "claude-opus-4.6")) {
        modelSelector.value = "claude-opus-4.6";
      } else if (models.some((m) => m.id === "gpt-4.1")) {
        modelSelector.value = "gpt-4.1";
      } else if (models[0]?.id) {
        modelSelector.value = models[0].id;
      }
    } catch (err) {
      console.error("Failed to load models:", err);
      modelSelector.innerHTML = '<option value="claude-opus-4.6">Claude Opus 4.6 (default)</option>';
      modelSelector.disabled = false;
    }
  }

  // ===================== Tab switching =====================
  function switchTab(tabName) {
    if (!tabTranscript || !tabPlan) return;
    const isTranscript = tabName === "transcript";
    tabTranscript.classList.toggle("active", isTranscript);
    tabPlan.classList.toggle("active", !isTranscript);
    transcriptTab.classList.toggle("hidden", isTranscript ? false : true);
    planTab.classList.toggle("hidden", isTranscript ? true : false);
  }

  // ===================== Plan generation (SSE streaming) =====================
  async function generatePlan() {
    if (isGeneratingPlan) return;

    if (!currentTranscriptText) {
      switchTab("plan");
      planLoading.classList.add("hidden");
      planBody.innerHTML =
        '<div class="plan-error">' +
        "<h3>No transcript loaded</h3>" +
        "<p>Please open a meeting transcript first. If transcript loading failed, review the error shown in the transcript tab.</p>" +
        "</div>";
      return;
    }

    const model = modelSelector.value;
    if (!model) {
      alert("Please select an AI model from the top bar first.");
      return;
    }

    isGeneratingPlan = true;
    btnGeneratePlan.disabled = true;
    btnGeneratePlan.innerHTML = '<div class="spinner-sm"></div> Generating\u2026';
    if (downloadGroup) downloadGroup.classList.add("hidden");
    currentPlanMarkdown = "";

    switchTab("plan");
    planBody.innerHTML = "";
    planLoading.classList.remove("hidden");
    planLoadingText.textContent =
      "Generating plan with " +
      (modelSelector.selectedOptions[0]?.text || model) +
      "\u2026";

    let fullText = "";

    try {
      console.log("[Plan] Starting generation", {
        model,
        subject: currentMeeting?.subject || "Customer Meeting",
        transcriptLen: currentTranscriptText.length,
      });

      const response = await fetch("/api/generate-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transcript: currentTranscriptText,
          model: model,
          subject: currentMeeting?.subject || "Customer Meeting",
        }),
      });

      if (
        !response.ok &&
        !response.headers.get("content-type")?.includes("text/event-stream")
      ) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || err.details || response.statusText);
      }

      planLoading.classList.add("hidden");

      if (!response.body) {
        throw new Error("Streaming response body is empty.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (data === "[DONE]") continue;

          try {
            const parsed = JSON.parse(data);
            if (parsed.error) {
              console.error("[Plan] Server error chunk:", parsed.error);
              planBody.innerHTML =
                '<div class="plan-error">' + escHtml(parsed.error) + "</div>";
              break;
            }
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              fullText += delta;
              console.log("[Plan] delta len:", delta.length, "total:", fullText.length);
              planBody.innerHTML = renderPlanMarkdown(fullText);
              planBody.scrollTop = planBody.scrollHeight;
            }
          } catch (_e) {
            // incomplete JSON chunk, skip
          }
        }
      }

      if (!fullText.trim()) {
        planBody.innerHTML =
          '<div class="plan-error">' +
          "<h3>No plan content was generated</h3>" +
          "<p>The model returned an empty response. Try again or switch model.</p>" +
          "</div>";
        return;
      }

      // Final render with draw.io diagrams
      planBody.innerHTML = renderPlanMarkdown(fullText);
      await renderDrawioDiagrams();

      // Store the plan markdown for download
      currentPlanMarkdown = fullText;
      if (downloadGroup) downloadGroup.classList.remove("hidden");

      // Validate cost estimates against Azure Retail Pricing API
      validateCostStructure(fullText);
    } catch (err) {
      planLoading.classList.add("hidden");
      planBody.innerHTML =
        '<div class="plan-error">' +
        "<h3>Error generating plan</h3>" +
        "<p>" +
        escHtml(err.message) +
        "</p>" +
        '<p style="font-size:12px;margin-top:12px;color:#999;">Make sure you are signed in to GitHub Copilot.</p>' +
        "</div>";
    } finally {
      isGeneratingPlan = false;
      btnGeneratePlan.disabled = false;
      btnGeneratePlan.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">' +
        '<path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' +
        "</svg> Generate Plan &amp; Architecture";
    }
  }

  // ===================== Cost validation via Azure Retail Pricing =====================
  async function validateCostStructure(planText) {
    // Find all technology stack tables in the rendered plan
    var tables = planBody.querySelectorAll("table");
    var costTable = null;

    for (var t = 0; t < tables.length; t++) {
      var ths = tables[t].querySelectorAll("th");
      var headerText = Array.from(ths).map(function(th) { return th.textContent.toLowerCase(); }).join(" ");
      if (/service/.test(headerText) && /cost/.test(headerText)) {
        costTable = tables[t];
        break;
      }
    }

    if (!costTable) return;

    // Add a validation spinner banner above the table
    var banner = document.createElement("div");
    banner.className = "cost-validation-banner cost-validating";
    banner.innerHTML = '<div class="spinner-sm"></div> Validando costes contra Azure Retail Pricing\u2026';
    costTable.parentNode.insertBefore(banner, costTable);

    try {
      var resp = await fetch("/api/validate-costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: planText }),
      });

      if (!resp.ok) {
        banner.className = "cost-validation-banner cost-error";
        banner.innerHTML = "\u26a0\ufe0f No se pudo validar los costes";
        return;
      }

      var result = await resp.json();
      var validated = result.validated || [];
      var summary = result.summary || {};

      if (validated.length === 0) {
        banner.className = "cost-validation-banner cost-error";
        banner.innerHTML = "\u26a0\ufe0f No se encontraron servicios para validar";
        return;
      }

      // Update banner with summary
      banner.className = "cost-validation-banner cost-success";
      banner.innerHTML =
        "\u2705 Costes validados con <strong>Azure Retail Pricing API</strong> &mdash; " +
        summary.found + "/" + summary.total + " servicios encontrados" +
        (summary.totalEstimatedRetail ? " &mdash; Total referencia: <strong>~$" + summary.totalEstimatedRetail.toLocaleString() + "/mo</strong> (" + summary.currency + ", " + summary.region + ")" : "");

      // Annotate table rows with validated prices
      var dataRows = costTable.querySelectorAll("tbody tr, tr:not(:first-child)");
      // Skip the separator row if present
      var rowIdx = 0;
      for (var r = 0; r < dataRows.length; r++) {
        var row = dataRows[r];
        // Skip separator rows (all dashes)
        if (/^[\s\-|:]+$/.test(row.textContent)) continue;
        // Skip the header row
        if (row.querySelector("th")) continue;

        var v = validated[rowIdx];
        rowIdx++;
        if (!v) continue;

        // Find the cost cell (4th column typically)
        var cells = row.querySelectorAll("td");
        var costCell = null;
        for (var c = 0; c < cells.length; c++) {
          if (/\$|€|cost|coste/i.test(cells[c].textContent) || c === 3) {
            costCell = cells[c];
            break;
          }
        }

        if (!costCell) continue;

        if (v.match === "found" && v.retailPrice !== null) {
          var badge = document.createElement("span");
          badge.className = "cost-badge cost-validated";
          badge.title = (v.productName || v.service) + " — " + v.unit + " — " + v.meterName;
          badge.textContent = " \u2713 ~$" + v.retailPrice.toLocaleString() + "/mo";
          costCell.appendChild(badge);
        } else if (v.match === "found" && v.retailPrice === null) {
          var badgePart = document.createElement("span");
          badgePart.className = "cost-badge cost-validated";
          badgePart.title = (v.productName || v.service) + " — " + (v.unit || "") + " — $" + (v.retailUnitPrice || "?") + "/" + (v.unit || "unit");
          badgePart.textContent = " \u2713 validado";
          costCell.appendChild(badgePart);
        } else if (v.match === "not_found") {
          var badgeNf = document.createElement("span");
          badgeNf.className = "cost-badge cost-not-found";
          badgeNf.title = "No se encontr\u00f3 precio en Azure Retail Pricing para: " + v.service;
          badgeNf.textContent = " ? sin datos";
          costCell.appendChild(badgeNf);
        } else if (v.match === "error") {
          var badgeErr = document.createElement("span");
          badgeErr.className = "cost-badge cost-badge-error";
          badgeErr.title = v.error || "Error";
          badgeErr.textContent = " \u26a0 error";
          costCell.appendChild(badgeErr);
        }
      }
    } catch (err) {
      console.error("[CostValidation] Error:", err);
      banner.className = "cost-validation-banner cost-error";
      banner.innerHTML = "\u26a0\ufe0f Error al validar costes: " + escHtml(err.message);
    }
  }

  // ===================== Markdown rendering for plan =====================
  function renderPlanMarkdown(text) {
    if (!text) return "";
    if (typeof marked === "undefined") return formatWorkIQText(text);

    // Pre-process: extract drawio-xml blocks and replace with placeholder divs
    drawioXmlBlocks = [];
    const processed = text.replace(
      /```drawio-xml\s*\n([\s\S]*?)```/g,
      function (_, code) {
        var idx = drawioXmlBlocks.length;
        drawioXmlBlocks.push(code.trim());
        return (
          '\n<div class="drawio-diagram" data-drawio-idx="' +
          idx +
          '"><div class="drawio-loading"><div class="spinner-sm"></div> Loading diagram\u2026</div></div>\n'
        );
      }
    );

    try {
      return marked.parse(processed);
    } catch (_e) {
      return formatWorkIQText(text);
    }
  }

  // ===================== Draw.io diagram rendering =====================

  /**
   * Encode draw.io XML to a compressed base64 string using pako (client-side).
   * Same algorithm as @drawio/mcp: deflateRaw → binary string → base64.
   */
  function encodeDrawioXmlClient(xml) {
    if (typeof pako === "undefined") return null;
    var compressed = pako.deflateRaw(xml);
    // Convert Uint8Array to binary string then base64
    var binary = "";
    for (var i = 0; i < compressed.length; i++) {
      binary += String.fromCharCode(compressed[i]);
    }
    return btoa(binary);
  }

  /**
   * Build a draw.io viewer URL (lightbox/read-only) from raw XML.
   */
  function buildDrawioViewerUrl(xml) {
    var encoded = encodeDrawioXmlClient(xml);
    if (!encoded) return null;
    return "https://viewer.diagrams.net/?lightbox=1&highlight=0000ff&nav=1&title=Architecture#R" + encoded;
  }

  /**
   * Build a draw.io editor URL from raw XML.
   */
  function buildDrawioEditorUrl(xml) {
    var encoded = encodeDrawioXmlClient(xml);
    if (!encoded) return null;
    return "https://embed.diagrams.net/?embed=1&spin=1&proto=json&title=Architecture#R" + encoded;
  }

  /**
   * Call the server to resolve {{icon:Name}} placeholders and build
   * draw.io viewer/editor URLs from raw XML.  Falls back to local
   * encoding when the server is unreachable.
   */
  async function resolveDrawioUrls(xml) {
    try {
      var resp = await fetch("/api/drawio-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ xml: xml }),
      });
      if (resp.ok) return await resp.json();
    } catch (_e) { /* fall through to local fallback */ }
    // Fallback — encode locally (icons won't resolve, but diagrams still render)
    return {
      viewerUrl: buildDrawioViewerUrl(xml),
      editorUrl: buildDrawioEditorUrl(xml),
    };
  }

  /**
   * Find all drawio-diagram placeholders and render them as iframes + action buttons.
   */
  async function renderDrawioDiagrams() {
    var divs = planBody.querySelectorAll(".drawio-diagram");
    if (!divs.length) return;

    for (var d = 0; d < divs.length; d++) {
      var div = divs[d];
      var idx = parseInt(div.getAttribute("data-drawio-idx") || d, 10);
      var xml = drawioXmlBlocks[idx] || null;

      if (!xml || !xml.includes("<mxGraphModel")) {
        div.innerHTML = '<div class="drawio-error">Invalid or missing draw.io XML diagram</div>';
        div.classList.add("drawio-render-error");
        continue;
      }

      var urls = await resolveDrawioUrls(xml);

      if (!urls.viewerUrl) {
        div.innerHTML = '<div class="drawio-error">Could not encode diagram (pako not loaded)</div>';
        div.classList.add("drawio-render-error");
        continue;
      }

      div.innerHTML =
        '<div class="drawio-container">' +
        '<iframe class="drawio-iframe" src="' + escHtml(urls.viewerUrl) + '" ' +
        'frameborder="0" allowfullscreen ' +
        'sandbox="allow-scripts allow-same-origin allow-popups allow-forms" ' +
        'loading="lazy"></iframe>' +
        '<div class="drawio-actions">' +
        '<a href="' + escHtml(urls.editorUrl) + '" target="_blank" rel="noopener noreferrer" class="drawio-btn drawio-btn-edit" title="Open in draw.io editor">' +
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M11.5 1.5l3 3-9 9H2.5v-3l9-9z" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        ' Edit in draw.io</a>' +
        '<a href="' + escHtml(urls.viewerUrl) + '" target="_blank" rel="noopener noreferrer" class="drawio-btn drawio-btn-view" title="Open in fullscreen viewer">' +
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2 2h4M2 2v4M14 2h-4M14 2v4M2 14h4M2 14v-4M14 14h-4M14 14v-4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        ' Fullscreen</a>' +
        '</div>' +
        '</div>';

      div.classList.add("drawio-rendered");
    }

    // Also promote any drawio-xml that ended up in <pre><code> blocks
    await promoteDrawioCodeBlocks();
  }

  /**
   * If marked rendered drawio-xml blocks as <pre><code>...</code></pre>,
   * convert them into .drawio-diagram divs and render.
   */
  async function promoteDrawioCodeBlocks() {
    var pres = planBody.querySelectorAll("pre > code");
    for (var i = 0; i < pres.length; i++) {
      var codeEl = pres[i];
      var txt = (codeEl.textContent || "").trim();
      if (!txt.includes("<mxGraphModel")) continue;

      var pre = codeEl.closest("pre");
      if (!pre) continue;

      var div = document.createElement("div");
      div.className = "drawio-diagram";
      div.setAttribute("data-drawio-idx", "promoted-" + i);
      pre.replaceWith(div);

      var urls = await resolveDrawioUrls(txt);

      if (urls.viewerUrl) {
        div.innerHTML =
          '<div class="drawio-container">' +
          '<iframe class="drawio-iframe" src="' + escHtml(urls.viewerUrl) + '" ' +
          'frameborder="0" allowfullscreen ' +
          'sandbox="allow-scripts allow-same-origin allow-popups allow-forms" ' +
          'loading="lazy"></iframe>' +
          '<div class="drawio-actions">' +
          '<a href="' + escHtml(urls.editorUrl) + '" target="_blank" rel="noopener noreferrer" class="drawio-btn drawio-btn-edit">' +
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M11.5 1.5l3 3-9 9H2.5v-3l9-9z" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
          ' Edit in draw.io</a>' +
          '<a href="' + escHtml(urls.viewerUrl) + '" target="_blank" rel="noopener noreferrer" class="drawio-btn drawio-btn-view">' +
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2 2h4M2 2v4M14 2h-4M14 2v4M2 14h4M2 14v-4M14 14h-4M14 14v-4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
          ' Fullscreen</a>' +
          '</div>' +
          '</div>';
        div.classList.add("drawio-rendered");
      }
    }
  }

  // ===================== Events =====================
  btnRefresh.addEventListener("click", loadMeetings);
  if (meetingFilter) meetingFilter.addEventListener("change", loadMeetings);
  if (btnSearch) btnSearch.addEventListener("click", loadMeetings);
  if (meetingSearch) {
    meetingSearch.addEventListener("keydown", (e) => {
      if (e.key === "Enter") loadMeetings();
    });
  }

  if (tabTranscript) {
    tabTranscript.addEventListener("click", function () {
      switchTab("transcript");
    });
  }
  if (tabPlan) {
    tabPlan.addEventListener("click", function () {
      switchTab("plan");
    });
  }
  if (btnGeneratePlan) {
    btnGeneratePlan.addEventListener("click", generatePlan);
  }

  if (btnDownloadReport) {
    btnDownloadReport.addEventListener("click", async function () {
      if (!planBody || !planBody.innerHTML.trim()) return;
      var subject = (currentMeeting && currentMeeting.subject) || "report";
      var safeName = subject.replace(/[^a-zA-Z0-9_\- ]/g, "").trim().replace(/\s+/g, "_") || "report";

      btnDownloadReport.disabled = true;
      btnDownloadReport.innerHTML = '<div class="spinner-sm"></div> Generating PDF\u2026';

      var restoreBtn = function () {
        btnDownloadReport.disabled = false;
        btnDownloadReport.innerHTML =
          '<svg width="16" height="16" viewBox="0 0 16 16" fill="none">' +
          '<path d="M8 2v9M8 11l-3-3M8 11l3-3M3 14h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</svg> PDF';
      };

      // Full-screen overlay to hide the theme switch from the user
      var overlay = document.createElement("div");
      overlay.style.cssText = "position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:99999;background:" +
        (getResolvedTheme(themeMode) === "dark" ? "#141418" : "#f8f7ff") +
        ";display:flex;align-items:center;justify-content:center;color:" +
        (getResolvedTheme(themeMode) === "dark" ? "#f0eff4" : "#211a44") + ";font-family:inherit;font-size:15px;";
      overlay.innerHTML = '<div style="text-align:center"><div class="spinner" style="margin:0 auto 12px"></div>Generating PDF\u2026</div>';
      document.body.appendChild(overlay);

      // Save original theme and switch body to light
      var prevTheme = document.body.getAttribute("data-theme");
      document.body.setAttribute("data-theme", "light");

      // Save original diagram HTML to restore later
      var diagramRestores = [];
      var diagramDivs = planBody.querySelectorAll(".drawio-rendered, .drawio-diagram");

      // Collect all diagram XMLs
      var allXmls = {};
      for (var k = 0; k < drawioXmlBlocks.length; k++) {
        if (drawioXmlBlocks[k]) allXmls[String(k)] = drawioXmlBlocks[k];
      }

      // Export diagrams to PNG and replace iframes with images in the real DOM
      for (var i = 0; i < diagramDivs.length; i++) {
        var div = diagramDivs[i];
        var idx = div.getAttribute("data-drawio-idx");

        // Save original HTML for restoration
        diagramRestores.push({ el: div, html: div.innerHTML });

        try {
          var dataUrl = null;

          if (window.electronAPI && window.electronAPI.exportDiagramPng) {
            // 1. Prefer the already-rendered iframe src (has resolved icons)
            var existingIframe = div.querySelector("iframe.drawio-iframe");
            var viewerUrl = existingIframe ? existingIframe.src : null;

            // 2. Fallback: resolve XML via server (for icon placeholders)
            if (!viewerUrl) {
              var xml = null;
              if (idx !== null) xml = allXmls[idx] || null;
              if (!xml && idx !== null) {
                var numIdx = parseInt(idx, 10);
                if (!isNaN(numIdx)) xml = drawioXmlBlocks[numIdx] || null;
              }
              if (xml) {
                var urls = await resolveDrawioUrls(xml);
                viewerUrl = urls.viewerUrl;
              }
            }

            if (viewerUrl) {
              console.log("[PDF] Exporting diagram", idx, "via Electron IPC");
              dataUrl = await window.electronAPI.exportDiagramPng(viewerUrl);
            }
          }

          if (!dataUrl) {
            console.warn("[PDF] No image returned for diagram", idx);
            continue;
          }

          console.log("[PDF] Got image for diagram", idx, "dataUrl length:", dataUrl.length);
          div.innerHTML = '<img src="' + dataUrl + '" style="width:100%;height:auto;display:block;background:#fff;border-radius:8px;margin:8px 0;" />';
        } catch (exportErr) {
          console.warn("[PDF] Export error for diagram", idx, exportErr);
        }
      }

      // Wait for images to load in the DOM
      var imgs = planBody.querySelectorAll(".drawio-rendered img, .drawio-diagram img");
      if (imgs.length > 0) {
        await Promise.all(Array.from(imgs).map(function (img) {
          return new Promise(function (resolve) {
            if (img.complete) return resolve();
            img.onload = resolve;
            img.onerror = resolve;
          });
        }));
      }
      await new Promise(function (r) { setTimeout(r, 300); });

      try {
        var opt = {
          margin:       [10, 10, 10, 10],
          filename:     safeName + ".pdf",
          image:        { type: "jpeg", quality: 0.95 },
          html2canvas:  { scale: 2, useCORS: true, scrollY: 0, backgroundColor: "#ffffff" },
          jsPDF:        { unit: "mm", format: "a4", orientation: "portrait" },
          pagebreak:    { mode: ["avoid-all", "css", "legacy"] }
        };

        await html2pdf().set(opt).from(planBody).save();
      } catch (err) {
        console.error("[PDF] html2pdf error:", err);
      }

      // Restore everything: diagrams, theme, overlay
      for (var r = 0; r < diagramRestores.length; r++) {
        diagramRestores[r].el.innerHTML = diagramRestores[r].html;
      }
      document.body.setAttribute("data-theme", prevTheme || "light");
      if (overlay.parentNode) document.body.removeChild(overlay);

      restoreBtn();
    });
  }

  if (btnDownloadMarkdown) {
    btnDownloadMarkdown.addEventListener("click", function () {
      if (!currentPlanMarkdown) return;
      var subject = (currentMeeting && currentMeeting.subject) || "report";
      var safeName = subject.replace(/[^a-zA-Z0-9_\- ]/g, "").trim().replace(/\s+/g, "_") || "report";
      var blob = new Blob([currentPlanMarkdown], { type: "text/markdown;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = safeName + ".md";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  }

  // ===================== Start =====================
  init();
})();
