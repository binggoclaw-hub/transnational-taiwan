# transnational-taiwan

## Vercel test API

The `api/ragic-schema.js` function reads the field schema for the Ragic test
form. It does not read or write booking records. Requests require an
`Authorization: Bearer ...` header matching the `BOOKING_ADMIN_TOKEN` Vercel
environment variable.

Configure these Vercel environment variables for the test deployment:

- `BOOKING_ADMIN_TOKEN`: a strong, randomly generated administrator-only token.
- `RAGIC_API_KEY`: the Ragic API key. Keep it in Vercel environment variables;
  never place it in this repository or in the static website.

The schema endpoint is `GET /api/ragic-schema`. It returns field names and
field IDs only; it does not return record data. The static GitHub Pages site
does not call this endpoint. Do not connect the production booking form yet.