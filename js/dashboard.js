"use strict";

/* ══════════════════════════════════════════════════════════════════════
   CONSTANTS & STATE
═══════════════════════════════════════════════════════════════════════ */
const CSV_HEADER =
  "timestamp,lux,temp_c,pv_v,pv_i,pv_p,mppt_v,mppt_i,mppt_p,batt_v,batt_i,batt_p,load_v,load_i,load_p";

const DEFAULT_MQTT = {
  brokerUrl: "wss://f527a41d52b54f44830fb3891c8fb006.s1.eu.hivemq.cloud:8884/mqtt",
  username: "Barokah Jaya Workspace",
  password: "OPPO R831K",
  topic: "barokahjaya/plts/telemetry",
};

const KEY_MQTT_CFG = "barokah_jaya_mqtt_cfg_v3";
const KEY_RECORD_PREF = "barokah_jaya_record_pref_v1";
const KEY_SYNC_PREF = "barokah_jaya_sync_pref_v1";
const KEY_THEME_PREF = "barokah_jaya_theme_v2";
const KEY_SMOOTH_PREF = "barokah_jaya_smooth_pref_v1";

const DEVICE_MQTT_TIMEOUT_MS = 18000;
const DEVICE_CLOUD_FRESH_MS = 75000;

const IDB_NAME = "BarokahJayaPLTS_DB";
const IDB_VER = 1;
const IDB_STORE = "telemetry";
const IDB_MAX_ROWS = 3000;
const CHART_GAP_HOURS = 0.12;

let db = null;
let client = null;
let isConnected = false;
let manualDisconnect = false;
let isRecording = true;
let cloudAvailable = false;
let lastCloudErrorAlerted = "";
let mqttDownSinceMs = 0;
let mqttRecoveryCount = 0;
let cloudConsecutiveErrs = 0;
let cloudSummaryInFlight = false;
let lastSysErrLogAtMs = 0;

let lastMqttPacketAtMs = 0;
let mqttLwtStatus = null;
let lastCloudLatestRow = null;
let lastDeviceSeenTs = "";
let isDeviceCurrentlyOnline = false;
let hasShownInitialOfflineLog = false;
let lastRenderSignature = "";

let recordedDataset = [];
let seenTimestamps = new Set();
let pendingApiQueue = [];
let liveRecentRows = [];
let cloudLatestRows = [];
let cloudTableCache = new Map();
let datasetPage = 1;
let datasetPageSize = 50;
let datasetSortOrder = "desc";
let cloudTableMeta = { totalRows: 0, totalPages: 1 };

let cloudDatesMap = new Map();
let cloudBaseTotal = 0;
let cloudBaseToday = 0;
let cloudChartTodayPoints = [];
let cloudChartDateCache = new Map();
let cloudEnergyBaseCache = new Map(); // date -> { acc, lastTs }
let cloudDailyDays = [];

let selectedEnergyDate = getLocalDateStr();
let selectedChartDate = getLocalDateStr();
let lastKnownWibDate = getLocalDateStr();
let lastGrafikLiveRenderMs = 0;
let lastCloudSummaryAtMs = 0;
let lastCloudAttemptAtMs = 0;
let dailyHistory = {};

let energyAcc = { pv: 0, mppt: 0, battCharge: 0, battDischarge: 0, load: 0 };
let todayExtremes = { peakPv: 0, peakMppt: 0, maxLux: 0 };

let currentPage = null;
let selectedHmiNode = "bus";
let lastLiveTelemetry = null;
let lastRenderedTelemetry = null;
let dailyViewMode = "chart";
let liveTrendMode = "24h";
let datasheetTab = "table";
let chartRangeMode = "full";
let chartSmoothMode = "smooth5";
let activeAlarmCodes = new Set();
let alarmHistory = [];
let idbPutCounter = 0;

const PAGE_ALIASES = {
  monitor: "monitoring",
  monitoring: "monitoring",
  grafik: "grafik",
  dataset: "datasheet",
  datasheet: "datasheet",
  pengaturan: "pengaturan",
};

const PAGE_TITLES = {
  monitoring: "Monitoring Dashboard",
  grafik: "Grafik & Analitik 24 Jam",
  datasheet: "Datasheet & CSV",
  pengaturan: "Pengaturan Sistem",
};

/* ══════════════════════════════════════════════════════════════════════
   THEME ENGINE (Light Reference Set A & Dark Reference Set B)
═══════════════════════════════════════════════════════════════════════ */
function isDarkTheme() {
  return document.documentElement.classList.contains("theme-dark");
}

function getThemeTokens() {
  const dark = isDarkTheme();
  return {
    dark,
    tickColor: dark ? "#a8a29e" : "#767a9c",
    legendColor: dark ? "#d6d3d1" : "#474a6e",
    gridColor: dark ? "rgba(255,255,255,0.08)" : "rgba(19,16,58,0.07)",
    tooltipBg: dark ? "rgba(20,18,17,0.96)" : "rgba(19,16,58,0.96)",
    tooltipBorder: dark ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.12)",
  };
}

function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.classList.toggle("theme-dark", dark);
  try {
    localStorage.setItem(KEY_THEME_PREF, dark ? "dark" : "light");
  } catch {}

  const railIcon = document.getElementById("railThemeIcon");
  const mobIcon = document.getElementById("mobileThemeIcon");
  const railTip = document.getElementById("railThemeTip");
  const iconName = dark ? "sun" : "moon";
  if (railIcon) railIcon.setAttribute("data-lucide", iconName);
  if (mobIcon) mobIcon.setAttribute("data-lucide", iconName);
  if (railTip) railTip.textContent = dark ? "Mode Terang" : "Mode Gelap";

  const btnLight = document.getElementById("themeBtnLight");
  const btnDark = document.getElementById("themeBtnDark");
  if (btnLight && btnDark) {
    btnLight.style.borderColor = !dark ? "var(--accent-primary)" : "var(--border-card)";
    btnDark.style.borderColor = dark ? "var(--accent-primary)" : "var(--border-card)";
  }

  lucide.createIcons();
  updateAllChartsTheme();
}

function toggleTheme() {
  applyTheme(isDarkTheme() ? "light" : "dark");
}

/* ══════════════════════════════════════════════════════════════════════
   UTILITIES & TOAST
═══════════════════════════════════════════════════════════════════════ */
let toastTimer = null;
function showToast(msg) {
  const container = document.getElementById("toast");
  const msgEl = document.getElementById("toastMsg");
  if (!container || !msgEl) return;
  msgEl.textContent = msg;
  container.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    container.classList.add("hidden");
  }, 3200);
}

function getLocalDateStr(dateObj = new Date()) {
  const baseMs = dateObj instanceof Date ? dateObj.getTime() : Number(dateObj);
  const wibMs = (Number.isFinite(baseMs) ? baseMs : Date.now()) + 7 * 3600000;
  return new Date(wibMs).toISOString().slice(0, 10);
}

function getWibTimeStr(dateObj = new Date()) {
  const baseMs = dateObj instanceof Date ? dateObj.getTime() : Number(dateObj);
  const wibMs = (Number.isFinite(baseMs) ? baseMs : Date.now()) + 7 * 3600000;
  return new Date(wibMs).toISOString().slice(11, 19);
}

function parseWibEpochMs(tsStr) {
  if (typeof tsStr !== "string") return NaN;
  const t = tsStr.trim();
  if (!/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}$/.test(t)) return NaN;
  return Date.parse(`${t.replace(" ", "T")}+07:00`);
}

function syncWibMidnightRollover() {
  const today = getLocalDateStr();
  if (today === lastKnownWibDate) return false;
  const prev = lastKnownWibDate;
  lastKnownWibDate = today;
  if (selectedEnergyDate === prev) selectedEnergyDate = today;
  if (selectedChartDate === prev) selectedChartDate = today;
  return true;
}

function parseTimestamp(tsStr) {
  if (typeof tsStr === "string" && tsStr.includes(" ")) {
    const [datePart, timePart] = tsStr.trim().split(" ");
    const [hh, mm, ss] = (timePart || "00:00:00").split(":").map(Number);
    if (/^\d{4}-\d{2}-\d{2}$/.test(datePart) && !isNaN(hh) && !isNaN(mm)) {
      const sec = isNaN(ss) ? 0 : ss;
      const x = Number((hh + mm / 60 + sec / 3600).toFixed(4));
      const ms = Date.parse(
        `${datePart}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(sec).padStart(2, "0")}+07:00`
      );
      return { dateStr: datePart, x, m: hh * 60 + mm, ms: isNaN(ms) ? Date.now() : ms };
    }
  }
  const now = new Date();
  const timeStr = getWibTimeStr(now);
  const [hh, mm2, ss] = timeStr.split(":").map(Number);
  return {
    dateStr: getLocalDateStr(now),
    x: Number((hh + mm2 / 60 + ss / 3600).toFixed(4)),
    m: hh * 60 + mm2,
    ms: now.getTime(),
  };
}

function formatHourDecimal(hDec) {
  const clamped = Math.max(0, Math.min(24, Number(hDec) || 0));
  const totalSec = Math.round(clamped * 3600);
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const hasAbort = typeof AbortController === "function";
  const ctrl = hasAbort ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const opts = ctrl ? { ...options, signal: ctrl.signal } : options;
    return await fetch(url, opts);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeTelemetry(d) {
  if (!d || typeof d.ts !== "string" || !d.pv || !d.mppt || !d.batt || !d.load) return null;
  const ts = d.ts.trim().replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/, "$1 $2");
  if (!/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}$/.test(ts)) return null;
  return {
    ts,
    sd: Boolean(d.sd),
    lux: Number(Number(d.lux || 0).toFixed(1)),
    temp: Number(Number(d.temp ?? d.temp_c ?? 0).toFixed(2)),
    pv: { v: Number(Number(d.pv.v || 0).toFixed(2)), i: Number(Number(d.pv.i || 0).toFixed(3)), p: Number(Number(d.pv.p || 0).toFixed(2)) },
    mppt: { v: Number(Number(d.mppt.v || 0).toFixed(2)), i: Number(Number(d.mppt.i || 0).toFixed(3)), p: Number(Number(d.mppt.p || 0).toFixed(2)) },
    batt: { v: Number(Number(d.batt.v || 0).toFixed(2)), i: Number(Number(d.batt.i || 0).toFixed(3)), p: Number(Number(d.batt.p || 0).toFixed(2)) },
    load: { v: Number(Number(d.load.v || 0).toFixed(2)), i: Number(Number(d.load.i || 0).toFixed(3)), p: Number(Number(d.load.p || 0).toFixed(2)) },
  };
}

function formatRowToCsv(d) {
  return [
    d.ts,
    d.lux.toFixed(1),
    d.temp.toFixed(2),
    d.pv.v.toFixed(2),
    d.pv.i.toFixed(3),
    d.pv.p.toFixed(2),
    d.mppt.v.toFixed(2),
    d.mppt.i.toFixed(3),
    d.mppt.p.toFixed(2),
    d.batt.v.toFixed(2),
    d.batt.i.toFixed(3),
    d.batt.p.toFixed(2),
    d.load.v.toFixed(2),
    d.load.i.toFixed(3),
    d.load.p.toFixed(2),
  ].join(",");
}

function createOfflineTelemetry(lastSeenTs = "--") {
  return {
    ts: lastSeenTs || "--",
    sd: false,
    lux: 0,
    temp: 0,
    pv: { v: 0, i: 0, p: 0 },
    mppt: { v: 0, i: 0, p: 0 },
    batt: { v: 0, i: 0, p: 0 },
    load: { v: 0, i: 0, p: 0 },
  };
}

function estimateLiFePO4SoC(v) {
  if (v <= 1.0) return 0;
  const table = [
    [10.8, 0], [11.6, 5], [12.0, 10], [12.4, 15], [12.5, 20],
    [12.8, 30], [12.95, 50], [13.1, 70], [13.25, 85], [13.4, 95], [13.6, 100],
  ];
  if (v <= table[0][0]) return 0;
  if (v >= table[table.length - 1][0]) return 100;
  for (let i = 1; i < table.length; i++) {
    if (v <= table[i][0]) {
      const [v0, s0] = table[i - 1];
      const [v1, s1] = table[i];
      return Math.round(s0 + ((v - v0) / (v1 - v0)) * (s1 - s0));
    }
  }
  return 50;
}

/* ══════════════════════════════════════════════════════════════════════
   INDEXEDDB LOCAL CACHE
═══════════════════════════════════════════════════════════════════════ */
function openIDB() {
  return new Promise((resolve) => {
    if (!window.indexedDB) return resolve(null);
    const req = indexedDB.open(IDB_NAME, IDB_VER);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains(IDB_STORE)) {
        database.createObjectStore(IDB_STORE, { keyPath: "ts" });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = () => resolve(null);
  });
}

function idbPutOne(row) {
  if (!db || !row) return;
  try {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(row);
  } catch {}
}

