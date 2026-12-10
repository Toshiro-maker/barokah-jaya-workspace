const CSV_HEADER =
  "timestamp,lux,temp_c,pv_v,pv_i,pv_p,mppt_v,mppt_i,mppt_p,batt_v,batt_i,batt_p,load_v,load_i,load_p";

function cleanEnvValue(val) {
  return String(val || "").trim().replace(/^["']|["']$/g, "");
}

function getSupabaseCfg() {
  const rawUrl = cleanEnvValue(process.env.SUPABASE_URL);
  const key = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!rawUrl || !key) return { error: "Environment Variables SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY belum diatur di Vercel." };

  if (!/^https?:\/\//i.test(rawUrl)) {
    return { error: "SUPABASE_URL di Vercel tidak valid (harus diawali https://... bukan API key)." };
  }

  // Ambil origin murni (mencegah error PGRST125 jika SUPABASE_URL di Vercel terlanjur diisi .../rest/v1)
  let url = rawUrl.replace(/\/rest\/v1.*$/i, "").replace(/\/+$/, "");
  try {
    url = new URL(rawUrl).origin;
  } catch {}

  return { url, key };
}

function sbHeaders(key, extra = {}) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function sbFetch(url, options = {}, timeoutMs = 8500) {
  const hasAbort = typeof AbortController === "function";
  const ctrl = hasAbort ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const opts = ctrl ? { ...options, signal: ctrl.signal } : options;
    return await fetch(url, opts);
  } catch (err) {
    if (err && err.name === "AbortError") {
      const timeoutErr = new Error(`Supabase timeout (>${(timeoutMs / 1000).toFixed(1)}s) — cek quota/CPU Supabase`);
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function setGetCacheHeaders(res, sMaxAge = 15, swr = 30) {
  res.setHeader("Cache-Control", `public, max-age=0, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
}

function buildDateRangeFilter(dateStr) {
  if (!dateStr || dateStr === "ALL" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return "";
  const start = encodeURIComponent(`${dateStr} 00:00:00`);
  const end = encodeURIComponent(`${dateStr} 23:59:59`);
  return `&ts=gte.${start}&ts=lte.${end}`;
}

function normalizeIncoming(d) {
  if (!d || typeof d.ts !== "string" || !d.pv || !d.mppt || !d.batt || !d.load) return null;
  const ts = d.ts.trim().replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/, "$1 $2");
  if (!/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}$/.test(ts)) return null;
  return {
    ts,
    sd: Boolean(d.sd),
    lux: Number(Number(d.lux || 0).toFixed(1)),
    temp_c: Number(Number(d.temp ?? d.temp_c ?? 0).toFixed(2)),
    pv_v: Number(Number(d.pv.v || 0).toFixed(2)),
    pv_i: Number(Number(d.pv.i || 0).toFixed(3)),
    pv_p: Number(Number(d.pv.p || 0).toFixed(2)),
    mppt_v: Number(Number(d.mppt.v || 0).toFixed(2)),
    mppt_i: Number(Number(d.mppt.i || 0).toFixed(3)),
    mppt_p: Number(Number(d.mppt.p || 0).toFixed(2)),
    batt_v: Number(Number(d.batt.v || 0).toFixed(2)),
    batt_i: Number(Number(d.batt.i || 0).toFixed(3)),
    batt_p: Number(Number(d.batt.p || 0).toFixed(2)),
    load_v: Number(Number(d.load.v || 0).toFixed(2)),
    load_i: Number(Number(d.load.i || 0).toFixed(3)),
    load_p: Number(Number(d.load.p || 0).toFixed(2)),
  };
}

function dbRowToClient(r) {
  return {
    ts: r.ts,
    sd: Boolean(r.sd),
    lux: Number(r.lux || 0),
    temp: Number(r.temp_c || 0),
    pv: { v: Number(r.pv_v || 0), i: Number(r.pv_i || 0), p: Number(r.pv_p || 0) },
    mppt: { v: Number(r.mppt_v || 0), i: Number(r.mppt_i || 0), p: Number(r.mppt_p || 0) },
    batt: { v: Number(r.batt_v || 0), i: Number(r.batt_i || 0), p: Number(r.batt_p || 0) },
    load: { v: Number(r.load_v || 0), i: Number(r.load_i || 0), p: Number(r.load_p || 0) },
  };
}

function dbRowToCsv(r) {
  return [
    r.ts,
    Number(r.lux || 0).toFixed(1),
    Number(r.temp_c || 0).toFixed(2),
    Number(r.pv_v || 0).toFixed(2),
    Number(r.pv_i || 0).toFixed(3),
    Number(r.pv_p || 0).toFixed(2),
    Number(r.mppt_v || 0).toFixed(2),
    Number(r.mppt_i || 0).toFixed(3),
    Number(r.mppt_p || 0).toFixed(2),
    Number(r.batt_v || 0).toFixed(2),
    Number(r.batt_i || 0).toFixed(3),
    Number(r.batt_p || 0).toFixed(2),
    Number(r.load_v || 0).toFixed(2),
    Number(r.load_i || 0).toFixed(3),
    Number(r.load_p || 0).toFixed(2),
  ].join(",");
}

async function fetchExactCount(cfg, dateStr = "") {
  const filter = buildDateRangeFilter(dateStr);
  const res = await sbFetch(`${cfg.url}/rest/v1/plts_telemetry?select=ts${filter}`, {
    method: "HEAD",
    headers: sbHeaders(cfg.key, { Prefer: "count=exact" }),
  }, 6000);
  if (!res.ok) return 0;
  const range = res.headers.get("content-range") || "";
  const slashIdx = range.indexOf("/");
  if (slashIdx < 0) return 0;
  const n = Number(range.slice(slashIdx + 1));
  return Number.isFinite(n) ? n : 0;
}

async function fetchChartDay(cfg, dateStr) {
  const byMin = new Map();
  let rpcOk = false;
  let lastRpcTs = "";
  let rpcTruncated = false;

  const pushRows = (rows) => {
    let added = 0;
    for (const r of rows) {
      if (typeof r.ts === "string" && r.ts.length >= 16) {
        const minKey = r.ts.slice(0, 16);
        if (!byMin.has(minKey)) added++;
        byMin.set(minKey, r);
        if (!lastRpcTs || r.ts > lastRpcTs) lastRpcTs = r.ts;
      }
    }
    return added;
  };

  // 1. Jalur cepat: RPC get_plts_chart_day dengan ?limit=1000&offset=... + Range-Unit (hindari duplikasi 0..999 oleh PostgREST POST)
  for (const from of [0, 1000]) {
    const res = await sbFetch(
      `${cfg.url}/rest/v1/rpc/get_plts_chart_day?limit=1000&offset=${from}`,
      {
        method: "POST",
        headers: sbHeaders(cfg.key, {
          "Range-Unit": "items",
          Range: `${from}-${from + 999}`,
        }),
        body: JSON.stringify({ p_date: dateStr }),
      },
      7500
    );
    if (!res.ok) {
      if (from === 1000 && rpcOk && byMin.size >= 1000) rpcTruncated = true;
      break;
    }
    rpcOk = true;
    const chunk = await res.json();
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    const newlyAdded = pushRows(chunk);
    if (from === 1000 && newlyAdded === 0) {
      // PostgREST / fungsi SQL tetap mengembalikan 0..999 atau capped di 1000 baris
      rpcTruncated = true;
      break;
    }
    if (chunk.length < 1000) break;
  }

  // 2. Fallback otomatis jika RPC belum ada ATAU terpotong di 1000 baris (~16.6 jam)
  if ((!rpcOk || rpcTruncated) && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const tailFilter = rpcTruncated && lastRpcTs
      ? `&ts=gt.${encodeURIComponent(lastRpcTs)}&ts=lte.${encodeURIComponent(`${dateStr} 23:59:59`)}`
      : buildDateRangeFilter(dateStr);

    let sparseOk = false;
    for (let page = 0; page < 5; page++) {
      const from = page * 1000;
      const to = from + 999;
      const res = await sbFetch(
        `${cfg.url}/rest/v1/plts_telemetry?select=ts,lux,temp_c,pv_p,mppt_p,batt_p,load_p${tailFilter}&or=(ts.like.*:59,ts.like.*:30,ts.like.*:00)&order=ts.asc`,
        { headers: sbHeaders(cfg.key, { Range: `${from}-${to}` }) },
        6500
      );
      if (!res.ok) break;
      sparseOk = true;
      const chunk = await res.json();
      if (!Array.isArray(chunk) || chunk.length === 0) break;
      pushRows(chunk);
      if (chunk.length < 1000) break;
    }

    if (sparseOk) {
      const latestTailRes = await sbFetch(
        `${cfg.url}/rest/v1/plts_telemetry?select=ts,lux,temp_c,pv_p,mppt_p,batt_p,load_p${tailFilter}&order=ts.desc&limit=1`,
        { headers: sbHeaders(cfg.key) },
        5000
      );
      if (latestTailRes.ok) {
        const lt = await latestTailRes.json();
        if (Array.isArray(lt) && lt.length > 0) pushRows(lt);
      }
    } else {
      for (let page = 0; page < 15; page++) {
        const from = page * 1000;
        const to = from + 999;
        const res = await sbFetch(
          `${cfg.url}/rest/v1/plts_telemetry?select=ts,lux,temp_c,pv_p,mppt_p,batt_p,load_p${tailFilter}&order=ts.asc`,
          { headers: sbHeaders(cfg.key, { Range: `${from}-${to}` }) },
          6000
        );
        if (!res.ok) break;
        const chunk = await res.json();
        if (!Array.isArray(chunk) || chunk.length === 0) break;
        pushRows(chunk);
        if (chunk.length < 1000) break;
      }
    }
  }

  const all = Array.from(byMin.values()).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

  return all.map((r) => ({
    ts: r.ts,
    lux: Number(r.lux || 0),
    temp: Number(r.temp_c || 0),
    pv: { v: 0, i: 0, p: Number(r.pv_p || 0) },
    mppt: { v: 0, i: 0, p: Number(r.mppt_p || 0) },
    batt: { v: 0, i: 0, p: Number(r.batt_p || 0) },
    load: { v: 0, i: 0, p: Number(r.load_p || 0) },
  }));
}

function summarizeDayPoints(dateStr, points, rowCount = 0) {
  let pvWh = 0, mpptWh = 0, chargeWh = 0, dischargeWh = 0, loadWh = 0;
  let peakPvW = 0, peakMpptW = 0, maxLux = 0, maxTemp = 0;

  if (Array.isArray(points) && points.length > 0) {
    const parseMs = (ts) => {
      const m = Date.parse(String(ts || "").replace(" ", "T"));
      return Number.isFinite(m) ? m : 0;
    };
    const sorted = points.slice().sort((a, b) => parseMs(a.ts) - parseMs(b.ts));
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      if (cur.pv.p > peakPvW) peakPvW = cur.pv.p;
      if (cur.mppt.p > peakMpptW) peakMpptW = cur.mppt.p;
      if (cur.lux > maxLux) maxLux = cur.lux;
      if (cur.temp > maxTemp) maxTemp = cur.temp;

      let dtH = 1 / 60;
      let pvP = cur.pv.p, mpptP = cur.mppt.p, battP = cur.batt.p, loadP = cur.load.p;
      if (i > 0) {
        const prev = sorted[i - 1];
        const diffH = (parseMs(cur.ts) - parseMs(prev.ts)) / 3600000;
        if (diffH > 0 && diffH <= 0.1) {
          dtH = diffH;
          pvP = (prev.pv.p + cur.pv.p) / 2;
          mpptP = (prev.mppt.p + cur.mppt.p) / 2;
          battP = (prev.batt.p + cur.batt.p) / 2;
          loadP = (prev.load.p + cur.load.p) / 2;
        }
      }
      pvWh += Math.max(0, pvP) * dtH;
      mpptWh += Math.max(0, mpptP) * dtH;
      if (battP < -0.15) chargeWh += Math.abs(battP) * dtH;
      else if (battP > 0.15) dischargeWh += Math.abs(battP) * dtH;
      loadWh += Math.max(0, loadP) * dtH;
    }
  }

  return {
    date: dateStr,
    count: rowCount || (Array.isArray(points) ? points.length : 0),
    pointsCount: Array.isArray(points) ? points.length : 0,
    pvWh: Number(pvWh.toFixed(3)),
    mpptWh: Number(mpptWh.toFixed(3)),
    chargeWh: Number(chargeWh.toFixed(3)),
    dischargeWh: Number(dischargeWh.toFixed(3)),
    loadWh: Number(loadWh.toFixed(3)),
    peakPvW: Number(peakPvW.toFixed(2)),
    peakMpptW: Number(peakMpptW.toFixed(2)),
    maxLux: Number(maxLux.toFixed(1)),
    maxTemp: Number(maxTemp.toFixed(2)),
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const cfg = getSupabaseCfg();
  if (cfg.error) {
    return res.status(503).json({
      ok: false,
      cloud: false,
      error: cfg.error,
    });
  }

  try {
    // ==================== GET ====================
    if (req.method === "GET") {
      const mode = req.query?.mode ? String(req.query.mode) : "";
      const format = req.query?.format ? String(req.query.format) : "";
      const filterDate = req.query?.date ? String(req.query.date).trim() : "";

      // 1. Export CSV langsung dari Supabase (15 kolom persis Arduino)
      if (format === "csv") {
        const csvLines = [CSV_HEADER];
        const pageSize = 1000;
        const maxPages = 500;
        const dateFilter = buildDateRangeFilter(filterDate);

        for (let page = 0; page < maxPages; page++) {
          const from = page * pageSize;
          const to = from + pageSize - 1;
          const url = `${cfg.url}/rest/v1/plts_telemetry?select=ts,lux,temp_c,pv_v,pv_i,pv_p,mppt_v,mppt_i,mppt_p,batt_v,batt_i,batt_p,load_v,load_i,load_p${dateFilter}&order=ts.asc`;

          const r = await sbFetch(url, {
            headers: sbHeaders(cfg.key, { Range: `${from}-${to}` }),
          }, 8000);
          if (!r.ok) {
            const errTxt = await r.text();
            return res.status(500).json({ ok: false, error: errTxt });
          }
          const rows = await r.json();
          if (!Array.isArray(rows) || rows.length === 0) break;
          for (const row of rows) csvLines.push(dbRowToCsv(row));
          if (rows.length < pageSize) break;
        }

        const fname =
          filterDate && filterDate !== "ALL"
            ? `${filterDate}.csv`
            : `barokah_jaya_plts_cloud_all.csv`;
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${fname}"`);
        return res.status(200).send(csvLines.join("\n"));
      }

      // 2. Data Grafik 24 Jam untuk 1 tanggal spesifik
      if (mode === "chart" && filterDate) {
        const chartPoints = await fetchChartDay(cfg, filterDate);
        const todayWib = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
        setGetCacheHeaders(res, filterDate < todayWib ? 60 : 15, filterDate < todayWib ? 180 : 30);
        return res.status(200).json({
          ok: true,
          cloud: true,
          date: filterDate,
          count: chartPoints.length,
          data: chartPoints,
        });
      }

      // 2b. Ringkasan Energi Harian multi-hari (untuk Bar Chart & Tabel Histori Produksi/Konsumsi Harian)
      if (mode === "daily") {
        const rawDays = String(req.query?.days || "7").toLowerCase();
        const wantAll = rawDays === "all";
        const reqDays = wantAll ? 120 : Math.min(120, Math.max(1, Number(rawDays) || 7));
        const datesRes = await sbFetch(`${cfg.url}/rest/v1/rpc/get_plts_dates`, {
          method: "POST",
          headers: sbHeaders(cfg.key),
          body: "{}",
        }, 7500).catch(() => ({ ok: false }));

        let targetDates = [];
        let rpcDatesOk = false;
        if (datesRes.ok) {
          const datesRaw = await datesRes.json();
          if (Array.isArray(datesRaw)) {
            rpcDatesOk = true;
            targetDates = datesRaw
              .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d.date_key || "")))
              .sort((a, b) => String(b.date_key).localeCompare(String(a.date_key)))
              .slice(0, reqDays)
              .map((d) => ({ date: String(d.date_key), count: Number(d.row_count || 0) }));
          }
        }
        if (!rpcDatesOk) {
          // Fallback tanpa RPC dibatasi agar tetap cepat di Serverless
          const fallbackDays = Math.min(7, reqDays);
          const nowWib = Date.now() + 7 * 3600000;
          for (let d = 0; d < fallbackDays; d++) {
            const dt = new Date(nowWib - d * 86400000).toISOString().slice(0, 10);
            targetDates.push({ date: dt, count: 0 });
          }
        }

        const summaries = [];
        const CHUNK_SIZE = 3;
        for (let i = 0; i < targetDates.length; i += CHUNK_SIZE) {
          const chunk = targetDates.slice(i, i + CHUNK_SIZE);
          const chunkRes = await Promise.all(
            chunk.map(async (item) => {
              const pts = await fetchChartDay(cfg, item.date);
              const cnt = item.count || (rpcDatesOk && pts.length > 0 ? await fetchExactCount(cfg, item.date) : pts.length);
              return summarizeDayPoints(item.date, pts, cnt);
            })
          );
          summaries.push(...chunkRes);
        }

        const days = summaries
          .filter((d) => d.count > 0 || d.pointsCount > 0)
          .sort((a, b) => a.date.localeCompare(b.date));

        setGetCacheHeaders(res, 300, 600);
        return res.status(200).json({
          ok: true,
          cloud: true,
          days,
        });
      }

      // 3. Tabel Dataset terpaginasi untuk semua tanggal & semua histori (lintas perangkat identik)
      if (mode === "table") {
        const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 50)));
        const page = Math.max(1, Number(req.query?.page || 1));
        const sortDir = String(req.query?.order || "desc").toLowerCase() === "asc" ? "asc" : "desc";
        const from = (page - 1) * limit;
        const to = from + limit - 1;
        const dateFilter = buildDateRangeFilter(filterDate);
        const url = `${cfg.url}/rest/v1/plts_telemetry?select=ts,sd,lux,temp_c,pv_v,pv_i,pv_p,mppt_v,mppt_i,mppt_p,batt_v,batt_i,batt_p,load_v,load_i,load_p${dateFilter}&order=ts.${sortDir}`;
        const r = await sbFetch(url, {
          headers: sbHeaders(cfg.key, {
            Range: `${from}-${to}`,
            Prefer: "count=exact",
          }),
        }, 8000);
        if (!r.ok) {
          const errTxt = await r.text();
          return res.status(502).json({ ok: false, cloud: false, error: errTxt });
        }
        const contentRange = r.headers.get("content-range") || "";
        const slashIdx = contentRange.indexOf("/");
        const totalRows = slashIdx >= 0 ? (Number(contentRange.slice(slashIdx + 1)) || 0) : 0;
        const rows = await r.json();
        const totalPages = totalRows > 0
          ? Math.max(1, Math.ceil(totalRows / limit))
          : (Array.isArray(rows) && rows.length > 0 ? page : 1);
        setGetCacheHeaders(res, 10, 20);
        return res.status(200).json({
          ok: true,
          cloud: true,
          date: filterDate || "ALL",
          page,
          limit,
          totalRows,
          totalPages,
          data: Array.isArray(rows) ? rows.map(dbRowToClient) : [],
        });
      }

      // 4. Ringkasan saat website dibuka/refresh/polling (Tanggal + Total + baris terbaru + Grafik Hari Ini)
      if (mode === "summary") {
        const targetDate = filterDate || new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);

        const [datesRes, latestRes, chartToday] = await Promise.all([
          sbFetch(`${cfg.url}/rest/v1/rpc/get_plts_dates`, {
            method: "POST",
            headers: sbHeaders(cfg.key),
            body: "{}",
          }, 7500).catch(() => ({ ok: false })),
          sbFetch(
            `${cfg.url}/rest/v1/plts_telemetry?select=ts,sd,lux,temp_c,pv_v,pv_i,pv_p,mppt_v,mppt_i,mppt_p,batt_v,batt_i,batt_p,load_v,load_i,load_p&order=ts.desc&limit=60`,
            { headers: sbHeaders(cfg.key) },
            8000
          ),
          fetchChartDay(cfg, targetDate),
        ]);

        // Jangan telan error Supabase! Jika tabel utama gagal diakses (mis. PGRST125/key salah), laporkan jujur!
        if (!latestRes.ok) {
          const errTxt = await latestRes.text();
          return res.status(502).json({
            ok: false,
            cloud: false,
            error: `Supabase Error (${latestRes.status}): ${errTxt}`,
          });
        }

        const latestRaw = await latestRes.json();
        let dates = [];
        let totalCount = 0;
        let todayCount = 0;

        if (datesRes.ok) {
          const datesRaw = await datesRes.json();
          dates = Array.isArray(datesRaw)
            ? datesRaw
                .map((d) => ({ date: String(d.date_key || ""), count: Number(d.row_count || 0) }))
                .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date))
                .sort((a, b) => b.date.localeCompare(a.date))
            : [];
          totalCount = dates.reduce((acc, item) => acc + item.count, 0);
          const todayEntry = dates.find((d) => d.date === targetDate);
          todayCount = todayEntry ? todayEntry.count : 0;
        } else {
          // Fallback ringan: hitung hanya hari ini (terindeks ts), hindari full-table scan count(*)
          todayCount = await fetchExactCount(cfg, targetDate).catch(() => chartToday.length);
          totalCount = todayCount;
          const dateSet = new Set([targetDate]);
          for (const r of latestRaw) {
            if (typeof r.ts === "string" && r.ts.length >= 10) dateSet.add(r.ts.slice(0, 10));
          }
          dates = Array.from(dateSet).sort().reverse().map((dt) => ({
            date: dt,
            count: dt === targetDate ? todayCount : 0,
          }));
        }

        setGetCacheHeaders(res, 30, 60);
        return res.status(200).json({
          ok: true,
          cloud: true,
          totalCount,
          todayCount,
          dates,
          latest: Array.isArray(latestRaw) ? latestRaw.map(dbRowToClient).reverse() : [],
          chartToday,
        });
      }

      // 5. Default GET: 50 baris terbaru
      const dateQuery = buildDateRangeFilter(filterDate);
      const r = await sbFetch(
        `${cfg.url}/rest/v1/plts_telemetry?select=*${dateQuery}&order=ts.desc&limit=50`,
        { headers: sbHeaders(cfg.key) },
        8000
      );
      if (!r.ok) {
        const errTxt = await r.text();
        return res.status(502).json({ ok: false, cloud: false, error: errTxt });
      }
      const rows = await r.json();
      setGetCacheHeaders(res, 10, 20);
      return res.status(200).json({
        ok: true,
        cloud: true,
        date: filterDate || "all",
        count: rows.length,
        data: rows.map(dbRowToClient).reverse(),
      });
    }

    // ==================== POST (UPSERT ANTI-DUPLIKAT) ====================
    if (req.method === "POST") {
      let rawBody;
      try {
        rawBody = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      } catch {
        return res.status(400).json({ ok: false, error: "Format JSON body tidak valid" });
      }
      if (!rawBody) {
        return res.status(400).json({ ok: false, error: "Body request kosong" });
      }
      const incoming = Array.isArray(rawBody)
        ? rawBody
        : Array.isArray(rawBody?.batch)
          ? rawBody.batch
          : [rawBody];

      const map = new Map();
      for (const item of incoming) {
        const clean = normalizeIncoming(item);
        if (clean) map.set(clean.ts, clean);
      }
      const rows = Array.from(map.values());
      if (rows.length === 0) {
        return res.status(400).json({ ok: false, error: "Payload sensor tidak valid" });
      }

      for (let i = 0; i < rows.length; i += 500) {
        const slice = rows.slice(i, i + 500);
        const up = await sbFetch(`${cfg.url}/rest/v1/plts_telemetry?on_conflict=ts`, {
          method: "POST",
          headers: sbHeaders(cfg.key, {
            Prefer: "resolution=ignore-duplicates,return=minimal",
          }),
          body: JSON.stringify(slice),
        }, 8500);
        if (!up.ok) {
          const errTxt = await up.text();
          return res.status(500).json({ ok: false, error: errTxt });
        }
      }

      return res.status(200).json({ ok: true, cloud: true, inserted: rows.length });
    }

    // ==================== DELETE ====================
    if (req.method === "DELETE") {
      const filterDate = req.query?.date ? String(req.query.date).trim() : "";
      const filterParam =
        filterDate && filterDate !== "ALL" && /^\d{4}-\d{2}-\d{2}$/.test(filterDate)
          ? `ts=gte.${encodeURIComponent(filterDate + " 00:00:00")}&ts=lte.${encodeURIComponent(filterDate + " 23:59:59")}`
          : `ts=not.is.null`;

      const del = await sbFetch(`${cfg.url}/rest/v1/plts_telemetry?${filterParam}`, {
        method: "DELETE",
        headers: sbHeaders(cfg.key),
      }, 8500);
      if (!del.ok) {
        const errTxt = await del.text();
        return res.status(500).json({ ok: false, error: errTxt });
      }
      return res.status(200).json({ ok: true, cloud: true });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    const code = err && err.statusCode ? Number(err.statusCode) : 500;
    return res.status(code).json({ ok: false, cloud: false, error: err.message || "Server error" });
  }
};
