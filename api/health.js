// 叫件頁連線狀態檢查（只回報有沒有設定，不回任何金鑰內容）
module.exports = (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const notifyConfigured = Boolean((process.env.MUSE_NOTIFY_SECRET || "").trim());
  return res.status(200).json({
    ok: true,
    ragicApiKeyConfigured: Boolean((process.env.RAGIC_API_KEY || "").trim()),
    ragicFieldMapConfigured: true,
    lineTokenConfigured: notifyConfigured,
    lineGroupIdConfigured: notifyConfigured,
  });
};
