# DocuMind — Multi-Tenant RAG Document Q&A Platform

DocuMind lets organizations upload PDF and DOCX files and ask questions about them in natural language. Answers are generated with Retrieval-Augmented Generation (RAG), streamed to the browser in real time, and cite the exact source passages. Every organization's documents, vectors, and conversations are isolated from every other organization's at the database level.

**Live demo:** https://documind52.onrender.com — hosted on Render's free tier, so the first request may take up to a minute while the service wakes up.

---

## Features

- **Document Q&A with citations** — upload PDF/DOCX files, ask questions, and get answers that cite the source chunks they were built from.
- **Streaming answers** — responses stream over Server-Sent Events (SSE) with heartbeats, client-disconnect cancellation, and a stream timeout.
- **Multi-turn conversations** — conversation history is kept per user and used as context for follow-up questions.
- **Multi-tenant isolation** — forced PostgreSQL Row-Level Security (RLS) on every tenant table, plus a mandatory tenant filter on every vector search.
- **Role-based access control** — `admin`, `member`, and `viewer` roles per organization, with member invitations.
- **Authentication** — email/password with Argon2 hashing, JWT access and refresh tokens in cookies, email verification, and Google sign-in with explicit account linking.
- **Reliable background processing** — document ingestion runs on RabbitMQ workers with a transactional outbox, retries, dead-letter queues, and recovery of abandoned jobs.
- **Observability** — Prometheus metrics, a Grafana dashboard, alert rules, and liveness/readiness health checks.

## Architecture

```mermaid
flowchart LR
    UI[React + Vite frontend] -->|REST + SSE| API[Express API]
    API --> PG[(PostgreSQL<br/>Row-Level Security)]
    API --> R[(Redis<br/>rate limits, caches)]
    API --> S3[(Object storage<br/>MinIO / Backblaze B2)]
    API -->|outbox relay| MQ[[RabbitMQ]]
    MQ --> W[Ingestion worker]
    W --> S3
    W --> PG
    W -->|embeddings| AI[Cloudflare Workers AI]
    W --> Q[(Qdrant<br/>vector DB)]
    API -->|question embedding + answer| AI
    API -->|tenant-filtered search| Q
```

**Ingestion:** the API stores the file in object storage and writes the document row and an outbox event in one PostgreSQL transaction. A relay publishes the event to RabbitMQ. A worker downloads the file, extracts and normalizes the text, splits it into page-aware overlapping chunks (1,000 characters with 150 overlap by default), generates embeddings with Cloudflare Workers AI (`@cf/baai/bge-base-en-v1.5`, 768 dimensions), and upserts them into Qdrant.

**Question answering:** the API embeds the question, runs a Qdrant similarity search that always filters by `organization_id`, re-validates the hits against PostgreSQL under RLS, builds a context from the retrieved chunks, and streams the answer from the LLM (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) over SSE. Citations are saved atomically before the stream's final `done` event.

## Tech Stack

| Layer | Technologies |
|---|---|
| Frontend | React 19, Vite, Tailwind CSS, JavaScript |
| Backend | Node.js, Express 5, Zod, Argon2, JSON Web Tokens, Server-Sent Events |
| Data | PostgreSQL 16 (Row-Level Security), Redis, Qdrant |
| Messaging | RabbitMQ |
| Storage | MinIO locally, Backblaze B2 (S3-compatible) in production |
| AI | Cloudflare Workers AI (embeddings and LLM) |
| Observability | Prometheus (`prom-client`), Grafana |
| Testing | Jest, Supertest, Vitest, React Testing Library |
| DevOps | Docker, Docker Compose, Nginx, GitHub Actions, Render |

## Security and Tenant Isolation

- **Forced RLS on 8 tables:** documents, processing jobs, document chunks, conversations, messages, citations, audit logs, and organization invitations.
- **Transaction-scoped tenant context:** each request opens a transaction, switches to a least-privilege database role, and sets the tenant with `set_config(..., true)`, so the setting cannot leak between pooled connections.
- **Separate database roles** for the API, the worker, and the application, each with only the privileges it needs.
- **Vector isolation:** every Qdrant search carries a mandatory organization filter, and results are cross-checked in PostgreSQL before they are used.
- **Rate limiting:** Redis-backed limits on authentication, chat, and document ingestion.

