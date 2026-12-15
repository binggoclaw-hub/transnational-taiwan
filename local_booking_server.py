#!/usr/bin/env python3
"""Local test server for Transnational Taiwan booking -> Ragic + LINE Group."""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ENV_FILE = BASE_DIR / ".env.local"
FIELD_MAP_FILE = BASE_DIR / "ragic_field_map.json"
SCHEMA_SNAPSHOT_FILE = BASE_DIR / "ragic_schema_snapshot.json"
DEFAULT_RAGIC_SHEET_URL = "https://ap9.ragic.com/TLSTW/-/10"
HOST = "127.0.0.1"
PORT = 8787

SERVICE_LABELS = {
    "urgent": "急件（1～2 小時）",
    "sealedBag": "保密袋",
    "roundTrip": "來回（A ⇄ B）",
    "cargo": "貨物（禮盒）箱",
}


def load_env(path: Path = ENV_FILE) -> dict[str, str]:
    values: dict[str, str] = {}
    if path.exists():
        for raw_line in path.read_text(encoding="utf-8-sig").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key:
                values[key] = val
    for key in ("RAGIC_API_KEY", "RAGIC_SHEET_URL", "LINE_CHANNEL_ACCESS_TOKEN", "LINE_GROUP_ID"):
        if os.environ.get(key):
            values[key] = os.environ[key].strip()
    if not values.get("RAGIC_SHEET_URL"):
        values["RAGIC_SHEET_URL"] = DEFAULT_RAGIC_SHEET_URL
    return values


def load_field_map(path: Path = FIELD_MAP_FILE) -> dict | None:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def ragic_auth_header(api_key: str) -> str:
    return f"Basic {api_key.strip()}"


def http_json(url: str, method: str = "GET", headers: dict[str, str] | None = None, payload: dict | None = None, timeout: int = 15) -> tuple[int, dict]:
    req_headers = dict(headers or {})
    body_bytes = None
    if payload is not None:
        body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json; charset=utf-8")
    req = urllib.request.Request(url, data=body_bytes, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw.strip() else {"raw": raw}
        except Exception:
            parsed = {"raw": raw}
        return err.code, parsed


def fetch_ragic_schema(env: dict[str, str]) -> tuple[int, dict]:
    api_key = env.get("RAGIC_API_KEY", "").strip()
    sheet_url = env.get("RAGIC_SHEET_URL", DEFAULT_RAGIC_SHEET_URL).rstrip("/")
    if not api_key:
        return 503, {"error": "尚未在 .env.local 填入 RAGIC_API_KEY。"}

    schema_url = f"{sheet_url}/metadata/schema?api="
    status, data = http_json(
        schema_url,
        method="GET",
        headers={"Authorization": ragic_auth_header(api_key)},
    )
    if status < 200 or status >= 300:
        return 502, {"error": f"Ragic 欄位讀取失敗（HTTP {status}）。", "detail": data}
    if data.get("status") != "SUCCESS" or not isinstance(data.get("fields"), list):
        # Fallback: if metadata/schema is restricted (no right), inspect 1 sample record with both naming modes
        headers = {"Authorization": ragic_auth_header(api_key)}
        st_name, d_name = http_json(f"{sheet_url}?api=&limit=1&subtables=1", method="GET", headers=headers)
        st_eid, d_eid = http_json(f"{sheet_url}?api=&limit=1&subtables=1&naming=EID", method="GET", headers=headers)
        if 200 <= st_name < 300 and 200 <= st_eid < 300 and isinstance(d_name, dict) and isinstance(d_eid, dict):
            rec_keys = [k for k in d_name.keys() if not str(k).startswith("_")]
            if not rec_keys:
                return 404, {
                    "error": "此 Ragic 表單目前是空的（0 筆資料），且此帳號無 /metadata/schema 權限。請先到 Ragic 手動新增 1 筆隨便填字的測試資料，再重跑一次即可自動讀取欄位 ID。",
                    "detail": data,
                }
            first_key = rec_keys[0]
            rec_name = d_name.get(first_key) or {}
            rec_eid = d_eid.get(first_key) or {}
            name_items = [(k, v) for k, v in rec_name.items() if not str(k).startswith("_")]
            eid_items = [(k, v) for k, v in rec_eid.items() if not str(k).startswith("_")]
            fields = []
            for idx, (eid_key, eid_val) in enumerate(eid_items):
                guessed_name = name_items[idx][0] if idx < len(name_items) and name_items[idx][1] == eid_val else None
                fields.append({
                    "id": eid_key,
                    "name": guessed_name or f"(欄位_{eid_key})",
                    "sampleValue": eid_val,
                    "type": "inferred",
                    "required": False,
                })
            subtables = []
            for k, v in rec_eid.items():
                if str(k).startswith("_subtable_") and isinstance(v, dict):
                    sub_rows = list(v.values())
                    first_row = sub_rows[0] if sub_rows and isinstance(sub_rows[0], dict) else {}
                    subtables.append({
                        "key": str(k).replace("_subtable_", ""),
                        "fields": [
                            {"id": sf_id, "name": f"(子欄位_{sf_id})", "sampleValue": sf_val, "type": "inferred"}
                            for sf_id, sf_val in first_row.items() if not str(sf_id).startswith("_")
                        ],
                    })
            cleaned = {
                "sheetUrl": sheet_url,
                "sheet": {"name": "從測試資料反推", "index": sheet_url.rsplit("/", 1)[-1]},
                "fields": fields,
                "subtables": subtables,
                "rawSampleByName": rec_name,
                "rawSampleByEid": rec_eid,
            }
            SCHEMA_SNAPSHOT_FILE.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2), encoding="utf-8")
            return 200, cleaned
        return 502, {"error": "Ragic 回傳的欄位格式非預期。", "detail": data}

    cleaned = {
        "sheetUrl": sheet_url,
        "sheet": {
            "name": (data.get("sheet") or {}).get("sheetName"),
            "index": (data.get("sheet") or {}).get("sheetIndex"),
        },
        "fields": [
            {
                "id": f.get("fieldId"),
                "name": f.get("fieldName"),
                "type": f.get("type"),
                "required": f.get("required"),
                "readOnly": f.get("readOnly"),
                "choices": f.get("choices"),
            }
            for f in data.get("fields", [])
        ],
        "subtables": [
            {
                "key": st.get("subtableKey"),
                "fields": [
                    {
                        "id": f.get("fieldId"),
                        "name": f.get("fieldName"),
                        "type": f.get("type"),
                        "choices": f.get("choices"),
                    }
                    for f in st.get("fields", [])
                ],
            }
            for st in data.get("subtables", [])
        ],
    }
    SCHEMA_SNAPSHOT_FILE.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2), encoding="utf-8")
    return 200, cleaned


