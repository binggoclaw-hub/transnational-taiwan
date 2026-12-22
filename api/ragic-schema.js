// 一次性唯讀查詢：列出 Ragic 表單與欄位結構（不讀紀錄內容）
// 保護：需帶 ?token= 且與環境變數 SCHEMA_TOKEN 相符；未設 SCHEMA_TOKEN 時一律關閉。
// ?sheet=/path/index 可查單一表單欄位結構
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const expected = (process.env.SCHEMA_TOKEN || "").trim();
  const given = String((req.query && req.query.token) || "");
  if (!expected || given !== expected) return res.status(403).json({ ok: false, error: "forbidden" });
  const apiKey = (process.env.RAGIC_API_KEY || "").trim();
  if (!apiKey) return res.status(503).json({ ok: false, error: "no ragic key" });
  const base = "https://ap9.ragic.com/TLSTW";
  const headers = { Authorization: "Basic " + apiKey };
  const sheet = String((req.query && req.query.sheet) || "");
  try {
    const url = sheet ? base + sheet + "?api&v=3&limit=200&subtables=false" : base + "?api&v=3";
    const r = await fetch(url, { headers });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 3000) }; }
    if (sheet && data && typeof data === "object") {
      // 只回欄位名稱與型別線索，不回任何紀錄內容
      const records = Object.values(data).filter(v => v && typeof v === "object");
      const fields = {};
      for (const rec of records) for (const [k,v] of Object.entries(rec)) {
        if (!(k in fields)) fields[k] = Array.isArray(v) ? "array" : typeof v;
      }
      const distinct = {};
      for (const k of ["快遞類型 Express Type","地區 Area","取消 Cancel","遞送完成 ? (Delivery completed)","覆核"]) {
        distinct[k] = [...new Set(records.map(r=>String(r[k]??"")).filter(Boolean))].slice(0,30);
      }
      return res.status(200).json({ ok: true, status: r.status, recordSampleCount: records.length, fields, distinct });
    }
    return res.status(200).json({ ok: true, status: r.status, data });
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
};
