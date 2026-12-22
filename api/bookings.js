// 德安台灣官網叫件送單後端（Vercel serverless）
// 流程：接收 booking-prototype.html 送單 → 寫入 Ragic TLSTW/-/10 → 小番茄通知 LINE 群
// 金鑰只讀環境變數：RAGIC_API_KEY（必填）、MUSE_NOTIFY_SECRET（必填）
// 選填：RAGIC_SHEET_URL（預設 TLSTW/-/10）、MUSE_NOTIFY_URL（預設小番茄通知入口）

const DEFAULT_RAGIC_SHEET_URL = "https://ap9.ragic.com/TLSTW/-/10";
const DEFAULT_NOTIFY_URL = "https://binggoclaw-hub.vercel.app/api/notify";

// 與 ragic_field_map.json 一致（邏輯欄位 → Ragic 欄位 ID）
const FIELD_MAP = {
serialNumber: "1000963",
services: "1000964",
cancelFlag: "1000965",
pickupDate: "1000967",
callTime: "1000968",
callerUnit: "1000969",
extension: "1000970",
callContent: "1000971",
recipient: "1000972",
sender: "1000973",
deliveryCompletedFlag: "1000975",
billingDept: "1000978",
tasksNotes: "1000981",
bankCode: "1000982",
bankName: "1000983",
totalItems: "1000984",
reviewFlag: "1000986",
};

const SERVICE_LABELS = {
urgent: "急件（1～2 小時）",
sealedBag: "保密袋",
roundTrip: "來回（A ⇄ B）",
cargo: "貨物（禮盒）箱",
};

// 防重複送單：同一 idempotencyKey 10 分鐘內只處理一次（同一 serverless 實例內有效）
const recentSubmissions = new Map();
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

function taipeiNow() {
const parts = new Intl.DateTimeFormat("en-CA", {
timeZone: "Asia/Taipei",
year: "numeric", month: "2-digit", day: "2-digit",
hour: "2-digit", minute: "2-digit", second: "2-digit",
hour12: false,
}).formatToParts(new Date());
const get = (t) => parts.find((p) => p.type === t).value;
return {
date: `${get("year")}/${get("month")}/${get("day")}`,
time: `${get("hour")}:${get("minute")}`,
stamp: `${get("year")}${get("month")}${get("day")}-${get("hour")}${get("minute")}${get("second")}`,
};
}

function clean(value, maxLen = 500) {
return String(value == null? "": value).trim().slice(0, maxLen);
}

function validateBooking(booking) {
if (!booking || typeof booking!== "object") return "叫件資料格式不正確。";
const required = ["clientName", "requesterName", "requesterPhone", "pickupAddress",
"pickupContactName", "pickupContactPhone", "pickupDateTime"];
for (const field of required) {
if (!clean(booking[field])) return "請填寫完整必填欄位。";
}
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(clean(booking.pickupDateTime, 30))) {
return "預計取件時間格式不正確。";
}
const destinations = booking.destinations;
if (!Array.isArray(destinations) || destinations.length < 1 || destinations.length > 20) {
return "請填寫至少一個送達地點（最多 20 個）。";
}
for (const d of destinations) {
if (!d ||!clean(d.address) ||!clean(d.recipient) ||!clean(d.phone)) {
return "每個送達地點都要填地址、收件人與電話。";
}
const count = Number(d.itemCount);
if (!Number.isInteger(count) || count < 1 || count > 999) {
return "每個送達地點的件數要是 1 以上的整數。";
}
}
if (booking.services!= null &&!Array.isArray(booking.services)) return "服務選項格式不正確。";
if (!["文件","票據","禮盒","其他"].includes(clean(booking.contentType,20))) return "請選擇內容物類型。";
if (clean(booking.contentType,20)==="其他" && !clean(booking.contentOther,200)) return "內容物選「其他」時請說明內容。";
if (clean(booking.deliveryDeadline,30) && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(clean(booking.deliveryDeadline,30))) return "希望送達時間格式不正確。";
if (clean(booking.requesterEmail,200) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(booking.requesterEmail,200))) return "Email 格式不正確。";
if (booking.agreeTerms !== true) return "請勾選同意託運條款。";
return null;
}

