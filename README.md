# ShelfPulse — Phase 1

Phase 1 provides registration, login, shop creation, shop membership and staff access control. Inventory, sales, expiry-risk tracking, returns and stock counts are planned for later phases.

## Requirements

- Node.js 20+
- MongoDB 6+ running locally, or another MongoDB connection string

## Setup

```powershell
npm install
Copy-Item server\.env.example server\.env
```

Set `MONGO_URI` and a long random `JWT_SECRET` in `server\.env`. Then run the API and client in separate terminals:

```powershell
npm run dev:server
npm run dev:client
```

The API listens on port 4000 and the client on port 5173. The client sends cookies to the API.

## Tests

```powershell
npm test
```

Server tests use an in-memory MongoDB replica set; no local database is needed for tests.
