# Project Analysis: Multi-Tenant RAG Document Q&A Platform

## 1. Problem Statement
The platform solves the need for multiple organizations to have their own **private, isolated knowledge bases**. It allows companies to upload internal documents and use an AI to answer questions based *only* on those documents. The core problem is providing the power of an LLM while ensuring **strict data isolation**—preventing Company A from ever seeing Company B's data.

## 2. Complete System Overview
The system is a multi-tenant web application. It consists of:
- **Frontend**: A React interface for managing documents and chatting.
- **Backend**: A Node.js/Express API that orchestrates authentication, document management, and RAG.
- **Async Pipeline**: RabbitMQ and workers that handle the heavy lifting of processing documents.
- **Storage Layer**:
    - **MinIO** for raw files.
    - **PostgreSQL** for structured metadata and user/tenant management.
    - **Qdrant** for vector embeddings of document chunks.
- **AI Engine**: Cloudflare Workers AI (external, HTTPS) providing both the embedding model (`@cf/baai/bge-base-en-v1.5`) and the generative LLM (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), called server-side only by the API and the worker.

## 3. RAG (Retrieval-Augmented Generation) in this Project
RAG is the technique of "augmenting" a Large Language Model's prompt with specific, retrieved data from a private source before asking the model to generate a response. Instead of relying on the LLM's general training data (which doesn't include private company docs), the system:
1. **Retrieves** the most relevant snippets of text from the tenant's documents.
2. **Augments** the prompt by adding these snippets as context.
3. **Generates** an answer based on that context.

## 4. Document Ingestion Workflow
1. **Upload**: User uploads a file (PDF, etc.) via the React frontend.
2. **Storage**: The API saves the original file to **MinIO**.
3. **Queueing**: The API creates a job in **RabbitMQ** and returns a "Processing" status to the user.
4. **Processing (Worker)**:
    - **Extraction**: Text is extracted from the file.
    - **Cleaning**: Text is normalized.
    - **Chunking**: Text is split into smaller, overlapping segments (chunks) to fit LLM context windows.
    - **Embedding**: Chunks are sent in batches to **Cloudflare Workers AI (`@cf/baai/bge-base-en-v1.5`, 768-d, `cls` pooling)** to be converted into numerical vectors.
5. **Indexing**:
    - **Vector Store**: Embeddings + `tenant_id` + `doc_id` + `embedding_version` (`<model>#<pooling>`) are stored in a versioned **Qdrant** collection.
    - **Relational Store**: Document metadata and processing status are stored in **PostgreSQL**.

## 5. Question Answering Workflow
1. **Query**: User submits a question.
2. **Context Identification**: The system identifies the user's `tenant_id` via their session/token.
3. **Query Embedding**: The question is converted into a vector using **Cloudflare Workers AI** (same model as the chunks; cached in Redis under a key that includes the embedding version).
4. **Filtered Retrieval**: **Qdrant** is searched for the most similar vectors, but **filtered strictly** by the `tenant_id` and the current `embedding_version`.
5. **Context Construction**: The retrieved text chunks are combined into a prompt (e.g., *"Using the following context: [Chunks], answer the question: [Question]"*).
6. **Generation**: The prompt is sent to the LLM on **Cloudflare Workers AI**.
7. **Streaming**: Cloudflare's SSE token stream is adapted and streamed back to the frontend via DocuMind's own **SSE** contract.
8. **Citations**: The system maps the retrieved chunks back to their original documents/pages.

## 6. Multi-tenancy Strategy
Multi-tenancy is implemented as **Logical Isolation** (shared infrastructure, separated data). Isolation is enforced at every layer:
- **Application Layer**: Middleware validates the user's organization membership on every request.
- **Database Layer**: PostgreSQL RLS ensures users only access rows belonging to their `tenant_id`.
- **Vector Layer**: Qdrant searches use a mandatory payload filter on `tenant_id`.
- **Storage Layer**: Files in MinIO are organized by tenant folders or metadata.
- **Processing Layer**: Background jobs carry the `tenant_id` to ensure data is written to the correct silos.

## 7. PostgreSQL Row-Level Security (RLS)
RLS is a database feature that allows us to define policies on tables. Instead of relying on `WHERE tenant_id = X` in every single API query (which is prone to developer error), RLS:
- Defines a policy: `USING (tenant_id = current_setting('app.current_tenant'))`.
- The backend sets the `app.current_tenant` variable for the session after authentication.
- The database automatically hides all rows that don't match the current tenant, making it mathematically impossible for a query to "leak" data from another tenant even if the developer forgets a `WHERE` clause.

## 8. Qdrant Tenant-Aware Search
Qdrant stores vectors along with "payloads" (metadata). To ensure isolation:
- Every single vector is stored with a `tenant_id` in its payload.
- Every search request includes a **Filter**.
- Example: `filter: { must: [ { key: "tenant_id", match: { value: "company_a" } } ] }`.
- This ensures the vector search engine ignores all vectors belonging to other companies before calculating similarity.

## 9. Comparison of Storage Components
| Component | Data Type | Purpose | Analogy |
|---|---|---|---|
| **MinIO** | Unstructured (Blobs) | Stores the original PDF/Doc files. | The Filing Cabinet (Physical Docs) |
| **PostgreSQL**| Structured (Relational) | Stores users, orgs, doc metadata, chat history. | The Ledger (Indexes & Rules) |
| **Qdrant** | Semi-structured (Vectors) | Stores mathematical representations of text. | The Brain (Semantic Meaning) |

## 10. Role of RabbitMQ
Document processing is "heavy": it involves file I/O, text extraction, multiple HTTPS calls to Cloudflare Workers AI for embeddings, and database writes. If this happened in the request-response cycle, the API would timeout.
**RabbitMQ** decouples the upload from the processing:
- The API acknowledges the upload immediately.
- The Worker processes the file in the background.
- This provides scalability (we can add more workers) and reliability (failed jobs can be retried).

## 11. Cloudflare Workers AI's Dual Role
Cloudflare Workers AI acts as the hosted AI provider (REST API, no local model hosting):
1. **Embedding Model (`@cf/baai/bge-base-en-v1.5`)**: Converts text chunks and user questions into 768-dimensional vectors. This is a "encoder" model—it doesn't talk; it just creates coordinates in a high-dimensional space.
2. **LLM (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)**: Takes the final RAG prompt and generates the natural language answer. This is a "decoder" model—it reads the context and writes a response.

## 12. Role of Redis
Redis provides high-performance, in-memory storage for:
- **Caching**: Storing query embeddings (keyed by embedding version) to reduce provider calls.
- **Rate Limiting**: Ensuring a single tenant doesn't exhaust the shared Workers AI allocation (daily neuron budget and provider rate limits).
- **Session State**: Tracking temporary user states or socket identifiers.

## 13. SSE for Chat Interface
**Server-Sent Events (SSE)** allow the server to "push" data to the browser in a continuous stream.
Unlike traditional REST (where you wait for the whole answer) or WebSockets (which are full-duplex and heavier), SSE is perfect for LLMs because:
- It mimics the "typing" effect of ChatGPT.
- It reduces perceived latency (the user sees the first word immediately).
- It is lighter than WebSockets for one-way streaming.

## 14. Backend Component Responsibilities
- **API Gateway (Express)**: Auth, validation, tenant context establishment, orchestration.
- **Ingestion Worker**: PDF parsing, chunking, embedding generation, indexing.
- **RAG Orchestrator**: Question embedding, Qdrant retrieval, prompt engineering, Cloudflare Workers AI communication.
- **Tenant Manager**: Handling organization creation, membership, and permissions.

## 15. End-to-End Data Flow

### Document Flow
`User` $\rightarrow$ `API` $\rightarrow$ `MinIO` $\rightarrow$ `RabbitMQ` $\rightarrow$ `Worker` $\rightarrow$ `Workers AI (Embed)` $\rightarrow$ `Qdrant` & `Postgres`

### Query Flow
`User` $\rightarrow$ `API (Auth/Tenant Check)` $\rightarrow$ `Workers AI (Embed Query)` $\rightarrow$ `Qdrant (Filtered Search)` $\rightarrow$ `Postgres (Metadata)` $\rightarrow$ `Workers AI (LLM Gen)` $\rightarrow$ `SSE Stream` $\rightarrow$ `User`

## 16. Major Security Risks
1. **Cross-Tenant Leakage**: The biggest risk. Prevented by RLS and Qdrant filters.
2. **Prompt Injection**: Users trying to "trick" the LLM into ignoring the context or revealing system prompts.
3. **Unauthorized Uploads**: Users uploading malicious files or exceeding quotas.
4. **Resource Exhaustion**: A single tenant consuming the shared Workers AI neuron allocation (denial of service / cost).

## 17. Major Technical Challenges
- **Chunking Strategy**: Finding the right chunk size and overlap to maintain semantic meaning without exceeding context windows.
- **Provider Limits & Cost**: Staying within Workers AI quotas and rate limits (bounded retries, quota alerts) while keeping response times acceptable.
- **RLS Implementation**: Ensuring the tenant context is correctly passed from the Node.js app to the PostgreSQL session.
- **Citation Accuracy**: Precisely mapping a retrieved vector back to a specific page/section in the original PDF.

## 18. MVP vs. Advanced Functionality
| Feature | MVP (Initial) | Advanced (Future) |
|---|---|---|
| **Documents** | PDFs, Plain Text | Word, Excel, Scanned Images (OCR) |
| **Search** | Pure Vector Search | Hybrid Search (Keyword + Vector) |
| **Auth** | Simple JWT / Role-based | SSO, SAML, Complex Permission Trees |
| **LLM** | Single hosted model (Workers AI) | Model routing (Small model for easy, Large for hard) |
| **RAG** | Basic Context Window | Re-ranking (Cross-encoders) for better precision |
| **Scaling** | Single-node + hosted AI | Distributed Workers, Qdrant Cluster |

## Architecture Diagram

```mermaid
graph TD
    User((User))

    subgraph Frontend
        React[React App]
    end

    subgraph Backend_API
        Express[Express.js API]
        Auth[Auth Middleware]
        RAG[RAG Orchestrator]
    end

    subgraph Async_Processing
        RMQ[RabbitMQ]
        Worker[Ingestion Worker]
    end

    subgraph Storage_Layer
        PG[(PostgreSQL + RLS)]
        QD[(Qdrant Vector DB)]
        MIO[(MinIO Object Store)]
        RD[(Redis Cache)]
    end

    subgraph AI_Engine
        CFAI["Cloudflare Workers AI (external, HTTPS)"]
    end

    %% Document Flow
    User --> React
    React --> Express
    Express --> MIO
    Express --> RMQ
    RMQ --> Worker
    Worker --> CFAI
    Worker --> QD
    Worker --> PG

    %% Query Flow
    React -- "Ask Question" --> Express
    Express --> Auth
    Auth --> PG
    Express --> RAG
    RAG --> CFAI
    RAG --> QD
    RAG --> CFAI
    RAG -- "SSE Stream" --> React

    %% Infrastructure
    Express --> RD
```