function buildRagicPayload(booking, serialNumber) {
const destinations = booking.destinations;
const services = (booking.services || []).filter((s) => SERVICE_LABELS[s]);
const servicesText = services.length
? services.map((s) => SERVICE_LABELS[s]).join("、")
: "一般快遞";

let totalItems = 0;
const destLines = destinations.map((d, i) => {
const count = Number(d.itemCount) || 1;
totalItems += count;
let line = `[${i + 1}] ${clean(d.address)} / 收件人: ${clean(d.recipient, 100)} (${clean(d.phone, 50)}) / ${count} 件`;
if (clean(d.notes)) line += ` / 備註: ${clean(d.notes)}`;
return line;
});

const pickupRaw = clean(booking.pickupDateTime, 30);
const [pDate, pTime = ""] = pickupRaw.split("T");
const now = taipeiNow();
const pickupDate = pDate? pDate.replace(/-/g, "/"): now.date;
const callTime = pTime? pTime.slice(0, 5): now.time;

const billingParts = [clean(booking.costCenterCode, 100), clean(booking.billingExtensionCode, 100)].filter(Boolean);
const billingDept = billingParts.join(" / ") || clean(booking.department, 100);
const extension = clean(booking.billingExtensionCode, 100) || clean(booking.loginExtension, 100);
const recipientNames = destinations.map((d) => clean(d.recipient, 100)).filter(Boolean).join("、");

const callContent = [
`取件地址：${clean(booking.pickupAddress)}`,
`取件聯絡：${clean(booking.pickupContactName, 100)} (${clean(booking.pickupContactPhone, 50)})`,
`預計取件：${pickupRaw.replace("T", " ")}`,
`內容物：${clean(booking.contentType,20)}${clean(booking.contentOther,200) ? "（"+clean(booking.contentOther,200)+"）" : ""}`,
...(clean(booking.deliveryDeadline,30) ? [`希望送達：${clean(booking.deliveryDeadline,30).replace("T"," ")}`] : []),
...(clean(booking.requesterEmail,200) ? [`叫件人Email：${clean(booking.requesterEmail,200)}`] : []),
"送達明細：",
...destLines,
].join("\n");

const noteParts = [];
if (clean(booking.pickupNotes)) noteParts.push(`取件備註：${clean(booking.pickupNotes)}`);
destinations.forEach((d, i) => {
if (clean(d.notes)) noteParts.push(`地點${i + 1}備註：${clean(d.notes)}`);
});
if (clean(booking.orderNotes)) noteParts.push(`整單備註：${clean(booking.orderNotes)}`);

const values = {
serialNumber,
services: servicesText,
cancelFlag: "No",
pickupDate,
callTime,
callerUnit: `${clean(booking.clientName, 100)} / ${clean(booking.department, 100)}`.replace(/^ \/ | \/ $/g, ""),
extension,
callContent,
recipient: recipientNames,
sender: `${clean(booking.requesterName, 100)} (${clean(booking.requesterPhone, 50)})`.trim(),
deliveryCompletedFlag: "No",
billingDept,
tasksNotes: noteParts.join("\n"),
bankCode: clean(booking.clientMark, 100),
bankName: clean(booking.clientName, 100),
totalItems: String(totalItems),
reviewFlag: "No",
};

const payload = {};
for (const [logical, fieldId] of Object.entries(FIELD_MAP)) {
if (values[logical]!== "") payload[fieldId] = values[logical];
}
return { payload, servicesText, totalItems};
}

function buildLineMessage(booking, serialNumber, servicesText, totalItems) {
// 摘要通知：含單號與重點，不放電話與完整地址（完整資料看 Ragic）
const lines = [
"📦 ",
`單號：${serialNumber}`,
`客戶：${clean(booking.clientName, 100)}（${clean(booking.department, 100)}）`,
`服務：${servicesText}`,
`叫件人：${clean(booking.requesterName, 100)}`,
`預計取件：${clean(booking.pickupDateTime, 30).replace("T", " ")}`,
`內容物：${clean(booking.contentType,20)}${clean(booking.contentOther,200) ? "（"+clean(booking.contentOther,200)+"）" : ""}`,
...(clean(booking.deliveryDeadline,30) ? [`⏰ 希望送達：${clean(booking.deliveryDeadline,30).replace("T"," ")}`] : []),
`送達地點：${booking.destinations.length} 處，共 ${totalItems} 件`,
"完整地址與聯絡電話請看 Ragic 叫件紀錄。",
];
return lines.join("\n");
}