See [`backend/API.md`](backend/API.md#tenant-isolation-guarantees) for the full isolation guarantees.

## Project Structure

```
DocuMind/
├── backend/
│   ├── src/
│   │   ├── auth/ organizations/ invitations/ users/   # accounts, tenants, RBAC
│   │   ├── documents/ storage/ processing/            # upload, extraction, chunking
│   │   ├── queue/ workers/                            # RabbitMQ, outbox relay, worker jobs
│   │   ├── rag/ vector/ embeddings/ llm/ ai/          # retrieval and generation
│   │   ├── conversations/ sse/                        # chat history and streaming
│   │   ├── db/ tenant/ middleware/ observability/     # transactions, RLS context, metrics
│   │   ├── server.js                                  # API entry point
│   │   └── worker.js                                  # ingestion worker entry point
│   ├── migrations/            # 20 SQL migrations (schema, roles, RLS policies)
│   ├── tests/                 # Jest + Supertest suites
│   ├── config/                # Prometheus and Grafana configuration
│   ├── migrate.js             # idempotent migration runner
│   └── API.md                 # REST and SSE API reference
├── frontend/                  # React + Vite single-page app
├── deploy/                    # Nginx and TLS configuration
├── docs/                      # deployment guides and performance reports
├── docker-compose.yml         # local infrastructure
├── docker-compose.prod.yml    # self-hosted production stack
└── render.yaml                # Render blueprint
```

## Getting Started (Local Development)

### Prerequisites

- Node.js 24 (the version used in CI)
- Docker with Docker Compose
- A Cloudflare account ID and API token with Workers AI access

### 1. Start the infrastructure

```bash
docker compose -f backend/docker-compose.yml up -d postgres redis minio rabbitmq qdrant
```

This starts PostgreSQL on `localhost:5433`, Redis on `6380`, MinIO on `9000` (console `9001`), RabbitMQ on `5672` (management UI `15672`), and Qdrant on `6333`, all bound to `127.0.0.1`.

### 2. Configure the backend

```bash
cd backend
cp .env.example .env
npm install
```

Fill in `.env`. For the local stack above, the connection settings are:

```env
DATABASE_URL=postgresql://documind_admin:documind_password@localhost:5433/documind
REDIS_URL=redis://127.0.0.1:6380
MINIO_ENDPOINT=localhost
MINIO_ACCESS_KEY=minioadmin
MINIO_SECRET_KEY=minioadminpassword
RABBITMQ_URL=amqp://guest:guest@localhost:5672
QDRANT_URL=http://localhost:6333
```

You also need to set `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `COOKIE_SECRET` (long random strings), `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN`. Every variable is documented in [`backend/.env.example`](backend/.env.example).

### 3. Run migrations, the API, and the worker

```bash
npm run migrate       # applies all migrations; safe to re-run
npm run dev           # API on http://localhost:3000
npm run worker:dev    # ingestion worker (separate terminal)
```

### 4. Start the frontend

```bash
cd frontend
cp .env.example .env
npm install
npm run dev           # http://localhost:5173 (proxies /api to the backend)
```

## Testing

```bash
# Backend: needs the local infrastructure and a database whose name ends in _test
cd backend && npm test

# Frontend
cd frontend && npm test
```

The backend suite (82 test files) runs against real PostgreSQL, Redis, RabbitMQ, MinIO, and Qdrant, with a fake Workers AI provider. A guard refuses to run against any database not named `*_test`, because the tests truncate tables.

### Continuous Integration

[GitHub Actions](.github/workflows/ci.yml) runs on pushes and pull requests to `main`:

- **Frontend:** install, Vitest, production build.
- **Backend:** starts the infrastructure in Docker, runs all migrations, re-runs them to prove they apply nothing the second time, then runs the full Jest suite.
- **Docker:** validates the production Compose file, builds the images, checks the Nginx configuration, and verifies the images run as non-root without a baked-in `.env`.

## Deployment

- **Render:** [`render.yaml`](render.yaml) defines the API (Docker), the static frontend, PostgreSQL, and Redis. RabbitMQ (CloudAMQP), Qdrant (Qdrant Cloud), and Backblaze B2 are external services. See [`docs/render-deploy.md`](docs/render-deploy.md).
- **Self-hosted:** [`docker-compose.prod.yml`](docker-compose.prod.yml) runs the full stack behind Nginx, with Prometheus and Grafana, and optional TLS. See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Performance

Optimizations were measured with benchmarks in an isolated local test stack. Processing figures use simulated production-like network delays and a fake AI provider. **These are local results, not production measurements.**

| Change | Before | After |
|---|---|---|
| SQL statements per processing job | 22 | 11 |
| Median processing time, small document (12 chunks) | 7,938 ms | 4,183 ms (−47%) |
| Median processing time, medium document (120 chunks) | 8,540 ms | 4,732 ms (−45%) |
| Throughput, small documents | 7.0 jobs/min | 12.3 jobs/min |
| Qdrant search response size (IDs and scores only) | 3,503 bytes | 619 bytes (−82%) |
| Re-claiming a job abandoned by a stopped worker | waits for the 30-minute lock timeout | 1,171 ms |

Methodology, hardware, and raw results are in [`docs/performance/`](docs/performance/), starting with [`PHASE-3-COMPLETION-REPORT.md`](docs/performance/PHASE-3-COMPLETION-REPORT.md).

## Documentation

- [API reference](backend/API.md)
- [Architecture design](ARCHITECTURE_DESIGN.md)
- [Production deployment](docs/DEPLOYMENT.md)
- [Render deployment](docs/render-deploy.md) and [environment reference](docs/render-env-reference.md)
- [Performance reports](docs/performance/)

## Author

**Ankit Thakur** — [GitHub](https://github.com/itsankit52) · [Portfolio](https://ankit5.netlify.app/)