function idbPutMany(rows) {
  return new Promise((resolve) => {
    if (!db || !rows.length) return resolve();
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      for (const r of rows) store.put(r);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function idbGetAll(maxRows = IDB_MAX_ROWS) {
  return new Promise((resolve) => {
    if (!db) return resolve([]);
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const out = [];
      const req = store.openCursor(null, "prev");
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor && out.length < maxRows) {
          out.push(cursor.value);
          cursor.continue();
        } else {
          resolve(out.reverse());
        }
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function idbPrune(maxRows = IDB_MAX_ROWS) {
  return new Promise((resolve) => {
    if (!db) return resolve();
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      const cntReq = store.count();
      cntReq.onsuccess = () => {
        const total = Number(cntReq.result || 0);
        if (total <= maxRows) return resolve();
        let toSkip = maxRows;
        const curReq = store.openCursor(null, "prev");
        curReq.onsuccess = (e) => {
          const cur = e.target.result;
          if (!cur) return resolve();
          toSkip--;
          if (toSkip > 0) cur.continue();
          else {
            if (cur.key) store.delete(IDBKeyRange.upperBound(cur.key, true));
            resolve();
          }
        };
        curReq.onerror = () => resolve();
      };
      cntReq.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function idbClear() {
  return new Promise((resolve) => {
    if (!db) return resolve();
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ══════════════════════════════════════════════════════════════════════
   NAVIGATION & VIEW SWITCHING
═══════════════════════════════════════════════════════════════════════ */
function switchPage(rawPage, instant = false) {
  const page = PAGE_ALIASES[rawPage] || "monitoring";
  if (page === currentPage && !instant) return;

  history.replaceState(null, "", `#${page}`);

  document.querySelectorAll(".rail-btn[id^='nav-']").forEach((btn) => btn.classList.remove("active"));
  document.querySelectorAll(".mobile-dock-btn[id^='mob-']").forEach((btn) => btn.classList.remove("active"));
  document.getElementById(`nav-${page}`)?.classList.add("active");
  document.getElementById(`mob-${page}`)?.classList.add("active");

  document.querySelectorAll(".page-section").forEach((sec) => {
    sec.classList.add("hidden");
    sec.classList.remove("page-entering");
  });

  const target = document.getElementById(`page-${page}`);
  if (target) {
    target.classList.remove("hidden");
    void target.offsetWidth;
    target.classList.add("page-entering");
  }

  const titleEl = document.getElementById("pageTitle");
  if (titleEl) titleEl.textContent = PAGE_TITLES[page];
  currentPage = page;

  if (page === "monitoring") {
    updateLivePowerChart();
    livePowerChart24h.resize();
    livePowerChartLive.resize();
    energyDonutChart.resize();
    dailyBarChart.resize();
  } else if (page === "grafik") {
    renderChartsForDate(selectedChartDate, false);
    ALL_24H_CHARTS.forEach((c) => c.resize());
  } else if (page === "datasheet") {
    onDatasetDateFilterChange();
  }
}

function switchDailyView(view) {
  dailyViewMode = view;
  const cBtn = document.getElementById("dailyTabChart");
  const tBtn = document.getElementById("dailyTabTable");
  const cPnl = document.getElementById("dailyChartPanel");
  const tPnl = document.getElementById("dailyTablePanel");
  if (view === "table") {
    cBtn.classList.remove("active");
    tBtn.classList.add("active");
    cPnl.classList.add("hidden");
    tPnl.classList.remove("hidden");
  } else {
    tBtn.classList.remove("active");
    cBtn.classList.add("active");
    tPnl.classList.add("hidden");
    cPnl.classList.remove("hidden");
    dailyBarChart.resize();
  }
}

function switchDatasheetTab(tab) {
  datasheetTab = tab;
  const tBtn = document.getElementById("dsTabTable");
  const sBtn = document.getElementById("dsTabSpecs");
  const tPnl = document.getElementById("dsPanelTable");
  const sPnl = document.getElementById("dsPanelSpecs");
  const ctrl = document.getElementById("dsTableControls");
  if (tab === "specs") {
    tBtn.classList.remove("active");
    sBtn.classList.add("active");
    tPnl.classList.add("hidden");
    sPnl.classList.remove("hidden");
    ctrl?.classList.add("hidden");
  } else {
    sBtn.classList.remove("active");
    tBtn.classList.add("active");
    sPnl.classList.add("hidden");
    tPnl.classList.remove("hidden");
    ctrl?.classList.remove("hidden");
  }
}

function setChartRangeMode(mode) {
  chartRangeMode = mode === "full" ? "full" : "auto";
  document.getElementById("btnRangeAuto")?.classList.toggle("active", chartRangeMode === "auto");
  document.getElementById("btnRangeFull")?.classList.toggle("active", chartRangeMode === "full");
  renderChartsForDate(selectedChartDate, true);
}

function setChartSmoothMode(mode) {
  chartSmoothMode = mode === "raw" ? "raw" : "smooth5";
  try {
    localStorage.setItem(KEY_SMOOTH_PREF, chartSmoothMode);
  } catch {}
  document.getElementById("btnSmooth5")?.classList.toggle("active", chartSmoothMode === "smooth5");
  document.getElementById("btnSmoothRaw")?.classList.toggle("active", chartSmoothMode === "raw");
  renderChartsForDate(selectedChartDate, true);
}

/* ══════════════════════════════════════════════════════════════════════
   DEVICE STATUS & CLOUD ENGINE
═══════════════════════════════════════════════════════════════════════ */
function evaluateDeviceState() {
  const now = Date.now();
  const mqttFresh = lastMqttPacketAtMs > 0 && now - lastMqttPacketAtMs <= DEVICE_MQTT_TIMEOUT_MS;
  if (mqttFresh) {
    return { online: true, via: "MQTT", ageSec: Math.round((now - lastMqttPacketAtMs) / 1000) };
  }
  let cloudAgeMs = null;
  if (lastCloudLatestRow && lastCloudLatestRow.ts) {
    const wibMs = parseWibEpochMs(lastCloudLatestRow.ts);
    if (Number.isFinite(wibMs)) {
      cloudAgeMs = now - wibMs;
      if (cloudAgeMs >= -120000 && cloudAgeMs <= DEVICE_CLOUD_FRESH_MS) {
        return { online: true, via: "Cloud", ageSec: Math.max(0, Math.round(cloudAgeMs / 1000)) };
      }
    }
  }
  if (mqttLwtStatus === "offline") {
    return { online: false, via: "LWT", ageSec: cloudAgeMs !== null ? Math.max(0, Math.round(cloudAgeMs / 1000)) : null };
  }
  if (cloudAgeMs !== null) {
    return { online: false, via: "TIMEOUT", ageSec: Math.max(0, Math.round(cloudAgeMs / 1000)) };
  }
  return { online: false, via: "INIT", ageSec: null };
}

function syncDeviceLiveDisplay() {
  const state = evaluateDeviceState();
  const pill = document.getElementById("deviceStatusPill");
  const dot = document.getElementById("deviceStatusDot");
  const txt = document.getElementById("deviceStatusText");

  if (state.online) {
    if (pill) pill.className = "inline-flex items-center gap-2 px-3.5 py-2 rounded-full text-xs font-semibold status-pill-online transition cursor-pointer";
    if (dot) dot.className = "scan-led w-2 h-2 rounded-full bg-emerald-500";
    if (txt) txt.textContent = `Online • ${state.via}`;

    if (!isDeviceCurrentlyOnline && lastLiveTelemetry) {
      pushAlarmEntry((lastLiveTelemetry.ts || "").split(" ")[1] || getWibTimeStr(), "SYS-ON", `Perangkat aktif mengirim telemetri (${state.via})`);
    }
    isDeviceCurrentlyOnline = true;
    const activeData = state.via === "MQTT" && lastLiveTelemetry ? lastLiveTelemetry : lastCloudLatestRow || lastLiveTelemetry;
    if (activeData) renderPowerFlowUI(activeData, { offline: false, via: state.via });
  } else {
    if (pill) {
      pill.className =
        state.via === "INIT"
          ? "inline-flex items-center gap-2 px-3.5 py-2 rounded-full text-xs font-semibold ui-pill transition cursor-pointer"
          : "inline-flex items-center gap-2 px-3.5 py-2 rounded-full text-xs font-semibold status-pill-offline transition cursor-pointer";
    }
    if (dot) dot.className = state.via === "INIT" ? "w-2 h-2 rounded-full bg-amber-400 animate-pulse" : "w-2 h-2 rounded-full bg-rose-500";
    if (txt) txt.textContent = state.via === "INIT" ? "Menunggu Data" : "Offline";

    if (isDeviceCurrentlyOnline || (!hasShownInitialOfflineLog && state.via !== "INIT")) {
      hasShownInitialOfflineLog = true;
      const seenInfo = lastDeviceSeenTs ? ` • Terakhir: ${lastDeviceSeenTs} WIB` : "";
      pushAlarmEntry(getWibTimeStr(), "SYS-OFF", `Perangkat tidak mengirim data${seenInfo}`);
    }
    isDeviceCurrentlyOnline = false;
    renderPowerFlowUI(createOfflineTelemetry(lastDeviceSeenTs || "--"), { offline: true, via: state.via });
  }
}

function setCloudUI(ok, label) {
  cloudAvailable = ok;
  const kpiDb = document.getElementById("kpiDbStatus");
  const dbLbl = document.getElementById("dbModeLabel");

  if (ok) {
    if (kpiDb) {
      kpiDb.textContent = "Cloud Aktif";
      kpiDb.className = "text-emerald-500 font-semibold";
    }
    if (dbLbl) {
      dbLbl.textContent = "Supabase Cloud (Aktif)";
      dbLbl.className = "text-xs font-mono text-emerald-500";
    }
  } else {
    if (kpiDb) {
      kpiDb.textContent = "Mode Lokal";
      kpiDb.className = "text-amber-500 font-semibold";
    }
    if (dbLbl) {
      dbLbl.textContent = label || "IndexedDB Lokal";
      dbLbl.className = "text-xs font-mono text-amber-500";
    }
  }
}

async function syncAllData(showNotify = false) {
  const icon = document.querySelector("#btnRailSync i");
  if (icon) icon.classList.add("animate-spin");
  cloudChartDateCache.clear();
  cloudEnergyBaseCache.clear();
  await loadCloudSummary(showNotify);
  await loadDailyStats(false);
  if (icon) icon.classList.remove("animate-spin");
}

async function loadCloudSummary(showNotify = false) {
  if (cloudSummaryInFlight && !showNotify) return;
  cloudSummaryInFlight = true;
  lastCloudAttemptAtMs = Date.now();
  const rolledOver = syncWibMidnightRollover();
  const today = getLocalDateStr();

  try {
    const res = await fetchWithTimeout(`/api/telemetry?mode=summary&date=${encodeURIComponent(today)}`, { cache: "no-store" }, 10000);
    let json = null;
    try {
      json = await res.json();
    } catch {}
    if (!res.ok || !json || !json.ok) {
      cloudConsecutiveErrs++;
      if (cloudConsecutiveErrs === 3) {
        cloudChartDateCache.clear();
        cloudEnergyBaseCache.clear();
        cloudTableCache.clear();
      }
      const errReason = json && json.error
        ? String(json.error).slice(0, 64)
        : res.status === 504
          ? "Cloud Timeout (HTTP 504) — Cek Supabase"
          : `Cloud Error (HTTP ${res.status || "?"})`;
      setCloudUI(false, errReason);
      if (showNotify) {
        showToast(`Cloud belum aktif: ${errReason}`);
      } else if (errReason !== lastCloudErrorAlerted) {
        lastCloudErrorAlerted = errReason;
        showToast(`${errReason} • Menampilkan data lokal`);
      }
      return;
    }

    const recoveredCloud = cloudConsecutiveErrs >= 2;
    cloudConsecutiveErrs = 0;
    setCloudUI(true);
    if (recoveredCloud) {
      pushAlarmEntry(getWibTimeStr(), "SYS-REC", "Koneksi database cloud pulih otomatis");
    }

    lastCloudSummaryAtMs = Date.now();
    lastCloudErrorAlerted = "";
    cloudDatesMap.clear();
    if (Array.isArray(json.dates)) {
      for (const d of json.dates) cloudDatesMap.set(d.date, Number(d.count || 0));
    }
    cloudBaseTotal = Number(json.totalCount || 0);
    cloudBaseToday = Number(json.todayCount || 0);

    cloudChartTodayPoints = [];
    if (Array.isArray(json.chartToday) && json.chartToday.length > 0) {
      dailyHistory[today] = new Map();
      for (const pt of json.chartToday) {
        const c = normalizeTelemetry(pt);
        if (c) {
          upsertHistoryPoint(c);
          cloudChartTodayPoints.push(c);
        }
      }
      cloudChartDateCache.set(today, cloudChartTodayPoints);
      cloudEnergyBaseCache.delete(today);
    } else if (!dailyHistory[today]) {
      dailyHistory[today] = new Map();
    }

    const chartTodayLastTs = cloudChartTodayPoints.length > 0 ? cloudChartTodayPoints[cloudChartTodayPoints.length - 1].ts : "";

    if (Array.isArray(json.latest)) {
      cloudLatestRows = json.latest.map(normalizeTelemetry).filter(Boolean);
      const allPage1Rows = cloudLatestRows.slice().reverse().slice(0, datasetPageSize);
      cloudTableCache.set(`ALL:desc:${datasetPageSize}:1`, {
        rows: allPage1Rows,
        totalRows: cloudBaseTotal,
        totalPages: Math.max(1, Math.ceil(cloudBaseTotal / datasetPageSize)),
      });

      const newestCloudTs = cloudLatestRows.length > 0 ? cloudLatestRows[cloudLatestRows.length - 1].ts : "";
      const liveTail = liveRecentRows.filter((r) => (newestCloudTs ? r.ts > newestCloudTs : false));
      const mergedMap = new Map();
      for (const r of cloudLatestRows) {
        mergedMap.set(r.ts, r);
        if (r.ts.startsWith(today) && (!chartTodayLastTs || r.ts > chartTodayLastTs)) upsertHistoryPoint(r);
      }
      for (const r of recordedDataset) {
        if (r.ts.startsWith(today) && (!chartTodayLastTs || r.ts > chartTodayLastTs)) upsertHistoryPoint(r);
      }
      for (const r of liveTail) {
        mergedMap.set(r.ts, r);
        if (r.ts.startsWith(today) && (!chartTodayLastTs || r.ts > chartTodayLastTs)) upsertHistoryPoint(r);
      }
      liveRecentRows = Array.from(mergedMap.values()).sort((a, b) => a.ts.localeCompare(b.ts));
      if (liveRecentRows.length > 240) liveRecentRows = liveRecentRows.slice(-240);

      const newest = cloudLatestRows[cloudLatestRows.length - 1];
      if (newest) {
        lastCloudLatestRow = newest;
        lastDeviceSeenTs = newest.ts;
      } else {
        lastCloudLatestRow = null;
      }
    }

    syncDeviceLiveDisplay();
    updateLivePowerChart();
    recomputeTodayExtremes();
    syncAccDateDropdown();
    await recomputeSyncedEnergyForSelectedDate();

    const activeFilter = document.getElementById("datasetDateFilter")?.value || "ALL";
    if (currentPage === "datasheet" && datasetPage === 1 && activeFilter !== "ALL") {
      await fetchCloudTablePage(activeFilter, 1);
    }

    updateDatasetStatsUI();
    renderTable();
    if (rolledOver || selectedChartDate === today || getPointsForDate(selectedChartDate).length === 0) {
      renderChartsForDate(selectedChartDate, false);
    } else {
      renderSavedDateChips();
    }
    if (rolledOver) await loadDailyStats(false);
    if (showNotify) showToast(`Sinkronisasi selesai (${cloudBaseTotal.toLocaleString("id-ID")} baris)`);
  } catch (err) {
    cloudConsecutiveErrs++;
    const isTimeout = err && err.name === "AbortError";
    const errLabel = isTimeout ? "Cloud Timeout (>10s) — Mode Lokal" : "Mode Offline / Lokal";
    setCloudUI(false, errLabel);
    if (showNotify || (isTimeout && errLabel !== lastCloudErrorAlerted)) {
      lastCloudErrorAlerted = errLabel;
      showToast(errLabel);
    }
  } finally {
    cloudSummaryInFlight = false;
  }
}

function recomputeTodayExtremes() {
  const today = getLocalDateStr();
  let peakPv = 0;
  let peakMppt = 0;
  let maxLux = 0;
  const scanArr = [...cloudChartTodayPoints, ...liveRecentRows.filter((r) => r.ts.startsWith(today))];
  for (const p of scanArr) {
    if (p.pv.p > peakPv) peakPv = p.pv.p;
    if (p.mppt.p > peakMppt) peakMppt = p.mppt.p;
    if (p.lux > maxLux) maxLux = p.lux;
  }
  todayExtremes = { peakPv, peakMppt, maxLux };
  const livePv = isDeviceCurrentlyOnline && lastRenderedTelemetry ? lastRenderedTelemetry.pv.p : 0;
  const liveLux = isDeviceCurrentlyOnline && lastRenderedTelemetry ? lastRenderedTelemetry.lux : 0;
  const elPeak = document.getElementById("kpiPeakPv");
  const elLux = document.getElementById("cockpitMaxLux");
  if (elPeak) elPeak.textContent = `${Math.max(peakPv, livePv).toFixed(2)} W`;
  if (elLux) elLux.textContent = `${Math.round(Math.max(maxLux, liveLux)).toLocaleString("id-ID")} lx`;
}

function syncAccDateDropdown() {
  const sel = document.getElementById("accDateSelect");
  if (!sel) return;
  const today = getLocalDateStr();
  const dates = Array.from(new Set([today, ...Array.from(cloudDatesMap.keys()), ...Object.keys(dailyHistory)])).sort().reverse();
  if (!dates.includes(selectedEnergyDate)) selectedEnergyDate = today;

  const optionsHtml = dates
    .map((dt) => {
      const suffix = dt === today ? "Hari Ini" : dt;
      return `<option value="${dt}">${suffix}</option>`;
    })
    .join("");
  if (sel.innerHTML !== optionsHtml) sel.innerHTML = optionsHtml;
  sel.value = selectedEnergyDate;
}

async function onAccDateChange(dt) {
  selectedEnergyDate = dt || getLocalDateStr();
  await recomputeSyncedEnergyForSelectedDate();
}

function integrateCloudChartEnergy(points) {
  const acc = { pv: 0, mppt: 0, battCharge: 0, battDischarge: 0, load: 0 };
  if (!Array.isArray(points) || points.length === 0) return { acc, lastTs: "" };

  const sorted = points
    .map((p) => ({ ...p, parsed: parseTimestamp(p.ts) }))
    .sort((a, b) => a.parsed.ms - b.parsed.ms);

  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    let dtH = 1 / 60;
    let pvP = cur.pv.p;
    let mpptP = cur.mppt.p;
    let battP = cur.batt.p;
    let loadP = cur.load.p;

    if (i > 0) {
      const prev = sorted[i - 1];
      const diffH = (cur.parsed.ms - prev.parsed.ms) / 3600000;
      if (diffH > 0 && diffH <= 0.1) {
        dtH = diffH;
        pvP = (prev.pv.p + cur.pv.p) / 2;
        mpptP = (prev.mppt.p + cur.mppt.p) / 2;
        battP = (prev.batt.p + cur.batt.p) / 2;
        loadP = (prev.load.p + cur.load.p) / 2;
      }
    }

    acc.pv += Math.max(0, pvP) * dtH;
    acc.mppt += Math.max(0, mpptP) * dtH;
    if (battP < -0.15) acc.battCharge += Math.abs(battP) * dtH;
    else if (battP > 0.15) acc.battDischarge += Math.abs(battP) * dtH;
    acc.load += Math.max(0, loadP) * dtH;
  }

  return { acc, lastTs: sorted[sorted.length - 1].ts };
}

async function recomputeSyncedEnergyForSelectedDate() {
  const today = getLocalDateStr();
  const targetDate = selectedEnergyDate || today;

  let cachedBase = cloudEnergyBaseCache.get(targetDate);
  if (!cachedBase) {
    let points = [];
    if (targetDate === today && cloudAvailable) {
      points = cloudChartTodayPoints;
    } else if (cloudAvailable) {
      if (cloudChartDateCache.has(targetDate)) {
        points = cloudChartDateCache.get(targetDate);
      } else {
        try {
          const res = await fetchWithTimeout(`/api/telemetry?mode=chart&date=${encodeURIComponent(targetDate)}`, { cache: "no-store" }, 10000);
          if (res.ok) {
            const json = await res.json();
            if (Array.isArray(json.data)) {
              points = json.data.map(normalizeTelemetry).filter(Boolean);
              cloudChartDateCache.set(targetDate, points);
            }
          }
        } catch {}
      }
    }

    if (points.length === 0 && dailyHistory[targetDate]) {
      points = getPointsForDate(targetDate).map((p) => ({
        ts: `${targetDate} ${formatHourDecimal(p.x)}`,
        lux: p.lux,
        temp: p.temp,
        pv: { p: p.pv },
        mppt: { p: p.mppt },
        batt: { p: p.batt },
        load: { p: p.load },
      }));
    }

    cachedBase = integrateCloudChartEnergy(points);
    cloudEnergyBaseCache.set(targetDate, cachedBase);
  }

  const accCopy = { ...cachedBase.acc };
  const cloudLastTs = cachedBase.lastTs;

  if (targetDate === today) {
    const tailRows = liveRecentRows
      .filter((r) => r.ts.startsWith(today) && (!cloudLastTs || r.ts > cloudLastTs))
      .sort((a, b) => a.ts.localeCompare(b.ts));

    let prevMs = cloudLastTs ? parseTimestamp(cloudLastTs).ms : null;
    for (const r of tailRows) {
      const curMs = parseTimestamp(r.ts).ms;
      let dtMs = 1000;
      if (prevMs !== null) {
        const diff = curMs - prevMs;
        dtMs = diff > 0 && diff <= 5000 ? diff : 1000;
      }
      prevMs = curMs;
      const dtH = dtMs / 3600000;
      accCopy.pv += Math.max(0, r.pv.p) * dtH;
      accCopy.mppt += Math.max(0, r.mppt.p) * dtH;
      if (r.batt.i < -0.015) accCopy.battCharge += Math.abs(r.batt.p) * dtH;
      else if (r.batt.i > 0.015) accCopy.battDischarge += Math.abs(r.batt.p) * dtH;
      accCopy.load += Math.max(0, r.load.p) * dtH;
    }
  }

  energyAcc = accCopy;
  renderEnergyAcc();
}

function renderEnergyAcc() {
  document.getElementById("accPv").textContent = `${energyAcc.pv.toFixed(3)} Wh`;
  document.getElementById("accMppt").textContent = `${energyAcc.mppt.toFixed(3)} Wh`;
  document.getElementById("accBattCharge").textContent = `${energyAcc.battCharge.toFixed(3)} Wh`;
  document.getElementById("accBattDischarge").textContent = `${energyAcc.battDischarge.toFixed(3)} Wh`;
  document.getElementById("accLoad").textContent = `${energyAcc.load.toFixed(3)} Wh`;

  if (selectedEnergyDate === getLocalDateStr()) {
    document.getElementById("kpiDailyWh").textContent = energyAcc.mppt.toFixed(2);
    const targetPct = Math.min(100, (energyAcc.mppt / 200) * 100);
    document.getElementById("kpiTargetPct").textContent = `${targetPct.toFixed(1)}%`;
    document.getElementById("kpiDailyBar").style.width = `${targetPct.toFixed(1)}%`;
  }

  const sumAll = energyAcc.mppt + energyAcc.battCharge + energyAcc.battDischarge + energyAcc.load;
  energyDonutChart.data.datasets[0].data =
    sumAll > 0.001 ? [energyAcc.mppt, energyAcc.battCharge, energyAcc.battDischarge, energyAcc.load] : [1, 0, 0, 0];
  energyDonutChart.update("none");
}

async function loadDailyStats(showNotify = false) {
  const rawDays = String(document.getElementById("dailyDaysSelect")?.value || "7").toLowerCase();
  const isAll = rawDays === "all";
  if (cloudAvailable) {
    try {
      const res = await fetchWithTimeout(`/api/telemetry?mode=daily&days=${encodeURIComponent(rawDays)}`, { cache: "no-store" }, 10000);
      if (res.ok) {
        const json = await res.json();
        if (json.ok && Array.isArray(json.days)) {
          cloudDailyDays = json.days;
          renderDailyBarChart();
          renderDailyHistoryTable();
          if (showNotify) showToast(`Histori harian diperbarui (${cloudDailyDays.length} hari)`);
          return;
        }
      }
    } catch {}
  }

  const reqNum = isAll ? 9999 : Number(rawDays) || 7;
  const localDates = Object.keys(dailyHistory).sort().slice(-reqNum);
  cloudDailyDays = localDates.map((dt) => {
    const pts = getPointsForDate(dt).map((p) => ({
      ts: `${dt} ${formatHourDecimal(p.x)}`,
      lux: p.lux,
      temp: p.temp,
      pv: { p: p.pv },
      mppt: { p: p.mppt },
      batt: { p: p.batt },
      load: { p: p.load },
    }));
    const { acc } = integrateCloudChartEnergy(pts);
    return {
      date: dt,
      count: pts.length,
      pvWh: Number(acc.pv.toFixed(3)),
      mpptWh: Number(acc.mppt.toFixed(3)),
      chargeWh: Number(acc.battCharge.toFixed(3)),
      dischargeWh: Number(acc.battDischarge.toFixed(3)),
      loadWh: Number(acc.load.toFixed(3)),
      peakMpptW: pts.length ? Math.max(...pts.map((x) => x.mppt.p)) : 0,
    };
  });
  renderDailyBarChart();
  renderDailyHistoryTable();
  if (showNotify) showToast("Menampilkan histori harian dari data lokal");
}

/* ══════════════════════════════════════════════════════════════════════
   REAL-TIME ENERGY FLOW DIAGRAM & INSPECTOR (ZERO DUPLICATE INDICATORS)
═══════════════════════════════════════════════════════════════════════ */
function updateParticleSpeed(animClass, watts, baseDur) {
  const absW = Math.abs(watts);
  const tier = absW > 25 ? "fast" : absW > 8 ? "med" : "slow";
  const dur = tier === "fast" ? `${(baseDur * 0.6).toFixed(2)}s` : tier === "med" ? `${baseDur.toFixed(2)}s` : `${(baseDur * 1.35).toFixed(2)}s`;
  document.querySelectorAll("." + animClass).forEach((el) => {
    if (el.dataset.tier !== tier) {
      el.dataset.tier = tier;
      el.setAttribute("dur", dur);
    }
  });
}

function setPipeRail(railId, active, color) {
  const rail = document.getElementById(railId);
  if (!rail) return;
  if (color) rail.setAttribute("stroke", color);
  rail.style.opacity = active ? "0.9" : "0";
}

function setParticleGroup(groupId, active) {
  const el = document.getElementById(groupId);
  if (el) el.classList.toggle("active", Boolean(active));
}

function setPillStyle(bgId, txtId, label, active, textColor, borderColor, bgFill = "#171342") {
  const bg = document.getElementById(bgId);
  const txt = document.getElementById(txtId);
  if (bg) {
    bg.setAttribute("stroke", active ? borderColor : "#334155");
    bg.setAttribute("fill", active ? bgFill : "#171342");
  }
  if (txt) {
    txt.textContent = label;
    txt.setAttribute("fill", active ? textColor : "#94a3b8");
  }
}

function selectHmiNode(nodeKey) {
  selectedHmiNode = nodeKey;
  const borderMap = {
    pv: { el: "pvCardBorder", color: "#f59e0b" },
    mppt: { el: "mpptCardBorder", color: "#2dd4bf" },
    bus: { el: "busCardBorder", color: "#2dd4bf" },
    batt: { el: "battCardBorder", color: "#10b981" },
    load: { el: "loadCardBorder", color: "#a855f7" },
  };
  Object.entries(borderMap).forEach(([k, cfg]) => {
    const el = document.getElementById(cfg.el);
    if (el) {
      el.setAttribute("stroke", k === nodeKey ? cfg.color : "rgba(255,255,255,0.14)");
      el.setAttribute("stroke-width", k === nodeKey ? "2.2" : "1.5");
    }
    const btn = document.getElementById(`insp-btn-${k}`);
    if (btn) {
      btn.className =
        k === nodeKey
          ? "insp-tab px-2.5 py-1 rounded-full text-[11px] font-mono bg-[#DDF344] text-[#13103A] font-bold transition"
          : "insp-tab px-2.5 py-1 rounded-full text-[11px] font-mono bg-white/10 text-slate-300 hover:bg-white/15 transition";
    }
  });
  if (lastRenderedTelemetry) {
    renderInspectorBar(lastRenderedTelemetry, !isDeviceCurrentlyOnline);
  }
}

function computeBusVoltageInfo(d) {
  const mpptV = d.mppt.v > 1 ? d.mppt.v : 0;
  const battV = d.batt.v > 1 ? d.batt.v : 0;
  const loadV = d.load.v > 1 ? d.load.v : 0;
  const loadShuntDropV = d.load.i > 0 && loadV > 1 ? d.load.i * 0.1 : 0;
  const loadBusEqV = loadV > 0 ? loadV + loadShuntDropV : 0;

  const vals = [mpptV, battV, loadV].filter((v) => v > 0);
  const busVals = [mpptV, battV, loadBusEqV].filter((v) => v > 0);
  if (vals.length === 0) return { busV: 0, busSpreadV: 0 };

  const maxV = Math.max(...vals);
  const busSpreadV = Math.max(...busVals) - Math.min(...busVals);
  let busV = maxV;
  if (mpptV > 0 && maxV - mpptV <= 0.3) busV = mpptV;
  else if (battV > 0 && maxV - battV <= 0.15) busV = battV;
  return { busV, busSpreadV };
}

function renderInspectorBar(d, isOffline = false) {
  const box = document.getElementById("hmiInspectorDetail");
  if (!box || !d) return;
  if (isOffline) {
    const lastLbl = lastDeviceSeenTs && lastDeviceSeenTs !== "--" ? ` • Terakhir aktif: ${lastDeviceSeenTs} WIB` : "";
    box.innerHTML = `<span class="text-rose-400 font-bold">OFFLINE</span><span>Tidak ada transmisi data terbaru${lastLbl}</span>`;
    return;
  }

  const pvP = d.pv.p;
  const mpptP = d.mppt.p;
  const battP = Math.abs(d.batt.p);
  const loadP = d.load.p;
  const isCharging = d.batt.i < -0.015;
  const isDischarging = d.batt.i > 0.015;
  const pIn = (mpptP > 0.15 ? mpptP : 0) + (isDischarging ? battP : 0);
  const pOut = (loadP > 0.15 ? loadP : 0) + (isCharging ? battP : 0);
  const pDelta = pIn - pOut;
  const busInfo = computeBusVoltageInfo(d);

  if (selectedHmiNode === "pv") {
    box.innerHTML = `<span class="text-amber-300 font-bold">Panel Surya</span><span>${d.pv.v.toFixed(2)}V • ${d.pv.i.toFixed(3)}A</span><span>Daya: <b class="text-white">${pvP.toFixed(2)}W</b></span>`;
  } else if (selectedHmiNode === "mppt") {
    const faultNoPv = mpptP > 0.5 && pvP < 0.2;
    const effStr = faultNoPv ? "BUS ON" : pvP > 0.3 ? `${Math.min(100, (mpptP / pvP) * 100).toFixed(1)}%` : "STANDBY";
    box.innerHTML = `<span class="text-teal-300 font-bold">MPPT</span><span>${d.mppt.v.toFixed(2)}V • ${d.mppt.i.toFixed(3)}A</span><span>Efisiensi: <b class="text-white">${effStr}</b></span>`;
  } else if (selectedHmiNode === "bus") {
    box.innerHTML = `<span class="text-teal-300 font-bold">Bus DC</span><span>Tegangan: <b class="text-white">${busInfo.busV.toFixed(2)}V</b></span><span>Masuk: <b class="text-teal-300">${pIn.toFixed(2)}W</b></span><span>Keluar: <b class="text-purple-300">${pOut.toFixed(2)}W</b></span><span>Selisih: <b class="text-white">${pDelta >= 0 ? "+" : ""}${pDelta.toFixed(2)}W</b></span>`;
  } else if (selectedHmiNode === "batt") {
    const soc = estimateLiFePO4SoC(d.batt.v);
    const dirText = isCharging ? "Mengisi" : isDischarging ? "Menyuplai" : "Standby";
    box.innerHTML = `<span class="text-emerald-300 font-bold">Baterai 4S</span><span>${d.batt.v.toFixed(2)}V • Mode: <b class="text-white">${dirText}</b></span><span>SoC: <b class="text-white">~${soc}%</b></span>`;
  } else if (selectedHmiNode === "load") {
    box.innerHTML = `<span class="text-purple-300 font-bold">Beban</span><span>${d.load.v.toFixed(2)}V • ${d.load.i.toFixed(3)}A</span><span>Beban: <b class="text-white">${Math.min(100, (loadP / 50) * 100).toFixed(1)}%</b></span>`;
  }
}

function pushAlarmEntry(time, code, msg) {
  alarmHistory.unshift({ time, code, msg });
  if (alarmHistory.length > 50) alarmHistory.pop();
  renderAlarmHistoryTable();
}

function clearAlarmHistory() {
  alarmHistory = [];
  activeAlarmCodes.clear();
  renderAlarmHistoryTable();
  showToast("Log status dibersihkan");
}

function renderAlarmHistoryTable() {
  const tbody = document.getElementById("alarmLogBody");
  const badge = document.getElementById("alarmCountBadge");
  if (badge) badge.textContent = alarmHistory.length;
  if (!tbody) return;
  if (alarmHistory.length === 0) {
    tbody.innerHTML = `<tr><td colspan="3" class="py-8 text-center txt-muted font-sans">Belum ada catatan aktivitas.</td></tr>`;
    return;
  }
  tbody.innerHTML = alarmHistory
    .slice(0, 40)
    .map(
      (a) => `
      <tr class="table-row-hover">
        <td class="py-2.5 px-2 txt-muted whitespace-nowrap">${a.time}</td>
        <td class="py-2.5 px-2 whitespace-nowrap"><span class="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-500 font-bold">${a.code}</span></td>
        <td class="py-2.5 px-2 txt-sub font-sans">${a.msg}</td>
      </tr>`
    )
    .join("");
}

function renderPowerFlowUI(d, opts = {}) {
  const isOffline = Boolean(opts.offline);
  const renderSig = `${d.ts}|${isOffline}|${opts.via || ""}|${d.sd}`;
  if (renderSig === lastRenderSignature) return;
  lastRenderSignature = renderSig;
  lastRenderedTelemetry = d;

  const timeOnly = isOffline ? "Offline" : (d.ts || "--:--:--").split(" ")[1] || d.ts;
  const topSub = document.getElementById("topDateSub");
  if (topSub) {
    if (isOffline) {
      topSub.textContent =
        lastDeviceSeenTs && lastDeviceSeenTs !== "--"
          ? `PLTS 50Wp • Terakhir aktif ${lastDeviceSeenTs} WIB`
          : "PLTS 50Wp • Menunggu pengiriman data";
    } else {
      topSub.textContent = `PLTS 50Wp • Pembaruan ${timeOnly} WIB (${opts.via || "Live"})`;
    }
  }

  const sdEl = document.getElementById("kpiSdStatus");
  if (sdEl) {
    sdEl.textContent = isOffline ? "SD: Offline" : d.sd ? "SD: Aktif" : "SD: Nonaktif";
    sdEl.className = isOffline ? "txt-muted" : d.sd ? "text-emerald-500 font-semibold" : "text-rose-500";
  }

  // Weather / Environment KPI
  let skyEmoji = "🌙";
  let skyLabel = "Malam / Gelap";
  let skyShort = "GELAP";
  let skyBadgeCls = "ui-pill";
  if (isOffline) {
    skyEmoji = "🔌";
    skyLabel = "Perangkat Offline";
    skyShort = "OFFLINE";
    skyBadgeCls = "bg-rose-500/15 text-rose-500";
  } else if (d.lux >= 45000) {
    skyEmoji = "🔆";
    skyLabel = "Terik Maksimal";
    skyShort = "TERIK";
    skyBadgeCls = "bg-amber-500/15 text-amber-500";
  } else if (d.lux >= 15000) {
    skyEmoji = "☀️";
    skyLabel = "Cerah Terang";
    skyShort = "CERAH";
    skyBadgeCls = "bg-amber-500/15 text-amber-500";
  } else if (d.lux >= 2500) {
    skyEmoji = "🌤️";
    skyLabel = "Cerah Berawan";
    skyShort = "BERAWAN";
    skyBadgeCls = "bg-sky-500/15 text-sky-500";
  } else if (d.lux >= 150) {
    skyEmoji = "☁️";
    skyLabel = "Mendung";
    skyShort = "MENDUNG";
    skyBadgeCls = "ui-pill";
  }

  document.getElementById("skyIconBig").textContent = skyEmoji;
  document.getElementById("skyTitleBig").textContent = skyLabel;
  const skyBadgeEl = document.getElementById("skyConditionBadge");
  skyBadgeEl.textContent = skyShort;
  skyBadgeEl.className = `text-[10px] font-mono font-bold px-2.5 py-0.5 rounded-full ${skyBadgeCls}`;
  document.getElementById("cockpitLuxVal").textContent = isOffline
    ? "0.0"
    : d.lux >= 1000
      ? d.lux.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })
      : d.lux.toFixed(1);
  document.getElementById("cockpitTempVal").textContent = isOffline ? "0.0 °C" : `${d.temp.toFixed(1)} °C`;
  document.getElementById("cockpitMaxLux").textContent = `${Math.round(Math.max(todayExtremes.maxLux, isOffline ? 0 : d.lux)).toLocaleString("id-ID")} lx`;

  // Power Flow Schematic Nodes
  const pvV = d.pv.v, pvI = d.pv.i, pvP = d.pv.p;
  const mpptV = d.mppt.v, mpptI = d.mppt.i, mpptP = d.mppt.p;
  const battV = d.batt.v, battI = d.batt.i, battP = d.batt.p;
  const loadV = d.load.v, loadI = d.load.i, loadP = d.load.p;

  const pvActive = !isOffline && pvP > 0.15;
  const mpptActive = !isOffline && mpptP > 0.15;
  const loadActive = !isOffline && loadP > 0.15;
  const absBattP = Math.abs(battP);
  const isCharging = !isOffline && battI < -0.015;
  const isDischarging = !isOffline && battI > 0.015;
  const faultMpptNoPv = !isOffline && mpptP > 0.5 && pvP < 0.2;
  const faultPvNoMppt = !isOffline && pvP > 2.0 && mpptP < 0.1;
  const effPct = !isOffline && pvP > 0.3 && !faultMpptNoPv ? Math.min(100, Math.max(0, (mpptP / pvP) * 100)) : 0;
  const soc = isOffline ? 0 : estimateLiFePO4SoC(battV);

  const elPeak = document.getElementById("kpiPeakPv");
  if (elPeak) elPeak.textContent = `${Math.max(todayExtremes.peakPv, isOffline ? 0 : pvP).toFixed(2)} W`;

  const pvPct = isOffline ? 0 : Math.min(100, Math.max(0, (pvP / 50) * 100));
  document.getElementById("svgPvP").textContent = `${pvP.toFixed(2)} W`;
  document.getElementById("svgPvVI").textContent = `${pvV.toFixed(2)}V • ${pvI.toFixed(3)}A`;
  document.getElementById("pvCapBar").setAttribute("width", ((pvPct / 100) * 124).toFixed(1));
  document.getElementById("svgPvPct").textContent = `Kapasitas ${pvPct.toFixed(0)}%`;

  setPipeRail("railPvMppt", pvActive, "#f59e0b");
  setParticleGroup("particles-pv", pvActive);
  if (pvActive) updateParticleSpeed("anim-pv", pvP, 1.1);
  setPillStyle("pillPvBg", "flowValPv", isOffline ? "OFF" : pvActive ? `${pvP.toFixed(1)}W` : "IDLE", pvActive, "#fbbf24", "#f59e0b");

  document.getElementById("svgMpptP").textContent = `${mpptP.toFixed(2)} W`;
  document.getElementById("svgMpptVI").textContent = `${mpptV.toFixed(2)}V • ${mpptI.toFixed(3)}A`;
  const effEl = document.getElementById("svgEff");
  const effBg = document.getElementById("svgEffBg");
  if (isOffline) {
    effEl.textContent = "OFFLINE";
    effEl.setAttribute("fill", "#94a3b8");
    effBg.setAttribute("stroke", "#334155");
  } else if (faultMpptNoPv) {
    effEl.textContent = "Bus Aktif";
    effEl.setAttribute("fill", "#38bdf8");
    effBg.setAttribute("stroke", "#0369a1");
  } else if (pvP > 0.3) {
    effEl.textContent = `Eff: ${effPct.toFixed(1)}%`;
    effEl.setAttribute("fill", "#2dd4bf");
    effBg.setAttribute("stroke", "#0f766e");
  } else {
    effEl.textContent = "Standby";
    effEl.setAttribute("fill", "#94a3b8");
    effBg.setAttribute("stroke", "rgba(255,255,255,0.12)");
  }

  setPipeRail("railMpptBus", mpptActive, "#2dd4bf");
  setParticleGroup("particles-mppt", mpptActive);
  if (mpptActive) updateParticleSpeed("anim-mppt", mpptP, 0.9);

  const busInfo = isOffline ? { busV: 0, busSpreadV: 0 } : computeBusVoltageInfo(d);
  document.getElementById("svgBusV").textContent = `${busInfo.busV.toFixed(2)}V`;

  document.getElementById("svgBattP").textContent = `${absBattP.toFixed(2)} W`;
  document.getElementById("svgBattVI").textContent = `${battV.toFixed(2)}V • ${battI >= 0 ? "+" : ""}${battI.toFixed(3)}A`;
  document.getElementById("svgBattSoc").textContent = !isOffline && battV > 1 ? `SoC ~${soc}%` : "SoC --%";

  const battStateEl = document.getElementById("svgBattState");
  const battBgEl = document.getElementById("svgBattBadgeBg");
  let battActive = false;
  if (isOffline) {
    setPipeRail("railBusBatt", false);
    setParticleGroup("particles-batt-chg", false);
    setParticleGroup("particles-batt-dis", false);
    battStateEl.textContent = "OFFLINE";
    battStateEl.setAttribute("fill", "#fda4af");
    battBgEl.setAttribute("fill", "rgba(244,63,94,0.2)");
    setPillStyle("pillBattBg", "flowBattDir", "OFF", false);
  } else if (isCharging) {
    battActive = true;
    setPipeRail("railBusBatt", true, "#10b981");
    setParticleGroup("particles-batt-chg", true);
    setParticleGroup("particles-batt-dis", false);
    updateParticleSpeed("anim-batt-chg", absBattP, 1.2);
    battStateEl.textContent = "CHARGING";
    battStateEl.setAttribute("fill", "#34d399");
    battBgEl.setAttribute("fill", "rgba(16,185,129,0.22)");
    setPillStyle("pillBattBg", "flowBattDir", `CHG ${absBattP.toFixed(1)}W`, true, "#34d399", "#10b981");
  } else if (isDischarging) {
    battActive = true;
    setPipeRail("railBusBatt", true, "#fb923c");
    setParticleGroup("particles-batt-chg", false);
    setParticleGroup("particles-batt-dis", true);
    updateParticleSpeed("anim-batt-dis", absBattP, 1.2);
    battStateEl.textContent = "DISCHARGING";
    battStateEl.setAttribute("fill", "#fdba74");
    battBgEl.setAttribute("fill", "rgba(249,115,22,0.22)");
    setPillStyle("pillBattBg", "flowBattDir", `DIS ${absBattP.toFixed(1)}W`, true, "#fb923c", "#fb923c");
  } else {
    setPipeRail("railBusBatt", false);
    setParticleGroup("particles-batt-chg", false);
    setParticleGroup("particles-batt-dis", false);
    battStateEl.textContent = "STANDBY";
    battStateEl.setAttribute("fill", "#cbd5e1");
    battBgEl.setAttribute("fill", "rgba(255,255,255,0.08)");
    setPillStyle("pillBattBg", "flowBattDir", "STANDBY", false);
  }

  const loadPct = isOffline ? 0 : Math.min(100, Math.max(0, (loadP / 50) * 100));
  document.getElementById("svgLoadP").textContent = `${loadP.toFixed(2)} W`;
  document.getElementById("svgLoadVI").textContent = `${loadV.toFixed(2)}V • ${loadI.toFixed(3)}A`;
  document.getElementById("svgLoadPct").textContent = `${loadPct.toFixed(0)}% / 50W`;
  document.getElementById("loadCapBar").setAttribute("width", ((loadPct / 100) * 126).toFixed(1));
  setPipeRail("railBusLoad", loadActive, "#a855f7");
  setParticleGroup("particles-load", loadActive);
  if (loadActive) updateParticleSpeed("anim-load", loadP, 1.2);
  setPillStyle("pillLoadBg", "flowValLoad", isOffline ? "OFF" : loadActive ? `${loadP.toFixed(1)}W` : "IDLE", loadActive, "#d8b4fe", "#a855f7");

  // Diagnostics & System Operating Mode Pill
  const iIn = (mpptI > 0 ? mpptI : 0) + (isDischarging ? battI : 0);
  const iOut = (loadI > 0 ? loadI : 0) + (isCharging ? Math.abs(battI) : 0);
  const iDiff = iIn - iOut;
  const anyFlow = !isOffline && (mpptActive || battActive || loadActive);

  const alarms = [];
  if (!isOffline) {
    if (faultMpptNoPv) alarms.push({ code: "ALM-01", msg: `Output MPPT (${mpptP.toFixed(2)}W) aktif tanpa input PV memadai` });
    if (faultPvNoMppt) alarms.push({ code: "ALM-02", msg: `PV menghasilkan ${pvP.toFixed(2)}W namun output MPPT ${mpptP.toFixed(2)}W` });
    if (anyFlow && Math.abs(iDiff) > 0.25) alarms.push({ code: "ALM-03", msg: `Selisih keseimbangan arus DC Bus ${iDiff >= 0 ? "+" : ""}${iDiff.toFixed(3)} A` });
    if (battV > 1.0 && battV < 11.6) alarms.push({ code: "ALM-04", msg: `Tegangan baterai rendah (${battV.toFixed(2)} V)` });
    if (busInfo.busSpreadV > 0.35) alarms.push({ code: "ALM-05", msg: `Deviasi tegangan DC Bus antar node (${busInfo.busSpreadV.toFixed(2)} V)` });
  }

  const currentCodes = new Set(alarms.map((a) => a.code));
  for (const a of alarms) {
    if (!activeAlarmCodes.has(a.code)) pushAlarmEntry(timeOnly, a.code, a.msg);
  }
  activeAlarmCodes = currentCodes;

  const alertPill = document.getElementById("flowAlertPill");
  const alertPillText = document.getElementById("flowAlertPillText");
  if (!isOffline && alarms.length > 0) {
    alertPill.classList.remove("hidden");
    alertPillText.textContent = `${alarms[0].code} (${alarms.length})`;
  } else {
    alertPill.classList.add("hidden");
  }

  const statePill = document.getElementById("hmiSystemStatePill");
  const stateTxt = document.getElementById("hmiSystemStateText");
  const scanLed = document.getElementById("hmiScanLed");
  if (isOffline) {
    statePill.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold uppercase tracking-wider bg-rose-500/20 text-rose-300 border border-rose-400/35";
    stateTxt.textContent = "OFFLINE";
    scanLed.className = "w-1.5 h-1.5 rounded-full bg-rose-400";
  } else if (pvActive && isCharging) {
    statePill.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold uppercase tracking-wider bg-emerald-500/20 text-emerald-300 border border-emerald-400/35";
    stateTxt.textContent = "SOLAR + CHARGE";
    scanLed.className = "scan-led w-1.5 h-1.5 rounded-full bg-emerald-400";
  } else if (pvActive) {
    statePill.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold uppercase tracking-wider bg-teal-500/20 text-teal-300 border border-teal-400/35";
    stateTxt.textContent = "SOLAR AKTIF";
    scanLed.className = "scan-led w-1.5 h-1.5 rounded-full bg-teal-400";
  } else if (isDischarging && loadActive) {
    statePill.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold uppercase tracking-wider bg-orange-500/20 text-orange-300 border border-orange-400/35";
    stateTxt.textContent = "BACKUP BATERAI";
    scanLed.className = "scan-led w-1.5 h-1.5 rounded-full bg-orange-400";
  } else if (anyFlow) {
    statePill.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold uppercase tracking-wider bg-sky-500/20 text-sky-300 border border-sky-400/35";
    stateTxt.textContent = "BUS AKTIF";
    scanLed.className = "scan-led w-1.5 h-1.5 rounded-full bg-sky-400";
  } else {
    statePill.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold uppercase tracking-wider bg-white/10 text-slate-200 border border-white/15";
    stateTxt.textContent = "STANDBY";
    scanLed.className = "scan-led w-1.5 h-1.5 rounded-full bg-slate-300";
  }

  renderInspectorBar(d, isOffline);
}

/* ══════════════════════════════════════════════════════════════════════
   24H CHARTS & LIVE TREND CHARTS
═══════════════════════════════════════════════════════════════════════ */
function upsertHistoryPoint(d) {
  const { dateStr, x, m } = parseTimestamp(d.ts);
  if (!dailyHistory[dateStr]) dailyHistory[dateStr] = new Map();
  dailyHistory[dateStr].set(m, {
    m,
    x,
    lux: d.lux,
    temp: d.temp,
    pv: d.pv.p,
    mppt: d.mppt.p,
    batt: d.batt.p,
    load: d.load.p,
  });
  return dateStr;
}

function getPointsForDate(dateStr) {
  const map = dailyHistory[dateStr];
  if (!map) return [];
  return Array.from(map.values()).sort((a, b) => a.x - b.x);
}

function computeSmoothedValues(points, field, radius = 2) {
  if (radius <= 0 || points.length < 3) return points.map((p) => p[field]);
  const out = new Array(points.length);
  for (let i = 0; i < points.length; i++) {
    let sum = 0;
    let weightSum = 0;
    const xi = points[i].x;
    for (let k = Math.max(0, i - radius); k <= Math.min(points.length - 1, i + radius); k++) {
      if (Math.abs(points[k].x - xi) > CHART_GAP_HOURS) continue;
      let crossesGap = false;
      const s0 = Math.min(i, k);
      const s1 = Math.max(i, k);
      for (let s = s0; s < s1; s++) {
        if (points[s + 1].x - points[s].x > CHART_GAP_HOURS) {
          crossesGap = true;
          break;
        }
      }
      if (crossesGap) continue;
      const w = radius + 1 - Math.abs(k - i);
      sum += Number(points[k][field] || 0) * w;
      weightSum += w;
    }
    out[i] = weightSum > 0 ? Number((sum / weightSum).toFixed(2)) : points[i][field];
  }
  return out;
}

function buildSeriesWithGaps(points, field, useSmooth = false) {
  const vals = useSmooth ? computeSmoothedValues(points, field, 2) : points.map((p) => p[field]);
  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (i > 0 && points[i].x - points[i - 1].x > CHART_GAP_HOURS) {
      out.push({ x: Number((points[i - 1].x + 0.005).toFixed(4)), y: null });
    }
    out.push({ x: points[i].x, y: vals[i] });
  }
  return out;
}

const makeXAxis24h = (step = 2) => ({
  type: "linear",
  min: 0,
  max: 24,
  ticks: {
    stepSize: step,
    color: "#767a9c",
    font: { size: 10, family: "JetBrains Mono, monospace" },
    callback: (v) => `${String(Math.floor(v)).padStart(2, "0")}:${String(Math.round((v % 1) * 60)).padStart(2, "0")}`,
  },
  grid: { color: "rgba(19,16,58,0.07)" },
});

const tooltipTitle24h = (items) => (!items.length ? "" : `${selectedChartDate} • ${formatHourDecimal(items[0].parsed.x)}`);

const chartDefaults = {
  responsive: true,
  maintainAspectRatio: false,
  animation: { duration: 220 },
  interaction: { mode: "nearest", axis: "x", intersect: false },
  plugins: {
    tooltip: {
      backgroundColor: "rgba(19,16,58,0.96)",
      borderColor: "rgba(255,255,255,0.12)",
      borderWidth: 1,
      titleFont: { family: "JetBrains Mono, monospace", size: 10 },
      bodyFont: { family: "JetBrains Mono, monospace", size: 10 },
      padding: 10,
    },
  },
};

function setLiveTrendMode(mode) {
  liveTrendMode = mode === "live" ? "live" : "24h";
  document.getElementById("btnTrend24h")?.classList.toggle("active", liveTrendMode === "24h");
  document.getElementById("btnTrendLive")?.classList.toggle("active", liveTrendMode === "live");
  document.getElementById("wrapTrend24h")?.classList.toggle("hidden", liveTrendMode !== "24h");
  document.getElementById("wrapTrendLive")?.classList.toggle("hidden", liveTrendMode !== "live");
  updateLivePowerChart();
  if (liveTrendMode === "24h") livePowerChart24h.resize();
  else livePowerChartLive.resize();
}

const livePowerChart24h = new Chart(document.getElementById("livePowerChart24h"), {
  type: "line",
  data: {
    datasets: [
      { label: "PV", data: [], borderColor: "#f59e0b", backgroundColor: "rgba(245,158,11,0.10)", fill: true, borderWidth: 2, pointRadius: 0, tension: 0.3, spanGaps: false },
      { label: "MPPT", data: [], borderColor: "#14b8a6", backgroundColor: "rgba(20,184,166,0.10)", fill: true, borderWidth: 2, pointRadius: 0, tension: 0.3, spanGaps: false },
      { label: "Baterai", data: [], borderColor: "#10b981", backgroundColor: "transparent", fill: false, borderWidth: 1.8, pointRadius: 0, tension: 0.3, borderDash: [4, 4], spanGaps: false },
      { label: "Beban", data: [], borderColor: "#a855f7", backgroundColor: "rgba(168,85,247,0.08)", fill: true, borderWidth: 2, pointRadius: 0, tension: 0.3, spanGaps: false },
    ],
  },
  options: {
    ...chartDefaults,
    animation: false,
    scales: {
      x: {
        type: "linear",
        min: 0,
        max: 24,
        ticks: {
          stepSize: 4,
          color: "#767a9c",
          font: { size: 9.5, family: "JetBrains Mono" },
          callback: (v) => `${String(Math.floor(v)).padStart(2, "0")}:00`,
        },
        grid: { color: "rgba(19,16,58,0.07)" },
      },
      y: { suggestedMin: -10, suggestedMax: 15, ticks: { maxTicksLimit: 5, color: "#767a9c", font: { size: 9.5, family: "JetBrains Mono" }, callback: (v) => `${v}W` }, grid: { color: "rgba(19,16,58,0.07)" } },
    },
    plugins: {
      ...chartDefaults.plugins,
      tooltip: {
        ...chartDefaults.plugins.tooltip,
        callbacks: {
          title: (items) => (!items.length ? "" : `${getLocalDateStr()} • ${formatHourDecimal(items[0].parsed.x)}`),
          label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.y).toFixed(2)} W`,
        },
      },
      legend: { labels: { color: "#474a6e", boxWidth: 8, usePointStyle: true, font: { size: 10, family: "Plus Jakarta Sans" } } },
    },
  },
});

const livePowerChartLive = new Chart(document.getElementById("livePowerChartLive"), {
  type: "line",
  data: {
    labels: [],
    datasets: [
      { label: "PV", data: [], borderColor: "#f59e0b", backgroundColor: "rgba(245,158,11,0.10)", fill: true, borderWidth: 2, pointRadius: 0, tension: 0.35 },
      { label: "MPPT", data: [], borderColor: "#14b8a6", backgroundColor: "rgba(20,184,166,0.10)", fill: true, borderWidth: 2, pointRadius: 0, tension: 0.35 },
      { label: "Baterai", data: [], borderColor: "#10b981", backgroundColor: "transparent", fill: false, borderWidth: 1.8, pointRadius: 0, tension: 0.35, borderDash: [4, 4] },
      { label: "Beban", data: [], borderColor: "#a855f7", backgroundColor: "rgba(168,85,247,0.08)", fill: true, borderWidth: 2, pointRadius: 0, tension: 0.35 },
    ],
  },
  options: {
    ...chartDefaults,
    animation: false,
    scales: {
      x: { ticks: { maxTicksLimit: 5, color: "#767a9c", font: { size: 9.5, family: "JetBrains Mono" } }, grid: { display: false } },
      y: { suggestedMin: -10, suggestedMax: 15, ticks: { maxTicksLimit: 5, color: "#767a9c", font: { size: 9.5, family: "JetBrains Mono" }, callback: (v) => `${v}W` }, grid: { color: "rgba(19,16,58,0.07)" } },
    },
    plugins: {
      ...chartDefaults.plugins,
      legend: { labels: { color: "#474a6e", boxWidth: 8, usePointStyle: true, font: { size: 10, family: "Plus Jakarta Sans" } } },
    },
  },
});

const energyDonutChart = new Chart(document.getElementById("energyDonutChart"), {
  type: "doughnut",
  data: {
    labels: ["MPPT (Wh)", "Charge (Wh)", "Discharge (Wh)", "Beban (Wh)"],
    datasets: [
      {
        data: [0.01, 0, 0, 0],
        backgroundColor: ["#14b8a6", "#10b981", "#fb923c", "#a855f7"],
        borderColor: "transparent",
        borderWidth: 2,
        hoverOffset: 4,
      },
    ],
  },
  options: {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    cutout: "68%",
    plugins: {
      legend: { display: false },
      tooltip: {
        ...chartDefaults.plugins.tooltip,
        callbacks: { label: (ctx) => `${ctx.label}: ${Number(ctx.parsed).toFixed(2)} Wh` },
      },
    },
  },
});

const dailyBarChart = new Chart(document.getElementById("dailyBarChart"), {
  type: "bar",
  data: {
    labels: [],
    datasets: [
      { label: "PV Input (Wh)", data: [], backgroundColor: "rgba(245, 158, 11, 0.85)", borderRadius: 6 },
      { label: "MPPT Output (Wh)", data: [], backgroundColor: "rgba(79, 70, 229, 0.88)", borderRadius: 6 },
      { label: "Beban (Wh)", data: [], backgroundColor: "rgba(20, 184, 166, 0.85)", borderRadius: 6 },
    ],
  },
  options: {
    ...chartDefaults,
    scales: {
      x: { ticks: { color: "#767a9c", font: { size: 10, family: "JetBrains Mono" } }, grid: { display: false } },
      y: { min: 0, suggestedMax: 50, ticks: { color: "#767a9c", font: { size: 10, family: "JetBrains Mono" }, callback: (v) => `${v} Wh` }, grid: { color: "rgba(19,16,58,0.07)" } },
    },
    plugins: {
      ...chartDefaults.plugins,
      legend: { labels: { color: "#474a6e", usePointStyle: true, boxWidth: 8, font: { size: 10.5 } } },
      tooltip: { ...chartDefaults.plugins.tooltip, callbacks: { label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.y).toFixed(2)} Wh` } },
    },
  },
});

function makeSingle24hChart(canvasId, label, borderColor, bgColor, unit = "W", allowNegative = false) {
  return new Chart(document.getElementById(canvasId), {
    type: "line",
    data: {
      datasets: [{ label, data: [], borderColor, backgroundColor: bgColor, fill: true, borderWidth: 2.2, pointRadius: 0, pointHoverRadius: 5, tension: 0.28, spanGaps: false }],
    },
    options: {
      ...chartDefaults,
      scales: {
        x: makeXAxis24h(2),
        y: {
          min: allowNegative ? undefined : 0,
          suggestedMin: allowNegative ? -10 : 0,
          suggestedMax: 15,
          ticks: { color: "#767a9c", font: { size: 10, family: "JetBrains Mono, monospace" }, callback: (v) => `${v} ${unit}` },
          grid: { color: "rgba(19,16,58,0.07)" },
        },
      },
      plugins: {
        ...chartDefaults.plugins,
        legend: { display: false },
        tooltip: { ...chartDefaults.plugins.tooltip, callbacks: { title: tooltipTitle24h, label: (ctx) => `${label}: ${Number(ctx.parsed.y).toFixed(2)} ${unit}` } },
      },
    },
  });
}

const chartPv24h = makeSingle24hChart("chartPv24h", "PV Input", "#f59e0b", "rgba(245,158,11,0.12)");
const chartMppt24h = makeSingle24hChart("chartMppt24h", "MPPT Output", "#14b8a6", "rgba(20,184,166,0.12)");
const chartBatt24h = makeSingle24hChart("chartBatt24h", "Baterai LiFePO4", "#10b981", "rgba(16,185,129,0.10)", "W", true);
const chartLoad24h = makeSingle24hChart("chartLoad24h", "Beban Inverter", "#a855f7", "rgba(168,85,247,0.12)");

const chartCompare24h = new Chart(document.getElementById("chartCompare24h"), {
  type: "line",
  data: {
    datasets: [
      { label: "Produksi MPPT (W)", data: [], borderColor: "#4f46e5", backgroundColor: "rgba(79,70,229,0.10)", fill: true, borderWidth: 2.3, pointRadius: 0, pointHoverRadius: 5, tension: 0.28, spanGaps: false },
      { label: "Konsumsi Beban (W)", data: [], borderColor: "#14b8a6", backgroundColor: "rgba(20,184,166,0.08)", fill: true, borderWidth: 2.3, pointRadius: 0, pointHoverRadius: 5, tension: 0.28, spanGaps: false },
    ],
  },
  options: {
    ...chartDefaults,
    scales: {
      x: makeXAxis24h(2),
      y: { min: 0, suggestedMax: 15, ticks: { color: "#767a9c", font: { size: 10, family: "JetBrains Mono" }, callback: (v) => `${v} W` }, grid: { color: "rgba(19,16,58,0.07)" } },
    },
    plugins: {
      ...chartDefaults.plugins,
      tooltip: { ...chartDefaults.plugins.tooltip, callbacks: { title: tooltipTitle24h, label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.y).toFixed(2)} W` } },
      legend: { labels: { color: "#474a6e", usePointStyle: true, boxWidth: 8, font: { size: 11 } } },
    },
  },
});

const luxChart = new Chart(document.getElementById("luxChart"), {
  type: "line",
  data: {
    datasets: [{ label: "Intensitas Cahaya", data: [], borderColor: "#f59e0b", backgroundColor: "rgba(245,158,11,0.12)", fill: true, borderWidth: 2.2, pointRadius: 0, pointHoverRadius: 5, tension: 0.3, spanGaps: false }],
  },
  options: {
    ...chartDefaults,
    scales: {
      x: makeXAxis24h(2),
      y: { min: 0, suggestedMax: 1000, ticks: { color: "#767a9c", font: { size: 10, family: "JetBrains Mono" }, callback: (v) => (v >= 1000 ? `${(v / 1000).toLocaleString("id-ID")}k lx` : `${v} lx`) }, grid: { color: "rgba(19,16,58,0.07)" } },
    },
    plugins: {
      ...chartDefaults.plugins,
      tooltip: { ...chartDefaults.plugins.tooltip, callbacks: { title: tooltipTitle24h, label: (ctx) => `Cahaya: ${Number(ctx.parsed.y).toLocaleString("id-ID", { maximumFractionDigits: 1 })} lx` } },
      legend: { display: false },
    },
  },
});

const tempChart = new Chart(document.getElementById("tempChart"), {
  type: "line",
  data: {
    datasets: [{ label: "Suhu Panel", data: [], borderColor: "#f43f5e", backgroundColor: "rgba(244,63,94,0.12)", fill: true, borderWidth: 2.2, pointRadius: 0, pointHoverRadius: 5, tension: 0.3, spanGaps: false }],
  },
  options: {
    ...chartDefaults,
    scales: {
      x: makeXAxis24h(2),
      y: { suggestedMin: 15, suggestedMax: 60, ticks: { color: "#767a9c", font: { size: 10, family: "JetBrains Mono" }, callback: (v) => `${v} °C` }, grid: { color: "rgba(19,16,58,0.07)" } },
    },
    plugins: {
      ...chartDefaults.plugins,
      tooltip: { ...chartDefaults.plugins.tooltip, callbacks: { title: tooltipTitle24h, label: (ctx) => `Suhu Panel: ${Number(ctx.parsed.y).toFixed(2)} °C` } },
      legend: { display: false },
    },
  },
});

const ALL_24H_CHARTS = [chartPv24h, chartMppt24h, chartBatt24h, chartLoad24h, chartCompare24h, luxChart, tempChart];

function updateAllChartsTheme() {
  const t = getThemeTokens();
  [livePowerChart24h, livePowerChartLive, dailyBarChart, ...ALL_24H_CHARTS].forEach((ch) => {
    if (!ch) return;
    if (ch.options.scales?.x?.ticks) ch.options.scales.x.ticks.color = t.tickColor;
    if (ch.options.scales?.y?.ticks) ch.options.scales.y.ticks.color = t.tickColor;
    if (ch.options.scales?.x?.grid && (ALL_24H_CHARTS.includes(ch) || ch === livePowerChart24h)) ch.options.scales.x.grid.color = t.gridColor;
    if (ch.options.scales?.y?.grid) ch.options.scales.y.grid.color = t.gridColor;
    if (ch.options.plugins?.legend?.labels) ch.options.plugins.legend.labels.color = t.legendColor;
    if (ch.options.plugins?.tooltip) {
      ch.options.plugins.tooltip.backgroundColor = t.tooltipBg;
      ch.options.plugins.tooltip.borderColor = t.tooltipBorder;
    }
    ch.update("none");
  });
  if (energyDonutChart.options.plugins?.tooltip) {
    energyDonutChart.options.plugins.tooltip.backgroundColor = t.tooltipBg;
    energyDonutChart.options.plugins.tooltip.borderColor = t.tooltipBorder;
    energyDonutChart.update("none");
  }
}

function updateLivePowerChart() {
  const sub = document.getElementById("liveTrendSub");
  const today = getLocalDateStr();

  if (liveTrendMode === "24h") {
    const pts = getPointsForDate(today);
    if (sub) {
      sub.textContent = pts.length > 0 ? `24 Jam • ${today} (00:00 – 24:00)` : `24 Jam • ${today} (Menunggu data)`;
    }
    livePowerChart24h.data.datasets[0].data = buildSeriesWithGaps(pts, "pv", true);
    livePowerChart24h.data.datasets[1].data = buildSeriesWithGaps(pts, "mppt", true);
    livePowerChart24h.data.datasets[2].data = buildSeriesWithGaps(pts, "batt", true);
    livePowerChart24h.data.datasets[3].data = buildSeriesWithGaps(pts, "load", true);
    livePowerChart24h.update("none");
    return;
  }

  const slice = liveRecentRows.slice(-120);
  if (slice.length === 0) {
    livePowerChartLive.data.labels = [];
    livePowerChartLive.data.datasets.forEach((ds) => (ds.data = []));
    livePowerChartLive.update("none");
    if (sub) sub.textContent = "Live • Menunggu data terbaru";
    return;
  }
  const labels = slice.map((r) => (r.ts || "").split(" ")[1] || r.ts);
  const firstT = (labels[0] || "").slice(0, 5);
  const lastT = (labels[labels.length - 1] || "").slice(0, 5);
  if (sub) sub.textContent = `${isDeviceCurrentlyOnline ? "Live" : "Terbaru"} • ${slice.length} sampel (${firstT} – ${lastT})`;

  livePowerChartLive.data.labels = labels;
  livePowerChartLive.data.datasets[0].data = slice.map((r) => r.pv.p);
  livePowerChartLive.data.datasets[1].data = slice.map((r) => r.mppt.p);
  livePowerChartLive.data.datasets[2].data = slice.map((r) => r.batt.p);
  livePowerChartLive.data.datasets[3].data = slice.map((r) => r.load.p);
  livePowerChartLive.update("none");
}

function renderDailyBarChart() {
  const days = cloudDailyDays;
  dailyBarChart.data.labels = days.map((d) => d.date.slice(5));
  dailyBarChart.data.datasets[0].data = days.map((d) => Number(d.pvWh || 0));
  dailyBarChart.data.datasets[1].data = days.map((d) => Number(d.mpptWh || 0));
  dailyBarChart.data.datasets[2].data = days.map((d) => Number(d.loadWh || 0));
  dailyBarChart.update();
}

function renderDailyHistoryTable() {
  const tbody = document.getElementById("dailyHistoryBody");
  if (!tbody) return;
  if (cloudDailyDays.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-8 text-center txt-muted font-sans">Belum ada riwayat harian.</td></tr>`;
    return;
  }
  tbody.innerHTML = cloudDailyDays
    .slice()
    .reverse()
    .map(
      (d) => `
      <tr onclick="selectChartDate('${d.date}'); switchPage('grafik')" title="Lihat grafik ${d.date}" class="table-row-hover cursor-pointer">
        <td class="py-2 px-2 text-indigo-500 font-semibold">${d.date}</td>
        <td class="py-2 px-2 text-amber-500">${Number(d.pvWh || 0).toFixed(2)}</td>
        <td class="py-2 px-2 text-teal-500 font-semibold">${Number(d.mpptWh || 0).toFixed(2)}</td>
        <td class="py-2 px-2 text-emerald-500">${Number(d.chargeWh || 0).toFixed(2)}</td>
        <td class="py-2 px-2 text-orange-500">${Number(d.dischargeWh || 0).toFixed(2)}</td>
        <td class="py-2 px-2 text-purple-500 font-semibold">${Number(d.loadWh || 0).toFixed(2)}</td>
        <td class="py-2 px-2 txt-sub">${Number(d.peakMpptW || 0).toFixed(2)} W</td>
        <td class="py-2 px-2 txt-muted">${Number(d.count || 0).toLocaleString("id-ID")}</td>
      </tr>`
    )
    .join("");
}

function renderSavedDateChips() {
  const container = document.getElementById("savedDateChips");
  if (!container) return;
  const today = getLocalDateStr();
  const dates = Array.from(new Set([today, ...Object.keys(dailyHistory), ...Array.from(cloudDatesMap.keys())])).sort().reverse();
  container.innerHTML = dates
    .map((dt) => {
      const cloudCnt = cloudDatesMap.get(dt) || 0;
      const localMin = dailyHistory[dt] ? dailyHistory[dt].size : 0;
      const active = dt === selectedChartDate;
      const label = dt === today ? `${dt} (Hari Ini)` : dt;
      const countLabel = cloudCnt > 0 ? cloudCnt.toLocaleString("id-ID") : `${localMin}m`;
      return `<button onclick="selectChartDate('${dt}')"
        class="px-3 py-1 rounded-full text-[11px] font-mono transition-all ${active ? "btn-primary-dark" : "ui-pill hover:opacity-85"}">
        ${label} <span class="opacity-65">(${countLabel})</span>
      </button>`;
    })
    .join("");
}

function renderChartsForDate(dateStr, animate = true) {
  selectedChartDate = dateStr || getLocalDateStr();
  const today = getLocalDateStr();
  const points = getPointsForDate(selectedChartDate);
  const useSmooth = chartSmoothMode !== "raw";

  const picker = document.getElementById("chartDatePicker");
  if (picker) picker.value = selectedChartDate;

  let xMin = 0;
  let xMax = 24;
  let xStep = 2;
  if (chartRangeMode === "auto" && points.length > 0) {
    const minX = points[0].x;
    const maxX = points[points.length - 1].x;
    xMin = Math.max(0, Math.floor(minX * 2) / 2 - 0.5);
    xMax = Math.min(24, Math.ceil(maxX * 2) / 2 + 0.5);
    if (xMax - xMin < 1) {
      xMin = Math.max(0, minX - 0.5);
      xMax = Math.min(24, xMin + 1);
    }
    const span = xMax - xMin;
    xStep = span <= 3 ? 0.5 : span <= 8 ? 1 : 2;
  }

  const dateLbl = `${selectedChartDate} • ${formatHourDecimal(xMin).slice(0, 5)} – ${formatHourDecimal(xMax).slice(0, 5)}`;
  document.getElementById("powerChartDateLabel").textContent = dateLbl;
  document.getElementById("luxChartDateLabel").textContent = dateLbl;
  document.getElementById("tempChartDateLabel").textContent = dateLbl;
  document.getElementById("chartPointCount").textContent = `${points.length} titik/menit`;

  const badge = document.getElementById("chartModeBadge");
  if (selectedChartDate === today) {
    badge.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-500";
    badge.textContent = "● Live";
  } else {
    badge.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-500";
    badge.textContent = `Histori • ${selectedChartDate}`;
  }

  const peakPv = points.length ? Math.max(...points.map((p) => p.pv)) : 0;
  const peakMppt = points.length ? Math.max(...points.map((p) => p.mppt)) : 0;
  const peakLoad = points.length ? Math.max(...points.map((p) => p.load)) : 0;
  const maxLux = points.length ? Math.max(...points.map((p) => p.lux)) : 0;
  const maxTemp = points.length ? Math.max(...points.map((p) => p.temp)) : 0;

  const dayWhPts = points.map((p) => ({
    ts: `${selectedChartDate} ${formatHourDecimal(p.x)}`,
    lux: p.lux,
    temp: p.temp,
    pv: { p: p.pv },
    mppt: { p: p.mppt },
    batt: { p: p.batt },
    load: { p: p.load },
  }));
  const { acc: dayAcc } = integrateCloudChartEnergy(dayWhPts);

  document.getElementById("statDayPeakPv").textContent = `${peakPv.toFixed(2)} W`;
  document.getElementById("statDayPeakMppt").textContent = `${peakMppt.toFixed(2)} W`;
  document.getElementById("statDayMpptWh").textContent = `${dayAcc.mppt.toFixed(2)} Wh`;
  document.getElementById("statDayLoadWh").textContent = `${dayAcc.load.toFixed(2)} Wh`;
  document.getElementById("statDayMaxLux").textContent = `${Math.round(maxLux).toLocaleString("id-ID")} lx`;
  document.getElementById("statDayMaxTemp").textContent = `${maxTemp.toFixed(2)} °C`;

  document.getElementById("badgePv24h").textContent = `Peak: ${peakPv.toFixed(2)}W • ${dayAcc.pv.toFixed(2)}Wh`;
  document.getElementById("badgeMppt24h").textContent = `Peak: ${peakMppt.toFixed(2)}W • ${dayAcc.mppt.toFixed(2)}Wh`;
  document.getElementById("badgeBatt24h").textContent = `CHG: ${dayAcc.battCharge.toFixed(2)}Wh | DIS: ${dayAcc.battDischarge.toFixed(2)}Wh`;
  document.getElementById("badgeLoad24h").textContent = `Peak: ${peakLoad.toFixed(2)}W • ${dayAcc.load.toFixed(2)}Wh`;

  ALL_24H_CHARTS.forEach((ch) => {
    ch.options.scales.x.min = xMin;
    ch.options.scales.x.max = xMax;
    ch.options.scales.x.ticks.stepSize = xStep;
  });

  const pvSeries = buildSeriesWithGaps(points, "pv", useSmooth);
  const mpptSeries = buildSeriesWithGaps(points, "mppt", useSmooth);
  const battSeries = buildSeriesWithGaps(points, "batt", useSmooth);
  const loadSeries = buildSeriesWithGaps(points, "load", useSmooth);

  chartPv24h.options.scales.y.suggestedMax = Math.max(5, Math.ceil(peakPv * 1.2));
  chartMppt24h.options.scales.y.suggestedMax = Math.max(5, Math.ceil(peakMppt * 1.2));
  chartLoad24h.options.scales.y.suggestedMax = Math.max(5, Math.ceil(peakLoad * 1.2));

  const battVals = points.map((p) => p.batt);
  const minB = battVals.length ? Math.min(-1, ...battVals) : -5;
  const maxB = battVals.length ? Math.max(1, ...battVals) : 5;
  chartBatt24h.options.scales.y.suggestedMin = Math.floor(minB * 1.2);
  chartBatt24h.options.scales.y.suggestedMax = Math.ceil(maxB * 1.2);
  chartCompare24h.options.scales.y.suggestedMax = Math.max(5, Math.ceil(Math.max(peakMppt, peakLoad) * 1.2));
  luxChart.options.scales.y.suggestedMax = Math.max(500, Math.ceil((maxLux * 1.15) / 500) * 500);
  tempChart.options.scales.y.suggestedMax = Math.max(40, Math.ceil((maxTemp + 5) / 5) * 5);

  const updMode = animate ? undefined : "none";
  chartPv24h.data.datasets[0].data = pvSeries;
  chartPv24h.update(updMode);
  chartMppt24h.data.datasets[0].data = mpptSeries;
  chartMppt24h.update(updMode);
  chartBatt24h.data.datasets[0].data = battSeries;
  chartBatt24h.update(updMode);
  chartLoad24h.data.datasets[0].data = loadSeries;
  chartLoad24h.update(updMode);

  chartCompare24h.data.datasets[0].data = mpptSeries;
  chartCompare24h.data.datasets[1].data = loadSeries;
  chartCompare24h.update(updMode);

  luxChart.data.datasets[0].data = buildSeriesWithGaps(points, "lux", useSmooth);
  luxChart.update(updMode);
  tempChart.data.datasets[0].data = buildSeriesWithGaps(points, "temp", useSmooth);
  tempChart.update(updMode);

  renderSavedDateChips();
}

async function selectChartDate(dateStr) {
  if (!dateStr) return;
  selectedChartDate = dateStr;
  if (cloudAvailable && cloudChartDateCache.has(dateStr)) {
    const cached = cloudChartDateCache.get(dateStr) || [];
    if (dateStr !== getLocalDateStr()) dailyHistory[dateStr] = new Map();
    for (const c of cached) upsertHistoryPoint(c);
  }
  renderChartsForDate(dateStr, true);

  if (cloudAvailable) {
    try {
      const res = await fetchWithTimeout(`/api/telemetry?mode=chart&date=${encodeURIComponent(dateStr)}`, { cache: "no-store" }, 10000);
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json.data)) {
          const cleanPts = [];
          dailyHistory[dateStr] = new Map();
          for (const pt of json.data) {
            const c = normalizeTelemetry(pt);
            if (c) {
              upsertHistoryPoint(c);
              cleanPts.push(c);
            }
          }
          cloudChartDateCache.set(dateStr, cleanPts);
          if (dateStr === getLocalDateStr()) {
            cloudChartTodayPoints = cleanPts;
            const lastCloudPtTs = cleanPts.length ? cleanPts[cleanPts.length - 1].ts : "";
            for (const cr of cloudLatestRows) {
              if (cr.ts.startsWith(dateStr) && (!lastCloudPtTs || cr.ts > lastCloudPtTs)) upsertHistoryPoint(cr);
            }
            for (const lr of liveRecentRows) {
              if (lr.ts.startsWith(dateStr) && (!lastCloudPtTs || lr.ts > lastCloudPtTs)) upsertHistoryPoint(lr);
            }
          }
          renderChartsForDate(dateStr, false);
        }
      }
    } catch {}
  }
}

function shiftChartDate(deltaDays) {
  const [y, m, d] = selectedChartDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  selectChartDate(dt.toISOString().slice(0, 10));
}

function goToTodayChart() {
  selectChartDate(getLocalDateStr());
}

/* ══════════════════════════════════════════════════════════════════════
   DATASHEET TABLE, CSV EXPORT & IMPORT
═══════════════════════════════════════════════════════════════════════ */
function tableCacheKey(filterDate, order, limit, page) {
  return `${filterDate}:${order}:${limit}:${page}`;
}

async function fetchCloudTablePage(filterDate = "ALL", page = 1) {
  if (!cloudAvailable) return;
  const safePage = Math.max(1, Number(page) || 1);
  try {
    const res = await fetchWithTimeout(
      `/api/telemetry?mode=table&date=${encodeURIComponent(filterDate)}&page=${safePage}&limit=${datasetPageSize}&order=${datasetSortOrder}`,
      { cache: "no-store" },
      10000
    );
    if (!res.ok) return;
    const json = await res.json();
    if (json.ok && Array.isArray(json.data)) {
      const rows = json.data.map(normalizeTelemetry).filter(Boolean);
      const totalRows = Number(json.totalRows || rows.length || 0);
      const totalPages = Math.max(1, Number(json.totalPages || Math.ceil(totalRows / datasetPageSize) || 1));
      cloudTableCache.set(tableCacheKey(filterDate, datasetSortOrder, datasetPageSize, safePage), {
        rows,
        totalRows,
        totalPages,
      });
      cloudTableMeta = { totalRows, totalPages };
    }
  } catch {}
}

function getKnownTotalPages(filterDate) {
  if (cloudAvailable) {
    const cached = cloudTableCache.get(tableCacheKey(filterDate, datasetSortOrder, datasetPageSize, datasetPage));
    if (cached) return cached.totalPages;
    const totalRows = filterDate === "ALL" ? cloudBaseTotal : cloudDatesMap.get(filterDate) || cloudTableMeta.totalRows || 0;
    return Math.max(1, Math.ceil(totalRows / datasetPageSize), cloudTableMeta.totalPages || 1);
  }
  const totalLocal = getFilteredLocalDataset().length;
  return Math.max(1, Math.ceil(totalLocal / datasetPageSize));
}

async function changeDatasetPage(delta) {
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  const maxP = getKnownTotalPages(filterDate);
  const targetPage = delta === 0 ? 1 : Math.min(maxP, Math.max(1, datasetPage + delta));
  datasetPage = targetPage;
  if (cloudAvailable) await fetchCloudTablePage(filterDate, datasetPage);
  renderTable();
}

async function jumpToDatasetPage(rawPage) {
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  const maxP = getKnownTotalPages(filterDate);
  const parsed = Math.max(1, Math.min(maxP, parseInt(rawPage, 10) || 1));
  datasetPage = parsed;
  if (cloudAvailable) await fetchCloudTablePage(filterDate, datasetPage);
  renderTable();
}

async function goToLastDatasetPage() {
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  const maxP = getKnownTotalPages(filterDate);
  datasetPage = maxP;
  if (cloudAvailable) await fetchCloudTablePage(filterDate, datasetPage);
  renderTable();
}

async function setDatasetSortOrder(order) {
  datasetSortOrder = order === "asc" ? "asc" : "desc";
  document.getElementById("btnSortDesc")?.classList.toggle("active", datasetSortOrder === "desc");
  document.getElementById("btnSortAsc")?.classList.toggle("active", datasetSortOrder === "asc");
  datasetPage = 1;
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  if (cloudAvailable) await fetchCloudTablePage(filterDate, 1);
  renderTable();
}

async function onDatasetPageSizeChange(rawSize) {
  datasetPageSize = Number(rawSize) === 100 ? 100 : 50;
  datasetPage = 1;
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  if (cloudAvailable) await fetchCloudTablePage(filterDate, 1);
  renderTable();
}

async function onDatasetDateInputChange(dateVal) {
  const filterEl = document.getElementById("datasetDateFilter");
  if (!filterEl) return;
  const target = dateVal || "ALL";
  if (target !== "ALL" && !Array.from(filterEl.options).some((o) => o.value === target)) {
    const opt = document.createElement("option");
    opt.value = target;
    opt.textContent = target;
    filterEl.appendChild(opt);
  }
  filterEl.value = target;
  await onDatasetDateFilterChange();
}

async function onDatasetDateFilterChange() {
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  const dateInp = document.getElementById("datasetDateInput");
  if (dateInp) dateInp.value = filterDate !== "ALL" ? filterDate : "";
  datasetPage = 1;
  renderTable();
  if (!cloudAvailable) return;
  if (filterDate !== "ALL") {
    await fetchCloudTablePage(filterDate, 1);
    renderTable();
  } else {
    if (Date.now() - lastCloudSummaryAtMs >= 4000) await loadCloudSummary(false);
    const key = tableCacheKey("ALL", datasetSortOrder, datasetPageSize, 1);
    if (!cloudTableCache.has(key)) await fetchCloudTablePage("ALL", 1);
    renderTable();
  }
}

function updateDatasetStatsUI() {
  const today = getLocalDateStr();
  let localToday = 0;
  const dateSet = new Set(cloudDatesMap.keys());
  for (let i = 0; i < recordedDataset.length; i++) {
    const dt = recordedDataset[i].ts.slice(0, 10);
    if (!cloudAvailable) dateSet.add(dt);
    if (dt === today) localToday++;
  }

  const latestCloudTs = cloudLatestRows.length > 0 ? cloudLatestRows[cloudLatestRows.length - 1].ts : "";
  const liveDeltaAll = cloudAvailable ? liveRecentRows.filter((r) => !latestCloudTs || r.ts > latestCloudTs).length : 0;
  const liveDeltaToday = cloudAvailable ? liveRecentRows.filter((r) => r.ts.startsWith(today) && (!latestCloudTs || r.ts > latestCloudTs)).length : 0;
  if (liveDeltaToday > 0) dateSet.add(today);

  const displayTotal = cloudAvailable ? cloudBaseTotal + liveDeltaAll : recordedDataset.length;
  const displayToday = cloudAvailable ? cloudBaseToday + liveDeltaToday : localToday;

  const kpiTotal = document.getElementById("kpiTotalRows");
  const kpiToday = document.getElementById("kpiTodayRows");
  const recCnt = document.getElementById("recordCount");
  const todayCnt = document.getElementById("todayRecordCount");
  if (kpiTotal) kpiTotal.textContent = displayTotal.toLocaleString("id-ID");
  if (kpiToday) kpiToday.textContent = displayToday.toLocaleString("id-ID");
  if (recCnt) recCnt.textContent = displayTotal.toLocaleString("id-ID");
  if (todayCnt) todayCnt.textContent = displayToday.toLocaleString("id-ID");

  const btnFiltered = document.getElementById("btnExportFiltered");
  const btnAll = document.getElementById("btnExportAll");
  if (btnFiltered) btnFiltered.disabled = displayTotal === 0;
  if (btnAll) btnAll.disabled = displayTotal === 0;

  const filterEl = document.getElementById("datasetDateFilter");
  if (filterEl) {
    const prevVal = filterEl.value;
    const sortedDates = Array.from(dateSet).sort().reverse();
    if (prevVal && prevVal !== "ALL" && !sortedDates.includes(prevVal)) sortedDates.push(prevVal);
    const optionsHtml =
      `<option value="ALL">Semua Tanggal (${displayTotal.toLocaleString("id-ID")})</option>` +
      sortedDates
        .map((dt) => {
          const cnt = cloudDatesMap.get(dt);
          return `<option value="${dt}">${dt}${cnt ? ` (${cnt.toLocaleString("id-ID")})` : ""}</option>`;
        })
        .join("");
    if (filterEl.innerHTML !== optionsHtml) {
      filterEl.innerHTML = optionsHtml;
      filterEl.value = sortedDates.includes(prevVal) ? prevVal : "ALL";
    }
  }
}

function getFilteredLocalDataset(forceAll = false) {
  const filterDate = forceAll ? "ALL" : document.getElementById("datasetDateFilter")?.value || "ALL";
  if (!filterDate || filterDate === "ALL") return recordedDataset;
  return recordedDataset.filter((r) => r.ts.startsWith(filterDate));
}

function renderTable() {
  const tbody = document.getElementById("tableBody");
  if (!tbody) return;
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  const pageLbl = document.getElementById("tablePageLabel");
  const pageInp = document.getElementById("tablePageInput");
  const firstBtn = document.getElementById("btnTableFirst");
  const prevBtn = document.getElementById("btnTablePrev");
  const nextBtn = document.getElementById("btnTableNext");
  const lastBtn = document.getElementById("btnTableLast");

  let latestRows = [];
  let totalPages = 1;
  let totalRows = 0;

  if (cloudAvailable) {
    const key = tableCacheKey(filterDate, datasetSortOrder, datasetPageSize, datasetPage);
    const cached = cloudTableCache.get(key);
    const baseRows = cached
      ? cached.rows
      : filterDate === "ALL" && datasetSortOrder === "desc" && datasetPage === 1
        ? cloudLatestRows.slice().reverse().slice(0, datasetPageSize)
        : [];
    totalRows = cached ? cached.totalRows : filterDate === "ALL" ? cloudBaseTotal : cloudDatesMap.get(filterDate) || 0;
    totalPages = cached ? cached.totalPages : Math.max(1, Math.ceil(totalRows / datasetPageSize));

    if (datasetSortOrder === "desc" && datasetPage === 1) {
      const newestCloudTs = cloudLatestRows.length > 0 ? cloudLatestRows[cloudLatestRows.length - 1].ts : "";
      const map = new Map();
      for (const r of baseRows) map.set(r.ts, r);
      for (const r of liveRecentRows) {
        if ((filterDate === "ALL" || r.ts.startsWith(filterDate)) && (!newestCloudTs || r.ts > newestCloudTs)) {
          map.set(r.ts, r);
        }
      }
      latestRows = Array.from(map.values()).sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, datasetPageSize);
    } else {
      latestRows = baseRows;
    }
  } else {
    const baseLocal = getFilteredLocalDataset();
    const localAll = datasetSortOrder === "asc" ? baseLocal.slice() : baseLocal.slice().reverse();
    totalRows = localAll.length;
    totalPages = Math.max(1, Math.ceil(totalRows / datasetPageSize));
    if (datasetPage > totalPages) datasetPage = totalPages;
    const start = (datasetPage - 1) * datasetPageSize;
    latestRows = localAll.slice(start, start + datasetPageSize);
  }

  if (pageLbl) pageLbl.textContent = `/ ${totalPages.toLocaleString("id-ID")} (${totalRows.toLocaleString("id-ID")} baris)`;
  if (pageInp) {
    pageInp.max = String(totalPages);
    pageInp.value = String(datasetPage);
  }
  if (firstBtn) firstBtn.disabled = datasetPage <= 1;
  if (prevBtn) prevBtn.disabled = datasetPage <= 1;
  if (nextBtn) nextBtn.disabled = datasetPage >= totalPages;
  if (lastBtn) lastBtn.disabled = datasetPage >= totalPages;

  if (latestRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="15" class="py-10 text-center txt-muted font-sans text-xs">${
      cloudAvailable ? "Memuat data dari database atau belum ada baris pada filter ini." : "Belum ada data terekam untuk filter ini."
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = latestRows
    .map(
      (r) => `
      <tr class="table-row-hover transition-colors">
        <td class="py-2.5 px-3.5 txt-muted">${r.ts}</td>
        <td class="py-2.5 px-2.5 text-amber-500">${r.lux.toFixed(1)}</td>
        <td class="py-2.5 px-2.5 text-rose-500">${r.temp.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.pv.v.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.pv.i.toFixed(3)}</td>
        <td class="py-2.5 px-2.5 text-amber-500 font-semibold">${r.pv.p.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.mppt.v.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.mppt.i.toFixed(3)}</td>
        <td class="py-2.5 px-2.5 text-teal-500 font-semibold">${r.mppt.p.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.batt.v.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.batt.i.toFixed(3)}</td>
        <td class="py-2.5 px-2.5 text-emerald-500 font-semibold">${r.batt.p.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.load.v.toFixed(2)}</td>
        <td class="py-2.5 px-2.5 txt-sub">${r.load.i.toFixed(3)}</td>
        <td class="py-2.5 px-3.5 text-purple-500 font-semibold">${r.load.p.toFixed(2)}</td>
      </tr>`
    )
    .join("");
}

function updateRecordBtnUI() {
  const btn = document.getElementById("btnRecord");
  if (!btn) return;
  if (isRecording) {
    btn.className = "text-[11px] font-bold px-3 py-1 rounded-full bg-amber-400 text-slate-950 transition";
    btn.textContent = "Rekam: Aktif";
  } else {
    btn.className = "text-[11px] font-bold px-3 py-1 rounded-full ui-pill transition";
    btn.textContent = "Rekam: Dijeda";
  }
}

function toggleRecord() {
  isRecording = !isRecording;
  try {
    localStorage.setItem(KEY_RECORD_PREF, isRecording ? "1" : "0");
  } catch {}
  updateRecordBtnUI();
}

function saveSyncPref() {
  try {
    localStorage.setItem(KEY_SYNC_PREF, document.getElementById("chkSyncApi").checked ? "1" : "0");
  } catch {}
}

async function resetDataset() {
  const filterDate = document.getElementById("datasetDateFilter")?.value || "ALL";
  const scope = filterDate && filterDate !== "ALL" ? `tanggal ${filterDate}` : "SEMUA tanggal";
  if (!confirm(`Hapus dataset untuk ${scope} di browser dan Cloud?`)) return;

  if (filterDate && filterDate !== "ALL") {
    recordedDataset = recordedDataset.filter((r) => !r.ts.startsWith(filterDate));
    pendingApiQueue = pendingApiQueue.filter((r) => !r.ts.startsWith(filterDate));
    liveRecentRows = liveRecentRows.filter((r) => !r.ts.startsWith(filterDate));
    cloudLatestRows = cloudLatestRows.filter((r) => !r.ts.startsWith(filterDate));
    cloudTableCache.clear();
    cloudChartDateCache.delete(filterDate);
    cloudEnergyBaseCache.delete(filterDate);
    datasetPage = 1;
    seenTimestamps = new Set(recordedDataset.map((r) => r.ts));
    delete dailyHistory[filterDate];
    cloudDatesMap.delete(filterDate);
    await idbClear();
    await idbPutMany(recordedDataset);
  } else {
    recordedDataset = [];
    seenTimestamps.clear();
    pendingApiQueue = [];
    liveRecentRows = [];
    cloudLatestRows = [];
    cloudTableCache.clear();
    cloudChartDateCache.clear();
    cloudEnergyBaseCache.clear();
    datasetPage = 1;
    dailyHistory = {};
    cloudDatesMap.clear();
    cloudDailyDays = [];
    cloudBaseTotal = 0;
    cloudBaseToday = 0;
    await idbClear();
  }

  if (cloudAvailable) {
    const q = filterDate && filterDate !== "ALL" ? `?date=${encodeURIComponent(filterDate)}` : "";
    await fetch(`/api/telemetry${q}`, { method: "DELETE" }).catch(() => {});
    await loadCloudSummary(false);
    await loadDailyStats(false);
  }
  updateDatasetStatsUI();
  renderTable();
  renderChartsForDate(selectedChartDate);
  renderDailyBarChart();
  renderDailyHistoryTable();
  showToast(`Dataset ${scope} telah dihapus`);
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportCSV(forceAll = false) {
  const filterDate = forceAll ? "ALL" : document.getElementById("datasetDateFilter")?.value || "ALL";
  const filename = filterDate !== "ALL" ? `barokah_jaya_${filterDate}.csv` : `barokah_jaya_plts_all.csv`;

  if (cloudAvailable) {
    await flushApiQueue(false);
    showToast("Menyiapkan file CSV...");
    try {
      const res = await fetch(`/api/telemetry?format=csv&date=${encodeURIComponent(filterDate)}`, { cache: "no-store" });
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok || contentType.includes("application/json")) {
        let errMsg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j?.error) errMsg = j.error;
        } catch {}
        showToast(`Gagal mengunduh CSV: ${errMsg}`);
        return;
      }
      const csvText = await res.text();
      triggerBlobDownload(new Blob([csvText], { type: "text/csv;charset=utf-8;" }), filename);
      showToast(`CSV diunduh (${filename})`);
      return;
    } catch {
      showToast("Gagal terhubung ke Cloud, mengekspor data lokal...");
    }
  }

  const list = getFilteredLocalDataset(forceAll);
  if (list.length === 0) {
    showToast("Belum ada data untuk diekspor");
    return;
  }
  const rows = list.map(formatRowToCsv).join("\n");
  triggerBlobDownload(new Blob([`${CSV_HEADER}\n${rows}`], { type: "text/csv;charset=utf-8;" }), filename);
  showToast(`CSV lokal diunduh (${list.length} baris)`);
}

async function mergeIncomingBatch(rawRows, pushToCloud = false) {
  const newRows = [];
  let lastDate = null;
  for (const raw of rawRows) {
    const d = normalizeTelemetry(raw);
    if (!d) continue;
    lastDate = upsertHistoryPoint(d);
    if (!seenTimestamps.has(d.ts)) {
      seenTimestamps.add(d.ts);
      recordedDataset.push(d);
      newRows.push(d);
    }
  }
  if (newRows.length > 0) {
    recordedDataset.sort((a, b) => a.ts.localeCompare(b.ts));
    if (recordedDataset.length > IDB_MAX_ROWS) {
      recordedDataset.splice(0, recordedDataset.length - IDB_MAX_ROWS);
      seenTimestamps = new Set(recordedDataset.map((r) => r.ts));
    }
    await idbPutMany(recordedDataset.slice(-IDB_MAX_ROWS));
    await idbPrune(IDB_MAX_ROWS);
    updateDatasetStatsUI();
    renderTable();

    if (pushToCloud && cloudAvailable && document.getElementById("chkSyncApi")?.checked) {
      for (let i = 0; i < newRows.length; i += 300) {
        const chunk = newRows.slice(i, i + 300);
        await fetch("/api/telemetry", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ batch: chunk }),
        }).catch(() => {});
      }
      cloudTableCache.clear();
      cloudChartDateCache.clear();
      cloudEnergyBaseCache.clear();
      await loadCloudSummary(false);
      await loadDailyStats(false);
    }
  }
  return { added: newRows.length, lastDate };
}

function importCsvFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (e) => {
    const text = String(e.target?.result || "").replace(/^\uFEFF/, "");
    const lines = text.trim().split(/\r?\n/);
    if (lines.length === 0) return;

    const firstLine = lines[0];
    const delim = firstLine.includes(";") && !firstLine.includes(",") ? ";" : ",";
    const startIdx = firstLine.toLowerCase().includes("timestamp") ? 1 : 0;

    const parsed = [];
    for (let i = startIdx; i < lines.length; i++) {
      const cols = lines[i].split(delim);
      if (cols.length < 15) continue;
      parsed.push({
        ts: cols[0].trim(),
        sd: true,
        lux: parseFloat(cols[1]) || 0,
        temp: parseFloat(cols[2]) || 0,
        pv: { v: parseFloat(cols[3]) || 0, i: parseFloat(cols[4]) || 0, p: parseFloat(cols[5]) || 0 },
        mppt: { v: parseFloat(cols[6]) || 0, i: parseFloat(cols[7]) || 0, p: parseFloat(cols[8]) || 0 },
        batt: { v: parseFloat(cols[9]) || 0, i: parseFloat(cols[10]) || 0, p: parseFloat(cols[11]) || 0 },
        load: { v: parseFloat(cols[12]) || 0, i: parseFloat(cols[13]) || 0, p: parseFloat(cols[14]) || 0 },
      });
    }

    showToast("Memproses & menggabungkan file CSV...");
    const { added, lastDate } = await mergeIncomingBatch(parsed, true);
    if (lastDate) await selectChartDate(lastDate);
    showToast(`CSV berhasil digabung (+${added} baris baru)`);
    event.target.value = "";
  };
  reader.readAsText(file);
}