def build_ragic_payload(booking: dict, field_map: dict) -> dict:
    fields_cfg = field_map.get("fields") or {}
    payload: dict = {}

    services_text = "、".join(SERVICE_LABELS.get(s, s) for s in booking.get("services", [])) or "無特殊需求"
    destinations = booking.get("destinations") or []
    dest_summary_lines = []
    total_items = 0
    for idx, d in enumerate(destinations, start=1):
        count = int(d.get("itemCount") or 1)
        total_items += count
        line = f"[{idx}] {d.get('address', '')} / 收件人: {d.get('recipient', '')} ({d.get('phone', '')}) / {count} 件"
        if d.get("notes"):
            line += f" / 備註: {d['notes']}"
        dest_summary_lines.append(line)

    pickup_raw = booking.get("pickupDateTime") or ""
    pickup_dt = pickup_raw.replace("T", " ")
    now_dt = datetime.now()
    if "T" in pickup_raw:
        p_date, p_time = pickup_raw.split("T", 1)
        pickup_date = p_date.replace("-", "/")
        call_time = p_time[:5]
    else:
        pickup_date = now_dt.strftime("%Y/%m/%d")
        call_time = now_dt.strftime("%H:%M")

    billing_parts = [p for p in (booking.get("costCenterCode"), booking.get("billingExtensionCode")) if p]
    billing_dept = " / ".join(billing_parts) or booking.get("department", "")
    extension_val = booking.get("billingExtensionCode") or booking.get("loginExtension", "")
    recipient_names = "、".join(d.get("recipient", "") for d in destinations if d.get("recipient"))

    call_content_lines = [
        f"取件地址：{booking.get('pickupAddress', '')}",
        f"取件聯絡：{booking.get('pickupContactName', '')} ({booking.get('pickupContactPhone', '')})",
        f"預計取件：{pickup_dt}",
        "送達明細：",
        *dest_summary_lines,
    ]

    note_parts = []
    if booking.get("pickupNotes"):
        note_parts.append(f"取件備註：{booking['pickupNotes']}")
    for idx, d in enumerate(destinations, start=1):
        if d.get("notes"):
            note_parts.append(f"地點{idx}備註：{d['notes']}")
    if booking.get("orderNotes"):
        note_parts.append(f"整單備註：{booking['orderNotes']}")

    source_values = {
        "serialNumber": booking.get("serialNumber") or f"WEB-{now_dt.strftime('%Y%m%d-%H%M%S')}",
        "clientName": booking.get("clientName", ""),
        "bankName": booking.get("clientName", ""),
        "bankCode": booking.get("clientMark", ""),
        "department": booking.get("department", ""),
        "callerUnit": f"{booking.get('clientName', '')} / {booking.get('department', '')}".strip(" /"),
        "loginExtension": booking.get("loginExtension", ""),
        "extension": extension_val,
        "services": services_text if booking.get("services") else "一般快遞",
        "requesterName": booking.get("requesterName", ""),
        "requesterPhone": booking.get("requesterPhone", ""),
        "sender": f"{booking.get('requesterName', '')} ({booking.get('requesterPhone', '')})".strip(),
        "recipient": recipient_names,
        "costCenterCode": booking.get("costCenterCode", ""),
        "billingExtensionCode": booking.get("billingExtensionCode", ""),
        "billingCode": " / ".join(billing_parts),
        "billingDept": billing_dept,
        "pickupAddress": booking.get("pickupAddress", ""),
        "pickupContactName": booking.get("pickupContactName", ""),
        "pickupContactPhone": booking.get("pickupContactPhone", ""),
        "pickupDateTime": pickup_dt,
        "pickupDate": pickup_date,
        "callTime": call_time,
        "pickupNotes": booking.get("pickupNotes", ""),
        "callContent": "\n".join(call_content_lines),
        "destinationsSummary": "\n".join(dest_summary_lines),
        "destinationCount": str(len(destinations)),
        "totalItems": str(total_items),
        "orderNotes": booking.get("orderNotes", ""),
        "tasksNotes": "\n".join(note_parts),
        "cancelFlag": "No",
        "deliveryCompletedFlag": "No",
        "reviewFlag": "No",
        "source": "網頁線上叫件測試",
        "createdAt": now_dt.strftime("%Y-%m-%d %H:%M:%S"),
    }

    if len(destinations) >= 1:
        first_dest = destinations[0]
        source_values.update({
            "firstDeliveryAddress": first_dest.get("address", ""),
            "firstRecipientName": first_dest.get("recipient", ""),
            "firstRecipientPhone": first_dest.get("phone", ""),
            "firstItemCount": str(first_dest.get("itemCount", 1)),
            "firstDeliveryNotes": first_dest.get("notes", ""),
        })

    for logical_key, ragic_field_id in fields_cfg.items():
        if ragic_field_id and logical_key in source_values:
            val = source_values[logical_key]
            if val != "":
                payload[str(ragic_field_id)] = val

    subtable_cfg = field_map.get("subtable") or {}
    subtable_key = subtable_cfg.get("key")
    subtable_fields = subtable_cfg.get("fields") or {}
    if subtable_key and subtable_fields:
        rows = []
        for idx, d in enumerate(destinations, start=1):
            row_map = {
                "index": str(idx),
                "address": d.get("address", ""),
                "recipient": d.get("recipient", ""),
                "phone": d.get("phone", ""),
                "itemCount": str(d.get("itemCount", 1)),
                "notes": d.get("notes", ""),
            }
            row_payload = {}
            for logical_col, col_id in subtable_fields.items():
                if col_id and logical_col in row_map and row_map[logical_col] != "":
                    row_payload[str(col_id)] = row_map[logical_col]
            if row_payload:
                rows.append(row_payload)
        if rows:
            payload[f"_subtable_{subtable_key}"] = rows

    return payload


