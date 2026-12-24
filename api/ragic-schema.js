// 唯讀查詢小程式（賓果核准保留）：
// - 預設：統計各表單筆數（不回紀錄內容）
// - mode=records&sheet=/-/1&limit=&offset=：唯讀回傳叫件表紀錄（僅限叫件表/測試表）
// 保護：需帶 ?token= 且與環境變數 SCHEMA_TOKEN2 相符；未設 SCHEMA_TOKEN2 時一律關閉。
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const expected = (process.env.SCHEMA_TOKEN2 || "").trim();
  const given = String((req.query && req.query.token) || "");
  if (!expected || given !== expected) return res.status(403).json({ ok: false, error: "forbidden" });
  const apiKey = (process.env.RAGIC_API_KEY || "").trim();
  if (!apiKey) return res.status(503).json({ ok: false, error: "no ragic key" });
  const base = "https://ap9.ragic.com/TLSTW";
  const headers = { Authorization: "Basic " + apiKey };
  const mode = String((req.query && req.query.mode) || "");
  if (mode === "records") {
    const sheet = String((req.query && req.query.sheet) || "");
    if (!["/-/1", "/-/10"].includes(sheet)) return res.status(400).json({ ok: false, error: "sheet not allowed" });
    const limit = Math.min(Math.max(parseInt(req.query.limit || "100", 10) || 100, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset || "0", 10) || 0, 0);
    const order = String((req.query && req.query.order) || "");
    let url = `${base}${sheet}?api&v=3&limit=${limit}&offset=${offset}&subtables=false`;
    if (order) url += `&order=${encodeURIComponent(order)}`;
    try {
      const r = await fetch(url, { headers });
      const data = await r.json().catch(() => null);
      return res.status(200).json({ ok: true, sheet, limit, offset, data });
    } catch (e) {
      return res.status(502).json({ ok: false, error: String(e && e.message || e) });
    }
  }
  async function existsAt(path, offset) {
    const r = await fetch(`${base}${path}?api&v=3&limit=1&offset=${offset}&subtables=false&listing=true`, { headers });
    const data = await r.json().catch(() => null);
    if (!data || typeof data !== "object" || data.status === "ERROR") return null;
    return Object.keys(data).length > 0;
  }
  async function countSheet(path) {
    let lo = 0, hi = 1;
    while (true) {
      const e = await existsAt(path, hi - 1);
      if (e === null) return { error: "fetch failed", count: 0 };
      if (!e) break;
      lo = hi; hi *= 2;
      if (hi > 2000000) break;
    }
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const e = await existsAt(path, mid);
      if (e === null) return { error: "fetch failed", count: lo };
      if (e) lo = mid + 1; else hi = mid;
    }
    return { count: lo };
  }
  try {
    const rootRes = await fetch(base + "?api&v=3", { headers });
    const root = await rootRes.json();
    const tabs = root.TLSTW.children;
    const onlyTab = String((req.query && req.query.tab) || "");
    const onlySheet = String((req.query && req.query.sheet) || "");
    const jobs = [];
    for (const [path, tab] of Object.entries(tabs)) {
      if (onlyTab && path !== onlyTab) continue;
      for (const [idx, ch] of Object.entries(tab.children || {})) {
        if (ch.type !== "sheet") continue;
        const sheetPath = (path.startsWith("/") ? path : "/" + path) + "/" + idx;
        if (onlySheet && sheetPath !== onlySheet) continue;
        jobs.push(countSheet(sheetPath).then(c => ({ tab: tab.name, sheet: ch.name, path: sheetPath, ...c })));
      }
    }
    const result = await Promise.all(jobs);
    return res.status(200).json({ ok: true, result });
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
};
