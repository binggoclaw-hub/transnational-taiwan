const crypto = require("node:crypto");

const RAGIC_SCHEMA_URL =
  "https://ap9.ragic.com/TLSTW/-/10/metadata/schema";

function respond(res, status, body) {
  res.setHeader("Cache-Control", "no-store");
  res.status(status).json(body);
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return respond(res, 405, { error: "Method not allowed." });
  }

  const expectedToken = process.env.BOOKING_ADMIN_TOKEN;
  const authorization = req.headers.authorization || "";
  const expectedAuthorization = expectedToken
    ? `Bearer ${expectedToken}`
    : "";
  const supplied = Buffer.from(authorization);
  const expected = Buffer.from(expectedAuthorization);

  if (!expectedToken) {
    return respond(res, 503, { error: "Admin access is not configured." });
  }
  if (
    supplied.length !== expected.length ||
    !crypto.timingSafeEqual(supplied, expected)
  ) {
    return respond(res, 401, { error: "Unauthorized." });
  }

  const apiKey = process.env.RAGIC_API_KEY;
  if (!apiKey) {
    return respond(res, 503, { error: "Ragic API access is not configured." });
  }

  const url = new URL(RAGIC_SCHEMA_URL);
  url.searchParams.set("api", "");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`,
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      return respond(res, 502, {
        error: `Ragic schema request failed with HTTP ${response.status}.`,
      });
    }

    let schema;
    try {
      schema = await response.json();
    } catch {
      return respond(res, 502, { error: "Ragic returned an invalid response." });
    }

    if (schema.status !== "SUCCESS" || !Array.isArray(schema.fields)) {
      return respond(res, 502, {
        error: "Ragic did not return the expected form schema.",
      });
    }

    return respond(res, 200, {
      sheet: {
        name: schema.sheet && schema.sheet.sheetName,
        index: schema.sheet && schema.sheet.sheetIndex,
      },
      fields: schema.fields.map((field) => ({
        id: field.fieldId,
        name: field.fieldName,
        type: field.type,
        required: field.required,
        readOnly: field.readOnly,
      })),
      subtables: (schema.subtables || []).map((subtable) => ({
        key: subtable.subtableKey,
        fields: (subtable.fields || []).map((field) => ({
          id: field.fieldId,
          name: field.fieldName,
          type: field.type,
        })),
      })),
    });
  } catch (error) {
    console.error("Ragic schema request failed.", error);
    return respond(res, 502, {
      error:
        error.name === "AbortError"
          ? "Ragic schema request timed out."
          : "Could not reach Ragic.",
    });
  } finally {
    clearTimeout(timeout);
  }
};