async function writeRagic(booking, serialNumber) {
const apiKey = (process.env.RAGIC_API_KEY || "").trim();
if (!apiKey) return { ok: false, status: 503, error: "伺服器尚未設定 RAGIC_API_KEY，請聯絡管理員。"};
const sheetUrl = (process.env.RAGIC_SHEET_URL || DEFAULT_RAGIC_SHEET_URL).replace(/\/$/, "");
const { payload, servicesText, totalItems} = buildRagicPayload(booking, serialNumber);

let res;
try {
res = await fetch(`${sheetUrl}?api=`, {
method: "POST",
headers: {
Authorization: `Basic ${apiKey}`,
"Content-Type": "application/json; charset=utf-8",
},
body: JSON.stringify(payload),
});
} catch {
return { ok: false, status: 502, error: "無法連線 Ragic，請稍後再試。"};
}
const data = await res.json().catch(() => ({}));
if (res.ok && data.status === "SUCCESS") {
return { ok: true, ragicId: data.ragicId, servicesText, totalItems};
}
return { ok: false, status: 502, error: `Ragic 寫入失敗（HTTP ${res.status}），請稍後再試或聯絡客服。`};
}

async function notifyLineGroup(text) {
const secret = (process.env.MUSE_NOTIFY_SECRET || "").trim();
if (!secret) return { ok: false, message: "伺服器尚未設定通知密鑰"};
const url = (process.env.MUSE_NOTIFY_URL || DEFAULT_NOTIFY_URL).trim();
try {
const res = await fetch(url, {
method: "POST",
headers: {
Authorization: `Bearer ${secret}`,
"Content-Type": "application/json",
},
body: JSON.stringify({ target: "group", message: text.slice(0, 4900)}),
});
const data = await res.json().catch(() => ({}));
if (res.ok && data.ok) return { ok: true, message: "LINE 群組通知已發送"};
return { ok: false, message: `LINE 通知失敗（HTTP ${res.status}）`};
} catch {
return { ok: false, message: "無法連線通知服務"};
}
}

module.exports = async (req, res) => {
res.setHeader("Cache-Control", "no-store");
// 安全開關：未經賓果授權開放前，BOOKING_ENABLED 未設為 "true" 時一律不收單，
// 避免 preview 網址外流時有人亂按送出假單。測試時只在 Preview 環境開啟。
if ((process.env.BOOKING_ENABLED || "").trim() !== "true") {
return res.status(503).json({ ok: false, error: "線上叫件尚未開放。" });
}
if (req.method!== "POST") {
return res.status(405).json({ ok: false, error: "只接受 POST 送單。"});
}

let booking = req.body;
if (typeof booking === "string") {
try { booking = JSON.parse(booking);} catch { booking = null;}
}
const validationError = validateBooking(booking);
if (validationError) return res.status(400).json({ ok: false, error: validationError});

// 防重複：同一把 idempotencyKey 重送時直接回上次結果，不重複寫 Ragic
const idempotencyKey = clean(booking.idempotencyKey, 100);
const nowMs = Date.now();
for (const [key, entry] of recentSubmissions) {
if (nowMs - entry.at > IDEMPOTENCY_TTL_MS) recentSubmissions.delete(key);
}
if (idempotencyKey && recentSubmissions.has(idempotencyKey)) {
return res.status(200).json({...recentSubmissions.get(idempotencyKey).result, duplicate: true});
}

const serialNumber = `WEB-${taipeiNow().stamp}-${Math.floor(1000 + Math.random() * 9000)}`;
const ragic = await writeRagic(booking, serialNumber);
if (!ragic.ok) return res.status(ragic.status).json({ ok: false, error: ragic.error});

const lineText = buildLineMessage(booking, serialNumber, ragic.servicesText, ragic.totalItems);
const line = await notifyLineGroup(lineText);

const result = {
ok: true,
bookingNumber: serialNumber,
ragic: { ok: true, ragicId: ragic.ragicId},
line,
};
if (idempotencyKey) recentSubmissions.set(idempotencyKey, { at: nowMs, result});
return res.status(200).json(result);
};
