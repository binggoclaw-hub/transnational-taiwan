// 一次性唯讀查詢：列出 Ragic 表單與欄位結構（不讀紀錄內容）
// 保護：需帶 ?token= 且與環境變數 SCHEMA_TOKEN 相符；未設 SCHEMA_TOKEN 時一律關閉。
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const expected = (process.env.SCHEMA_TOKEN || "").trim();
  const given = String((req.query && req.query.token) || "");
  if (!expected || given !== expected) return res.status(403).json({ ok: false, error: "forbidden" });
  const apiKey = (process.env.RAGIC_API_KEY || "").trim();
  if (!apiKey) return res.status(503).json({ ok: false, error: "no ragic key" });
  const base = "https://ap9.ragic.com/TLSTW";
  const headers = { Authorization: "Basic " + apiKey };
  try {
    const rootRes = await fetch(base + "?api&v=3", { headers });
    const rootText = await rootRes.text();
    let root; try { root = JSON.parse(rootText); } catch { root = { raw: rootText.slice(0, 2000) }; }
    return res.status(200).json({ ok: true, status: rootRes.status, root });
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
};