def format_line_message(booking: dict, ragic_id: str | int | None) -> str:
    services_text = "、".join(SERVICE_LABELS.get(s, s) for s in booking.get("services", [])) or "一般件"
    pickup_dt = (booking.get("pickupDateTime") or "").replace("T", " ")
    billing_parts = [p for p in (booking.get("costCenterCode"), booking.get("billingExtensionCode")) if p]
    billing_text = " / ".join(billing_parts) or "未填"

    lines = [
        "📦 【德安台灣｜網頁叫件通知】",
        f"單號：{ragic_id if ragic_id is not None else '（測試）'}",
        f"客戶：{booking.get('clientName', '')}（{booking.get('department', '')} / 分機 {booking.get('loginExtension', '')}）",
        f"掛帳：{billing_text}",
        f"服務：{services_text}",
        f"叫件人：{booking.get('requesterName', '')}（{booking.get('requesterPhone', '')}）",
        f"收件地：{booking.get('pickupAddress', '')}",
        f"收件聯絡：{booking.get('pickupContactName', '')}（{booking.get('pickupContactPhone', '')}）",
        f"預計取件：{pickup_dt}",
    ]
    if booking.get("pickupNotes"):
        lines.append(f"取件備註：{booking['pickupNotes']}")
    lines.append("— 送達明細 —")
    for idx, d in enumerate(booking.get("destinations") or [], start=1):
        lines.append(f"{idx}. {d.get('address', '')}")
        lines.append(f"   收件人：{d.get('recipient', '')}（{d.get('phone', '')}）｜數量：{d.get('itemCount', 1)}")
        if d.get("notes"):
            lines.append(f"   備註：{d['notes']}")
    if booking.get("orderNotes"):
        lines.append(f"整單備註：{booking['orderNotes']}")
    return "\n".join(lines)