/* ══════════════════════════════════════════════════════════════════════
   API QUEUE & MQTT REAL-TIME
═══════════════════════════════════════════════════════════════════════ */
async function flushApiQueue(useBeacon = false) {
  if (!cloudAvailable || !document.getElementById("chkSyncApi")?.checked) return;
  if (pendingApiQueue.length === 0) return;

  if (useBeacon && navigator.sendBeacon) {
    while (pendingApiQueue.length > 0) {
      const batch = pendingApiQueue.splice(0, 120);
      const ok = navigator.sendBeacon("/api/telemetry", new Blob([JSON.stringify({ batch })], { type: "application/json" }));
      if (!ok) {
        pendingApiQueue.unshift(...batch);
        break;
      }
    }
    return;
  }

  const batch = pendingApiQueue.splice(0, 120);
  const bodyStr = JSON.stringify({ batch });
  try {
    const res = await fetchWithTimeout("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bodyStr,
    }, 10000);
    if (!res.ok) {
      pendingApiQueue.unshift(...batch);
      let errMsg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) errMsg = String(j.error).slice(0, 80);
      } catch {}
      if (errMsg !== lastCloudErrorAlerted) {
        lastCloudErrorAlerted = errMsg;
        showToast(`Gagal sinkron Cloud: ${errMsg}`);
      }
      if (pendingApiQueue.length > 600) pendingApiQueue.splice(0, pendingApiQueue.length - 600);
      return false;
    }
    lastCloudErrorAlerted = "";
    return true;
  } catch {
    pendingApiQueue.unshift(...batch);
    if (pendingApiQueue.length > 600) pendingApiQueue.splice(0, pendingApiQueue.length - 600);
    return false;
  }
}

