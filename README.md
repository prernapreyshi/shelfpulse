# ShelfPulse — Phase 5

Phase 1 provides registration, login, shop membership and staff access control. Phase 2 adds suppliers, medicines, batches and purchase movements. Phase 3 adds transactional FEFO sales. Phase 4 adds expiry-risk totals and batch-level alerts. Phase 5 adds a supplier return tracker. Stock counts are planned for a later phase.

## Phase 2 API

All endpoints below are prefixed with `/api` and require shop membership. Owners manage suppliers and medicines; staff can view them. Receiving stock requires `canReceiveStock`, and reading movements requires `canViewReports` (owners are always allowed).

- `POST`, `GET` `/shops/:shopId/suppliers`; `GET`, `PATCH`, `DELETE` `/shops/:shopId/suppliers/:supplierId`
- `POST`, `GET` `/shops/:shopId/medicines`; `GET`, `PATCH`, `DELETE` `/shops/:shopId/medicines/:medicineId`
- `POST` `/shops/:shopId/purchases` receives a batch and records its purchase movement atomically.
- `POST` `/shops/:shopId/sales` sells a positive quantity using FEFO and returns the batches used.
- `GET` `/shops/:shopId/dashboard/risk` returns purchase-cost exposure, fixed expiry buckets, and returnable value.
- `GET` `/shops/:shopId/alerts` returns sorted batch alerts; optional `bucket`, `page`, and `limit` query parameters.
- `POST`, `GET` `/shops/:shopId/returns`; `GET` `/shops/:shopId/returns/:returnId`; `PATCH` `/shops/:shopId/returns/:returnId/status` tracks supplier returns.
- `GET` `/shops/:shopId/batches`; optional `medicineId` filter; `GET` `/shops/:shopId/batches/:batchId`
- `GET` `/shops/:shopId/movements`; optional `medicineId`, `type`, `page`, and `limit` query parameters.

Referenced suppliers and medicines are archived rather than deleted. Stock movement records are append-only.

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
