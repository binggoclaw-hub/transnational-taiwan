// 一次性唯讀查詢：統計各表單筆數（不回紀錄內容）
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
  async function pageCount(path, offset) {
    const r = await fetch(`${base}${path}?api&v=3&limit=1000&offset=${offset}&subtables=false&listing=true`, { headers });
    const data = await r.json().catch(() => null);
    if (!data || typeof data !== "object" || data.status === "ERROR") return -1;
    return Object.keys(data).length;
  }
  async function countSheet(path) {
    let total = 0, baseOffset = 0;
    while (true) {
      const offsets = Array.from({length: 10}, (_, i) => baseOffset + i * 1000);
      const counts = await Promise.all(offsets.map(o => pageCount(path, o)));
      if (counts.some(c => c < 0)) return { error: "fetch failed", count: total };
      total += counts.reduce((a, b) => a + b, 0);
      if (counts.some(c => c < 1000)) break;
      baseOffset += 10000;
      if (baseOffset > 300000) break;
    }
    return { count: total };
  }
  try {
    const rootRes = await fetch(base + "?api&v=3", { headers });
    const root = await rootRes.json();
    const tabs = root.TLSTW.children;
    const onlyTab = String((req.query && req.query.tab) || "");
    const onlySheet = String((req.query && req.query.sheet) || "");
    const result = [];
    for (const [path, tab] of Object.entries(tabs)) {
      if (onlyTab && path !== onlyTab) continue;
      for (const [idx, ch] of Object.entries(tab.children || {})) {
        if (ch.type !== "sheet") continue;
        const sheetPath = (path.startsWith("/") ? path : "/" + path) + "/" + idx;
        if (onlySheet && sheetPath !== onlySheet) continue;
        const c = await countSheet(sheetPath);
        result.push({ tab: tab.name, sheet: ch.name, path: sheetPath, ...c });
      }
    }
    return res.status(200).json({ ok: true, result });
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
};