function setMqttStatusUI(state) {
  const badge = document.getElementById("mqttConnBadge");
  const btn = document.getElementById("btnConnect");
  if (state === "Connected") {
    isConnected = true;
    if (badge) {
      badge.textContent = "Terhubung";
      badge.className = "px-3 py-1 rounded-full text-[11px] font-mono font-semibold bg-emerald-500/15 text-emerald-500";
    }
    if (btn) {
      btn.innerHTML = '<i data-lucide="wifi-off" class="w-4 h-4"></i> Putuskan Koneksi';
      lucide.createIcons();
    }
  } else if (state === "Connecting") {
    if (badge) {
      badge.textContent = "Menghubungkan...";
      badge.className = "px-3 py-1 rounded-full text-[11px] font-mono font-semibold bg-amber-500/15 text-amber-500";
    }
  } else {
    isConnected = false;
    if (badge) {
      badge.textContent = "Terputus";
      badge.className = "px-3 py-1 rounded-full text-[11px] font-mono font-semibold bg-rose-500/15 text-rose-500";
    }
    if (btn) {
      btn.innerHTML = '<i data-lucide="plug" class="w-4 h-4"></i> Hubungkan MQTT';
      lucide.createIcons();
    }
  }
}

function connectMqtt(isAuto = false) {
  if (client) {
    try {
      client.end(true);
    } catch {}
    client = null;
  }
  manualDisconnect = false;
  const brokerUrl = document.getElementById("brokerUrl")?.value.trim() || DEFAULT_MQTT.brokerUrl;
  const username = document.getElementById("mqttUser")?.value.trim() || DEFAULT_MQTT.username;
  const password = document.getElementById("mqttPass")?.value || DEFAULT_MQTT.password;
  const topic = document.getElementById("mqttTopic")?.value.trim() || DEFAULT_MQTT.topic;

  try {
    localStorage.setItem(KEY_MQTT_CFG, JSON.stringify({ brokerUrl, username, password, topic }));
  } catch {}

  setMqttStatusUI("Connecting");
  const statusTopic = `${topic}/status`;
  client = mqtt.connect(brokerUrl, {
    username,
    password,
    keepalive: 30,
    reconnectPeriod: 2500,
    connectTimeout: 10000,
    clean: true,
  });

  client.on("connect", () => {
    mqttDownSinceMs = 0;
    setMqttStatusUI("Connected");
    client.subscribe([topic, statusTopic]);
    if (!isAuto) showToast("Terhubung ke broker MQTT");
  });

  client.on("reconnect", () => {
    if (!manualDisconnect) {
      if (mqttDownSinceMs === 0) mqttDownSinceMs = Date.now();
      setMqttStatusUI("Connecting");
    }
  });

  client.on("message", (recvTopic, payload) => {
    if (recvTopic === statusTopic) {
      const st = payload.toString().trim().toLowerCase();
      mqttLwtStatus = st === "offline" || st === "online" ? st : null;
      if (mqttLwtStatus === "offline") {
        lastMqttPacketAtMs = 0;
        syncDeviceLiveDisplay();
      }
      return;
    }
    try {
      handleIncomingTelemetry(JSON.parse(payload.toString()));
    } catch {}
  });

  client.on("close", () => {
    setMqttStatusUI(manualDisconnect ? "Disconnected" : "Connecting");
    if (manualDisconnect) {
      mqttDownSinceMs = 0;
      lastMqttPacketAtMs = 0;
      syncDeviceLiveDisplay();
    } else if (mqttDownSinceMs === 0) {
      mqttDownSinceMs = Date.now();
    }
  });

  client.on("error", () => {
    if (manualDisconnect) setMqttStatusUI("Disconnected");
    else {
      setMqttStatusUI("Connecting");
      if (mqttDownSinceMs === 0) mqttDownSinceMs = Date.now();
    }
  });
}