def push_line_message(env: dict[str, str], text: str) -> tuple[bool, str]:
    token = env.get("LINE_CHANNEL_ACCESS_TOKEN", "").strip()
    group_id = env.get("LINE_GROUP_ID", "").strip()
    if not token or not group_id:
        return False, "尚未在 .env.local 填入 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_GROUP_ID。"

    status, data = http_json(
        "https://api.line.me/v2/bot/message/push",
        method="POST",
        headers={"Authorization": f"Bearer {token}"},
        payload={"to": group_id, "messages": [{"type": "text", "text": text[:4900]}]},
    )
    if 200 <= status < 300:
        return True, "LINE 群組推播成功"
    detail = data.get("message") or data.get("raw") or f"HTTP {status}"
    return False, f"LINE 推播失敗：{detail}"


def write_ragic_record(env: dict[str, str], booking: dict, field_map: dict) -> tuple[bool, dict]:
    api_key = env.get("RAGIC_API_KEY", "").strip()
    sheet_url = env.get("RAGIC_SHEET_URL", DEFAULT_RAGIC_SHEET_URL).rstrip("/")
    if not api_key:
        return False, {"error": "尚未在 .env.local 填入 RAGIC_API_KEY。"}

    ragic_payload = build_ragic_payload(booking, field_map)
    if not ragic_payload:
        return False, {"error": "ragic_field_map.json 尚未設定有效的欄位對應。"}

    status, data = http_json(
        f"{sheet_url}?api=",
        method="POST",
        headers={"Authorization": ragic_auth_header(api_key)},
        payload=ragic_payload,
    )
    if 200 <= status < 300 and data.get("status") == "SUCCESS":
        return True, {"ragicId": data.get("ragicId"), "msg": data.get("msg", "SUCCESS")}
    return False, {"error": f"Ragic 寫入失敗（HTTP {status}）。", "detail": data}


