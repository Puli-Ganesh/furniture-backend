# SR Furniture backend

Express, Node.js 22 and PostgreSQL. The application starts with an empty catalogue and no accounts. The migration creates nine tables in the `furniture_ops` schema and does not overwrite public-schema tables.

## 1. Configure DigitalOcean PostgreSQL

1. Rotate the database password that was shared in chat. Get a new connection string and download the CA certificate from the PostgreSQL cluster's **Connection Details**.
2. Set `DATABASE_URL` and `DB_CA_BASE64` in a local copy of `.env.example` named `.env`. Keep this file private. Use the connection URL for the application database. The API verifies the server hostname and the supplied CA certificate. If you use a dedicated runtime user, run the migration with a database owner first and grant the runtime user usage on the schema and appropriate table and sequence rights.
3. If the cluster restricts connections, authorize your migration workstation in **Trusted Sources**. For the deployed API, configure reachable Vercel egress according to your Vercel networking plan and the cluster's trusted-source rules.
4. For Windows PowerShell, copy the CA certificate as base64 with `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path .\ca-certificate.crt).Path))`. Store the returned string under `DB_CA_BASE64`.

## 2. Create tables and the first account

In the extracted backend folder:

```sh
npm ci
npm run migrate
npm run create-admin
```

Before running the last command, set `ADMIN_USERNAME`, `ADMIN_PASSWORD` and optionally `ADMIN_NAME` in the local `.env`. Use a new username and a strong password of at least 12 characters. Remove these bootstrap values after creating the account. The migration is also provided as `db/001_schema.sql` and can be executed once with a PostgreSQL SQL client. Running the script twice is supported.

For local development, `npm start` listens on `http://127.0.0.1:8080`. Leave `ALLOWED_ORIGINS` unset in local development to use the included Vite loopback defaults, or set the exact local frontend origin.

## 3. Deploy to Vercel

1. Create a separate Vercel project from this backend directory. Use Node.js 22 and the Express framework preset. Vercel loads the default Express export in `src/app.js`. The local launcher `index.js` is used by `npm start`.
2. In the backend project's production environment set `DATABASE_URL`, `DB_CA_BASE64` and `ALLOWED_ORIGINS`. For the existing website, the latter is `https://furniture-ochre-two.vercel.app`. Add any authorized preview origins as comma-separated exact origins, if required.
3. Deploy and open `/` to confirm the Express process responds, then open `/api/health` on the same URL. Expect `{"status":"ok"}` before updating the website. `database_unavailable` indicates connectivity or database configuration. `migration_required` indicates a reachable database that still needs the schema.
4. Set the backend URL as runtime `BACKEND_ORIGIN` in the frontend Vercel project, then deploy the frontend. The frontend gateway must be able to reach the API URL. If Vercel deployment protection is enabled for the API URL, use an API production deployment URL reachable by the gateway.
5. Sign in to the frontend with the account created in step 2. Create branches under **Stores**, then assign managers in **Staff access**. Add the first furniture item with its opening quantity and branch.

## Access and inventory rules

| Action | Super admin | Store head |
| --- | --- | --- |
| Create, edit or archive branches and manage store heads | Yes | Store page can be hidden or read-only |
| Inventory | All branches. Create, edit and archive shared catalogue items | Hidden, read-only or create items in the assigned branch |
| Stock movements and sales | All branches | Hidden, read-only or record transactions for the assigned branch |
| Transfers | Plan, dispatch and receive for all branches | With write access, dispatch from their branch and receive into their branch |
| Overview | All branches | Assigned branch. Revenue included only with Sales access |

A shared catalogue item or branch is archived only when stock is cleared and open transfers are closed. Branch archival also requires active managers to be removed or reassigned. Posted ledger entries are retained. To correct a valid stock balance, record a corresponding receipt or dispatch with a reason. Transfers deduct at dispatch and increase stock at receipt. Retry-safe actions accept a UUID `Idempotency-Key`. Amounts are in INR and monthly reports use India time.

QR labels link to public product specifications. Staff with inventory access see selling price and stock for their authorized branch. Costs, movements, account details and other branches' stock are excluded from the public route. Sessions are server-side and use an HttpOnly cookie. Login only uses database accounts.

The application does not import existing browser-local inventory. Enter opening stock as of your cutover date or import earlier records independently with a reconciled migration.

## Updating the existing backend deployment

Apply these files to the backend project rooted at the directory containing `package.json` and `vercel.json`, then redeploy the existing backend. Keep its current production environment variables. This patch requires no database migration or frontend redeployment.

| Request | Expected result |
| --- | --- |
| `GET /` | HTTP 200 with `status: running` |
| `GET /api/health` | HTTP 200 with `status: ok` when PostgreSQL and the schema are ready |
| `GET /api/auth/me` without a session | HTTP 401 with an application JSON response |

If `/api/health` returns HTTP 503, check the backend runtime logs. `DATABASE_URL_MISSING` or `DATABASE_URL_INVALID` points to the connection URL. `DB_CA_MISSING` or `DB_CA_INVALID` points to the certificate. A connection or TLS error means you should verify the PostgreSQL trusted sources, URL and certificate.