function toggleMqtt() {
  if (isConnected && client) {
    manualDisconnect = true;
    client.end(true);
    client = null;
    setMqttStatusUI("Disconnected");
    return;
  }
  connectMqtt(false);
}

function handleIncomingTelemetry(rawD) {
  const d = normalizeTelemetry(rawD);
  if (!d) return;
  const rolledOver = syncWibMidnightRollover();
  lastMqttPacketAtMs = Date.now();
  mqttLwtStatus = "online";
  lastLiveTelemetry = d;
  lastDeviceSeenTs = d.ts;

  if (d.lux > todayExtremes.maxLux) todayExtremes.maxLux = d.lux;
  if (d.pv.p > todayExtremes.peakPv) todayExtremes.peakPv = d.pv.p;
  if (d.mppt.p > todayExtremes.peakMppt) todayExtremes.peakMppt = d.mppt.p;

  syncDeviceLiveDisplay();

  const ptDate = d.ts.slice(0, 10);
  const isNewChartDate = !dailyHistory[ptDate];
  const pointDate = upsertHistoryPoint(d);

  if (!liveRecentRows.some((r) => r.ts === d.ts)) {
    liveRecentRows.push(d);
    if (liveRecentRows.length > 240) liveRecentRows.shift();
    updateLivePowerChart();
    if (selectedEnergyDate === getLocalDateStr()) {
      recomputeSyncedEnergyForSelectedDate();
    }
  }
  if (currentPage === "grafik") {
    if (pointDate === selectedChartDate) {
      const nowMs = Date.now();
      if (rolledOver || nowMs - lastGrafikLiveRenderMs >= 3000) {
        lastGrafikLiveRenderMs = nowMs;
        renderChartsForDate(selectedChartDate, false);
      }
    } else if (isNewChartDate || rolledOver) {
      renderSavedDateChips();
    }
  }

  const isNewTimestamp = !seenTimestamps.has(d.ts);
  if (isRecording && isNewTimestamp) {
    seenTimestamps.add(d.ts);
    recordedDataset.push(d);
    if (recordedDataset.length > IDB_MAX_ROWS) {
      recordedDataset.splice(0, recordedDataset.length - IDB_MAX_ROWS);
    }
    if (seenTimestamps.size > IDB_MAX_ROWS * 2) {
      seenTimestamps = new Set(recordedDataset.map((r) => r.ts));
    }
    idbPutOne(d);
    idbPutCounter++;
    if (idbPutCounter >= 300) {
      idbPutCounter = 0;
      idbPrune(IDB_MAX_ROWS);
    }
    if (cloudAvailable && document.getElementById("chkSyncApi")?.checked) pendingApiQueue.push(d);
    updateDatasetStatsUI();
    if (currentPage === "datasheet" && datasheetTab === "table") renderTable();
  }
  if (rolledOver) {
    syncAccDateDropdown();
    loadDailyStats(false);
  }
}