class BookingRequestHandler(BaseHTTPRequestHandler):
    server_version = "TransnationalLocalTest/1.0"

    def log_message(self, format: str, *args) -> None:
        sys.stdout.write(f"[{datetime.now().strftime('%H:%M:%S')}] {format % args}\n")

    def send_json(self, status: int, body: dict) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def read_json_body(self) -> dict | None:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0 or length > 1_000_000:
            return None
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        req_path = urllib.parse.unquote(parsed.path)

        if req_path == "/api/health":
            env = load_env()
            field_map = load_field_map()
            return self.send_json(200, {
                "ok": True,
                "ragicApiKeyConfigured": bool(env.get("RAGIC_API_KEY")),
                "ragicSheetUrl": env.get("RAGIC_SHEET_URL"),
                "ragicFieldMapConfigured": bool(field_map and field_map.get("fields")),
                "lineTokenConfigured": bool(env.get("LINE_CHANNEL_ACCESS_TOKEN")),
                "lineGroupIdConfigured": bool(env.get("LINE_GROUP_ID")),
            })

        if req_path == "/api/ragic-schema":
            env = load_env()
            status, body = fetch_ragic_schema(env)
            return self.send_json(status, body)

        if req_path == "/":
            req_path = "/booking-prototype.html"

        rel = req_path.lstrip("/")
        target = (BASE_DIR / rel).resolve()
        try:
            target.relative_to(BASE_DIR)
        except ValueError:
            return self.send_json(403, {"error": "Forbidden"})

        if not target.is_file() or target.name.startswith(".env"):
            return self.send_json(404, {"error": "Not found"})

        content_type, _ = mimetypes.guess_type(str(target))
        if not content_type:
            content_type = "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type = f"{content_type}; charset=utf-8"

        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        req_path = urllib.parse.unquote(parsed.path)
        env = load_env()

        if req_path == "/api/test-line":
            ok, msg = push_line_message(env, f"🔔 德安台灣叫件系統本機測試連線成功（{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}）")
            return self.send_json(200 if ok else 502, {"ok": ok, "message": msg})

        if req_path != "/api/bookings":
            return self.send_json(404, {"error": "Not found"})

        booking = self.read_json_body()
        if not booking:
            return self.send_json(400, {"error": "叫件資料格式不正確。"})

        required_fields = ("clientName", "requesterName", "requesterPhone", "pickupAddress", "pickupContactName", "pickupContactPhone", "pickupDateTime")
        missing = [f for f in required_fields if not str(booking.get(f, "")).strip()]
        destinations = booking.get("destinations") or []
        if missing or not isinstance(destinations, list) or not destinations:
            return self.send_json(400, {"error": "請填寫完整必填欄位與至少一個送達地點。"})

        field_map = load_field_map()
        if not field_map or not field_map.get("fields"):
            return self.send_json(503, {
                "error": "尚未建立 Ragic 欄位對照檔（ragic_field_map.json）。請先確認 .env.local 已填入 RAGIC_API_KEY，並執行欄位讀取。",
            })

        booking["serialNumber"] = booking.get("serialNumber") or f"WEB-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
        ragic_ok, ragic_res = write_ragic_record(env, booking, field_map)
        if not ragic_ok:
            return self.send_json(502, {"ok": False, "ragic": ragic_res, "error": ragic_res.get("error", "Ragic 寫入失敗")})

        ragic_id = ragic_res.get("ragicId")
        display_number = booking["serialNumber"]
        line_text = format_line_message(booking, display_number)
        line_ok, line_msg = push_line_message(env, line_text)

        return self.send_json(200, {
            "ok": True,
            "bookingNumber": display_number,
            "ragic": {"ok": True, "ragicId": ragic_id},
            "line": {"ok": line_ok, "message": line_msg},
            "linePreview": line_text,
        })


def main() -> int:
    parser = argparse.ArgumentParser(description="Transnational Taiwan local booking test server")
    parser.add_argument("--check-ragic", action="store_true", help="Fetch and print Ragic sheet schema")
    parser.add_argument("--test-line", action="store_true", help="Send a test message to LINE_GROUP_ID")
    parser.add_argument("--open", action="store_true", help="Open booking page in default browser")
    args = parser.parse_args()

    env = load_env()

    if args.check_ragic:
        status, body = fetch_ragic_schema(env)
        if status != 200:
            print(json.dumps(body, ensure_ascii=False, indent=2))
            return 1
        print(f"表單名稱：{body['sheet'].get('name')} (index={body['sheet'].get('index')})")
        print("=== 主表單欄位 ===")
        for f in body["fields"]:
            print(f"  ID={f['id']} | 名稱={f['name']} | 類型={f['type']} | 必填={f['required']}")
        if body["subtables"]:
            print("=== 子表格 ===")
            for st in body["subtables"]:
                print(f"  Subtable key={st['key']}")
                for f in st["fields"]:
                    print(f"    ID={f['id']} | 名稱={f['name']} | 類型={f['type']}")
        print(f"\n已儲存欄位快照至：{SCHEMA_SNAPSHOT_FILE.name}")
        return 0

    if args.test_line:
        ok, msg = push_line_message(env, f"🔔 德安台灣叫件系統本機測試連線成功（{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}）")
        print(msg)
        return 0 if ok else 1

    server = ThreadingHTTPServer((HOST, PORT), BookingRequestHandler)
    url = f"http://{HOST}:{PORT}/booking-prototype.html"
    print(f"本機測試伺服器已啟動：{url}")
    print("按 Ctrl+C 可停止伺服器。")
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n伺服器已停止。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
