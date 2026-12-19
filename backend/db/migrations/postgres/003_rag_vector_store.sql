-- 003_rag_vector_store.sql (PostgreSQL)
-- Stores chunked resume sections, project bullets, job descriptions, and dense embedding vectors for RAG

CREATE TABLE IF NOT EXISTS rag_chunks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  chunk_index INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding_provider TEXT NOT NULL DEFAULT 'local-hash',
  embedding_model TEXT NOT NULL DEFAULT 'tfidf-hash-256',
  embedding_dim INTEGER NOT NULL DEFAULT 256,
  embedding_json JSONB NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rag_chunks_user_doc ON rag_chunks (user_id, doc_type, doc_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_chunks_dedupe ON rag_chunks (user_id, doc_type, doc_id, chunk_index, content_hash);