function copyApiEndpoint() {
  const text = document.getElementById("apiEndpointHint")?.textContent || "";
  if (!text) return;
  navigator.clipboard?.writeText(text).then(() => showToast("Endpoint disalin ke clipboard"));
}

/* ══════════════════════════════════════════════════════════════════════
   STARTUP & LIFECYCLE
═══════════════════════════════════════════════════════════════════════ */
async function hydrateLocalDatasetFromIdb() {
  const storedRows = await idbGetAll(IDB_MAX_ROWS);
  if (storedRows.length > 0) {
    storedRows.sort((a, b) => a.ts.localeCompare(b.ts));
    for (const row of storedRows) {
      const clean = normalizeTelemetry(row);
      if (!clean) continue;
      if (!seenTimestamps.has(clean.ts)) {
        seenTimestamps.add(clean.ts);
        recordedDataset.push(clean);
      }
      upsertHistoryPoint(clean);
    }
    recordedDataset.sort((a, b) => a.ts.localeCompare(b.ts));
    if (recordedDataset.length > IDB_MAX_ROWS) {
      recordedDataset.splice(0, recordedDataset.length - IDB_MAX_ROWS);
      seenTimestamps = new Set(recordedDataset.map((r) => r.ts));
    }
    const mergedLive = new Map();
    for (const r of recordedDataset.slice(-120)) mergedLive.set(r.ts, r);
    for (const r of liveRecentRows) mergedLive.set(r.ts, r);
    liveRecentRows = Array.from(mergedLive.values()).sort((a, b) => a.ts.localeCompare(b.ts)).slice(-240);
    const newestLocal = liveRecentRows[liveRecentRows.length - 1];
    if (newestLocal && (!lastDeviceSeenTs || newestLocal.ts > lastDeviceSeenTs)) {
      lastDeviceSeenTs = newestLocal.ts;
    }
  }
  syncDeviceLiveDisplay();
  updateLivePowerChart();
  recomputeTodayExtremes();
  await recomputeSyncedEnergyForSelectedDate();
  syncAccDateDropdown();
  updateDatasetStatsUI();
  renderTable();
  renderChartsForDate(selectedChartDate, false);
  return storedRows;
}

