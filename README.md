# DocuMind — Multi-Tenant RAG Document Q&A Platform

DocuMind lets organizations upload PDF and DOCX files and ask questions about them in natural language. Answers are generated with Retrieval-Augmented Generation (RAG), streamed to the browser in real time, and cite the exact source passages. Every organization's documents, vectors, and conversations are isolated from every other organization's at the database level.

**Live demo:** https://documind52.onrender.com — hosted on Render's free tier, so the first request may take up to a minute while the service wakes up.

---

## Features

- **Document Q&A with citations** — upload PDF/DOCX files, ask questions, and get answers that cite the source passages they were built from.
- **Streaming answers** — responses appear word by word as they are generated, and stop cleanly if you leave the page.
- **Multi-turn conversations** — each conversation remembers earlier questions, so follow-up questions keep their context.
- **Multi-tenant isolation** — each organization can only ever see its own documents, chats, and search results.
- **Role-based access control** — admin, member, and viewer roles per organization, with member invitations.
- **Secure sign-in** — email and password with email verification, or Google sign-in with explicit account linking.
- **Reliable background processing** — uploaded documents are processed in the background, with automatic retries and recovery if a job is interrupted.
- **Observability** — metrics, dashboards, alerts, and health checks keep the platform monitored.

## How DocuMind Works

```mermaid
flowchart LR
    UI[Web app] -->|questions + live answers| API[DocuMind API]
    API --> PG[(PostgreSQL<br/>Row-Level Security)]
    API --> R[(Redis<br/>rate limits, caches)]
    API --> S3[(Object storage)]
    API -->|processing events| MQ[[RabbitMQ]]
    MQ --> W[Ingestion worker]
    W --> S3
    W --> PG
    W -->|embeddings| AI[Cloudflare Workers AI]
    W --> Q[(Qdrant<br/>vector DB)]
    API -->|question embedding + answer| AI
    API -->|organization-filtered search| Q
```

### 1. Uploading a document

1. A user uploads a PDF or DOCX file.
2. DocuMind stores the file securely and records the document and a processing request together, so neither can be lost without the other.
3. A background worker picks up the request, extracts the text, and splits it into overlapping, page-aware chunks.
4. Each chunk is turned into an embedding — a numeric representation of its meaning — using Cloudflare Workers AI.
5. The embeddings are saved in the Qdrant vector database, tagged with the organization they belong to. The document is now ready for questions.

### 2. Asking a question

1. A user asks a question in a conversation.
2. DocuMind converts the question into an embedding and searches Qdrant for the most relevant chunks — only within the user's own organization.
3. The matching chunks are double-checked against the main database to confirm the user is allowed to see them.
4. The relevant passages, together with the conversation history, are given to a large language model (Llama 3.3 70B).
5. The answer streams back to the browser in real time, and the passages it relied on are saved and shown as citations.

## Security and Tenant Isolation

- **Database-level isolation:** PostgreSQL Row-Level Security is enforced on every table that holds organization data — documents, processing jobs, chunks, conversations, messages, citations, audit logs, and invitations.
- **Per-request tenant context:** every request runs in its own transaction with the organization set for that transaction only, so one organization's context can never leak into another's request.
- **Least-privilege access:** the API and the background worker each use a separate database role with only the permissions they need.
- **Vector isolation:** every vector search is filtered by organization, and results are re-verified in the database before use.
- **Rate limiting:** sign-in, chat, and document uploads are rate-limited to prevent abuse.

## Tech Stack

| Layer | Technologies |
|---|---|
| Frontend | React 19, Vite, Tailwind CSS |
| Backend | Node.js, Express 5, Server-Sent Events |
| Data | PostgreSQL 16 (Row-Level Security), Redis, Qdrant |
| Messaging | RabbitMQ |
| Storage | S3-compatible object storage (Backblaze B2) |
| AI | Cloudflare Workers AI (embeddings and LLM) |
| Observability | Prometheus, Grafana |
| Hosting | Render, Docker |

## Performance

Optimizations were measured with benchmarks in an isolated local test environment, using simulated network delays and a simulated AI provider. **These are local results, not production measurements.**

| Change | Before | After |
|---|---|---|
| Database statements per processing job | 22 | 11 |
| Median processing time, small document | 7.9 s | 4.2 s (−47%) |
| Median processing time, medium document | 8.5 s | 4.7 s (−45%) |
| Throughput, small documents | 7.0 jobs/min | 12.3 jobs/min |
| Vector search response size | 3.5 KB | 0.6 KB (−82%) |
| Recovering a job from a stopped worker | 30 minutes | about 1 second |

## Author

**Ankit Thakur** — [GitHub](https://github.com/itsankit52) · [Portfolio](https://ankit5.netlify.app/)