window.addEventListener("DOMContentLoaded", async () => {
  applyTheme(isDarkTheme() ? "dark" : "light");

  const hintEl = document.getElementById("apiEndpointHint");
  if (hintEl) hintEl.textContent = `${window.location.origin}/api/telemetry`;

  try {
    const savedCfg = localStorage.getItem(KEY_MQTT_CFG);
    if (savedCfg) {
      const c = JSON.parse(savedCfg);
      if (c.brokerUrl) document.getElementById("brokerUrl").value = c.brokerUrl;
      if (c.username) document.getElementById("mqttUser").value = c.username;
      if (c.password) document.getElementById("mqttPass").value = c.password;
      if (c.topic) document.getElementById("mqttTopic").value = c.topic;
    }
  } catch {}

  try {
    const recPref = localStorage.getItem(KEY_RECORD_PREF);
    isRecording = recPref === null ? true : recPref === "1";
    updateRecordBtnUI();

    const syncPref = localStorage.getItem(KEY_SYNC_PREF);
    document.getElementById("chkSyncApi").checked = syncPref === null ? true : syncPref === "1";

    const smoothPref = localStorage.getItem(KEY_SMOOTH_PREF);
    if (smoothPref === "raw" || smoothPref === "smooth5") setChartSmoothMode(smoothPref);
  } catch {}

  selectHmiNode("bus");
  syncDeviceLiveDisplay();

  const initialPage = window.location.hash.replace("#", "") || "monitoring";
  switchPage(initialPage, true);

  db = await openIDB();
  idbPrune(IDB_MAX_ROWS);

  connectMqtt(true);
  // Tampilkan cache lokal IndexedDB instan saat muat/refresh agar data tidak hilang jika Cloud lambat atau timeout
  await hydrateLocalDatasetFromIdb();
  await loadCloudSummary(false);

  if (cloudAvailable && recordedDataset.length > 0) {
    // Sinkronkan sisa baris lokal di IndexedDB yang belum sempat terkirim ke Cloud sebelum refresh/tutup tab
    const newestCloudTs = cloudLatestRows.length > 0 ? cloudLatestRows[cloudLatestRows.length - 1].ts : "";
    const today = getLocalDateStr();
    const unsynced = newestCloudTs
      ? recordedDataset.filter((r) => r && r.ts > newestCloudTs && r.ts.startsWith(today))
      : [];
    if (unsynced.length > 0) {
      if (document.getElementById("chkSyncApi")?.checked) {
        pendingApiQueue.push(...unsynced);
        await flushApiQueue(false);
        await loadCloudSummary(false);
      }
    }
  }

  await loadDailyStats(false);

  setInterval(() => {
    const wasOnline = isDeviceCurrentlyOnline;
    const rolledOver = syncWibMidnightRollover();
    syncDeviceLiveDisplay();
    if (wasOnline !== isDeviceCurrentlyOnline) updateLivePowerChart();

    if (!manualDisconnect && navigator.onLine !== false && !isConnected) {
      if (mqttDownSinceMs === 0) mqttDownSinceMs = Date.now();
      else if (Date.now() - mqttDownSinceMs >= 25000) {
        mqttDownSinceMs = Date.now();
        mqttRecoveryCount++;
        connectMqtt(true);
        if (mqttRecoveryCount <= 5) {
          pushAlarmEntry(getWibTimeStr(), "SYS-REC", `Pemulihan koneksi MQTT otomatis (#${mqttRecoveryCount})`);
        }
      }
    } else if (isConnected) {
      mqttDownSinceMs = 0;
    }

    if (rolledOver) {
      syncAccDateDropdown();
      loadCloudSummary(false);
      loadDailyStats(false);
    }
  }, 2000);

  setInterval(async () => {
    const nowMs = Date.now();
    try {
      await flushApiQueue(false);
    } catch {}
    if (cloudConsecutiveErrs >= 2 && nowMs - lastCloudAttemptAtMs < 60000) return;
    // Saat MQTT aktif + data hari ini sudah termuat, hemat egress Supabase (cek ulang tiap 2 menit)
    const minIntervalMs =
      isConnected && isDeviceCurrentlyOnline && cloudAvailable && cloudChartTodayPoints.length > 0 ? 120000 : 30000;
    if (nowMs - lastCloudAttemptAtMs < minIntervalMs) return;
    try {
      await loadCloudSummary(false);
    } catch {
      cloudConsecutiveErrs++;
    }
  }, 15000);

  setInterval(async () => {
    if (cloudConsecutiveErrs >= 2) return;
    try {
      await loadDailyStats(false);
    } catch {}
  }, 600000);
});

function handleWebRuntimeRecovery(errLabel) {
  const nowMs = Date.now();
  if (nowMs - lastSysErrLogAtMs < 15000) return;
  lastSysErrLogAtMs = nowMs;
  pushAlarmEntry(getWibTimeStr(), "SYS-ERR", `Pemulihan otomatis: ${String(errLabel || "Unknown").slice(0, 64)}`);
  cloudChartDateCache.clear();
  cloudEnergyBaseCache.clear();
  cloudTableCache.clear();
  if (!isConnected && !manualDisconnect) connectMqtt(true);
  loadCloudSummary(false);
}

window.addEventListener("error", (e) => {
  if (e?.message) handleWebRuntimeRecovery(e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  if (e?.reason) handleWebRuntimeRecovery(e.reason?.message || e.reason);
});
window.addEventListener("pagehide", () => flushApiQueue(true));
window.addEventListener("online", () => {
  if (!isConnected && !manualDisconnect) connectMqtt(true);
  flushApiQueue(false);
  loadCloudSummary(false);
  loadDailyStats(false);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushApiQueue(true);
  else {
    const rolledOver = syncWibMidnightRollover();
    if (!isConnected && !manualDisconnect) connectMqtt(true);
    loadCloudSummary(false);
    if (rolledOver) loadDailyStats(false);
  }
});
