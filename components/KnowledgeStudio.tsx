'use client';

import {
  BookOpen,
  Check,
  Code2,
  Copy,
  Database,
  FileCode2,
  FileText,
  FolderGit2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '@/lib/authClient';
import type {
  ConfiguredModelState,
  OllamaModelInfo,
  RagChunkingMode,
  RagCollectionDetailPayload,
  RagCollectionSummary,
  RagFolderIndexResult,
  RagQueryResponse,
  RagRetrievalMode,
  SecurityUserView,
} from '@/lib/types';

interface KnowledgeStudioProps {
  currentUser: SecurityUserView | null;
  configuredModels: ConfiguredModelState[];
  ollamaModels: OllamaModelInfo[];
}

type KnowledgeSubTab = 'ingest' | 'search' | 'ide';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatBackendLabel(backend: string): string {
  if (backend === 'llama-local') return 'llama-server local';
  if (backend === 'gemini-embedding') return 'gemini-embedding-001';
  return 'offline hashed-projection';
}

export function KnowledgeStudio({
  currentUser,
  configuredModels,
  ollamaModels,
}: KnowledgeStudioProps) {
  const [collections, setCollections] = useState<RagCollectionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RagCollectionDetailPayload | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [subTab, setSubTab] = useState<KnowledgeSubTab>('ingest');
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // New collection form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newId, setNewId] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newChunkingMode, setNewChunkingMode] = useState<RagChunkingMode>('auto');
  const [newShared, setNewShared] = useState(true);
  const [creating, setCreating] = useState(false);

  // Local folder indexing
  const [folderPath, setFolderPath] = useState('');
  const [folderChunkingMode, setFolderChunkingMode] = useState<RagChunkingMode>('auto');
  const [indexingFolder, setIndexingFolder] = useState(false);
  const [syncingFolder, setSyncingFolder] = useState(false);
  const [lastIndexResult, setLastIndexResult] = useState<RagFolderIndexResult | null>(null);

  // Upload & Paste Note
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [showPasteNote, setShowPasteNote] = useState(false);
  const [notePath, setNotePath] = useState('docs/architecture-notes.md');
  const [noteContent, setNoteContent] = useState('');
  const [docFilter, setDocFilter] = useState('');

  // Hybrid Search Playground
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMode, setSearchMode] = useState<RagRetrievalMode>('hybrid');
  const [searchTopK, setSearchTopK] = useState(6);
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<RagQueryResponse | null>(null);

  // IDE & Coding Agent setup snippets
  const [targetModel, setTargetModel] = useState('auto');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const canMutate =
    !currentUser || currentUser.role === 'admin' || currentUser.role === 'operator';

  const loadCollections = useCallback(async (preserveSelection = true) => {
    setLoadingList(true);
    try {
      const res = await authFetch('/api/rag/collections', { cache: 'no-store' });
      const data = (await res.json()) as {
        collections?: RagCollectionSummary[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load knowledge collections.');
      }
      const list = data.collections ?? [];
      setCollections(list);
      setSelectedId((prev) => {
        if (preserveSelection && prev && list.some((c) => c.id === prev)) {
          return prev;
        }
        return list[0]?.id ?? null;
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load collections.');
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadCollectionDetail = useCallback(async (collectionId: string) => {
    setLoadingDetail(true);
    try {
      const res = await authFetch(`/api/rag/collections/${encodeURIComponent(collectionId)}`, {
        cache: 'no-store',
      });
      const data = (await res.json()) as RagCollectionDetailPayload & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to load collection detail.');
      }
      setDetail(data);
      setFolderPath(data.collection.linkedFolderPath ?? '');
      setFolderChunkingMode(data.collection.chunkingMode);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect collection.');
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadCollections(true);
    }, 0);
    return () => clearTimeout(timer);
  }, [loadCollections]);

  useEffect(() => {
    if (!selectedId) {
      const clearTimer = setTimeout(() => {
        setDetail(null);
        setSearchResult(null);
        setLastIndexResult(null);
      }, 0);
      return () => clearTimeout(clearTimer);
    }
    const timer = setTimeout(() => {
      setSearchResult(null);
      setLastIndexResult(null);
      void loadCollectionDetail(selectedId);
    }, 0);
    return () => clearTimeout(timer);
  }, [selectedId, loadCollectionDetail]);

  const handleCreateCollection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || creating) return;
    setCreating(true);
    setError(null);
    setStatusNotice(null);
    try {
      const res = await authFetch('/api/rag/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: newId.trim() || undefined,
          name: newName.trim(),
          description: newDescription.trim(),
          chunkingMode: newChunkingMode,
          shared: newShared,
        }),
      });
      const data = (await res.json()) as {
        collection?: RagCollectionSummary;
        error?: string;
      };
      if (!res.ok || !data.collection) {
        throw new Error(data.error || 'Failed to create collection.');
      }
      setNewName('');
      setNewId('');
      setNewDescription('');
      setShowCreateForm(false);
      setStatusNotice(`Created knowledge base "${data.collection.name}" (rag:${data.collection.id}@auto).`);
      await loadCollections(false);
      setSelectedId(data.collection.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create collection.');
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteCollection = async (col: RagCollectionSummary) => {
    setError(null);
    setStatusNotice(null);
    try {
      const res = await authFetch(`/api/rag/collections/${encodeURIComponent(col.id)}`, {
        method: 'DELETE',
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to delete collection.');
      }
      setStatusNotice(`Deleted collection "${col.name}".`);
      await loadCollections(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete collection.');
    }
  };

  const handleIndexFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !folderPath.trim() || indexingFolder) return;
    setIndexingFolder(true);
    setError(null);
    setStatusNotice(null);
    try {
      const res = await authFetch(
        `/api/rag/collections/${encodeURIComponent(selectedId)}/index-folder`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderPath: folderPath.trim(),
            chunkingMode: folderChunkingMode,
          }),
        }
      );
      const data = (await res.json()) as RagFolderIndexResult & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to index local folder.');
      }
      setLastIndexResult(data);
      setStatusNotice(
        `Indexed ${data.totalDocuments} files (${data.totalChunks} chunks) in ${data.durationMs} ms.`
      );
      await Promise.all([loadCollections(true), loadCollectionDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Folder indexing failed.');
    } finally {
      setIndexingFolder(false);
    }
  };

  const handleSyncFolder = async () => {
    if (!selectedId || syncingFolder) return;
    setSyncingFolder(true);
    setError(null);
    setStatusNotice(null);
    try {
      const res = await authFetch(
        `/api/rag/collections/${encodeURIComponent(selectedId)}/sync`,
        { method: 'POST' }
      );
      const data = (await res.json()) as RagFolderIndexResult & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Incremental sync failed.');
      }
      setLastIndexResult(data);
      setStatusNotice(
        `Incremental sync finished: +${data.added} added, ~${data.updated} updated, =${data.unchanged} unchanged, -${data.removed} removed (${data.durationMs} ms).`
      );
      await Promise.all([loadCollections(true), loadCollectionDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed.');
    } finally {
      setSyncingFolder(false);
    }
  };

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!selectedId || !fileList || fileList.length === 0 || uploadingFiles) return;
    setUploadingFiles(true);
    setError(null);
    setStatusNotice(null);
    try {
      const docs: Array<{ relativePath: string; content: string; sourceType: 'upload' }> = [];
      for (const file of Array.from(fileList)) {
        if (file.size > 2 * 1024 * 1024) continue;
        const content = await file.text();
        if (!content.trim()) continue;
        const rel =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        docs.push({ relativePath: rel, content, sourceType: 'upload' });
      }
      if (docs.length === 0) {
        throw new Error('No readable text/code files under 2 MB were selected.');
      }
      const res = await authFetch(
        `/api/rag/collections/${encodeURIComponent(selectedId)}/documents`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ documents: docs }),
        }
      );
      const data = (await res.json()) as {
        added?: number;
        updated?: number;
        unchanged?: number;
        totalChunks?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to upload documents.');
      }
      setStatusNotice(
        `Ingested files: +${data.added ?? 0} added, ~${data.updated ?? 0} updated, =${data.unchanged ?? 0} unchanged (${data.totalChunks ?? 0} total chunks).`
      );
      await Promise.all([loadCollections(true), loadCollectionDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploadingFiles(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSavePastedNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !noteContent.trim() || uploadingFiles) return;
    setUploadingFiles(true);
    setError(null);
    setStatusNotice(null);
    try {
      const res = await authFetch(
        `/api/rag/collections/${encodeURIComponent(selectedId)}/documents`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            relativePath: notePath.trim() || 'docs/note.md',
            content: noteContent,
            sourceType: 'note',
          }),
        }
      );
      const data = (await res.json()) as { totalChunks?: number; error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to ingest note.');
      }
      setNoteContent('');
      setShowPasteNote(false);
      setStatusNotice(`Saved "${notePath.trim()}" (${data.totalChunks ?? 0} total chunks).`);
      await Promise.all([loadCollections(true), loadCollectionDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save note.');
    } finally {
      setUploadingFiles(false);
    }
  };

  const handleDeleteDocument = async (docId: string, relPath: string) => {
    if (!selectedId) return;
    setError(null);
    try {
      const res = await authFetch(
        `/api/rag/collections/${encodeURIComponent(selectedId)}/documents/${encodeURIComponent(docId)}`,
        { method: 'DELETE' }
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to delete document.');
      }
      setStatusNotice(`Removed "${relPath}" from index.`);
      await Promise.all([loadCollections(true), loadCollectionDetail(selectedId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove document.');
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !searchQuery.trim() || searching) return;
    setSearching(true);
    setError(null);
    try {
      const res = await authFetch(
        `/api/rag/collections/${encodeURIComponent(selectedId)}/query`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: searchQuery.trim(),
            mode: searchMode,
            topK: searchTopK,
          }),
        }
      );
      const data = (await res.json()) as RagQueryResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Hybrid search failed.');
      }
      setSearchResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed.');
    } finally {
      setSearching(false);
    }
  };

  const copySnippet = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      // ignore clipboard error
    }
  };

  const activeCollection = detail?.collection ?? collections.find((c) => c.id === selectedId) ?? null;
  const virtualModelString = activeCollection
    ? `rag:${activeCollection.id}@${targetModel}`
    : 'rag:<collection>@auto';
  const baseUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/v1` : 'http://127.0.0.1:3000/v1';

  const filteredDocs = (detail?.documents ?? []).filter((d) =>
    docFilter.trim()
      ? d.relativePath.toLowerCase().includes(docFilter.trim().toLowerCase()) ||
        d.language.toLowerCase().includes(docFilter.trim().toLowerCase())
      : true
  );

  const continueJsonSnippet = `{
  "models": [
    {
      "title": "OmniRun RAG (${activeCollection?.name ?? 'Codebase'})",
      "provider": "openai",
      "apiBase": "${baseUrl}",
      "apiKey": "sk-omnirun-YOUR-KEY",
      "model": "${virtualModelString}"
    }
  ]
}`;

  const openaiSdkSnippet = `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${baseUrl}',
  apiKey: process.env.OMNIRUN_API_KEY,
});

// Trigger Hybrid RAG via virtual model syntax (works in Cursor, Cline, Continue, SDKs)
const res = await client.chat.completions.create({
  model: '${virtualModelString}',
  messages: [{ role: 'user', content: 'How is authentication enforced across routes?' }],
});`;

  const curlExplicitSnippet = `curl ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer sk-omnirun-YOUR-KEY" \\
  -d '{
    "model": "${targetModel}",
    "omnirun_rag": {
      "collection": "${activeCollection?.id ?? 'my-repo'}",
      "mode": "hybrid",
      "top_k": 5,
      "include_citations": true
    },
    "messages": [
      { "role": "user", "content": "Explain the hybrid retrieval scoring pipeline." }
    ]
  }'`;

  return (
    <div className="space-y-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <BookOpen className="h-4 w-4 text-[var(--accent)] shrink-0" />
            <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
              Local Knowledge Base &amp; Hybrid RAG
            </h1>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Zero-dependency local vector + BM25 RRF indexes in <code className="font-mono">~/.omnirun/rag</code>, exposed to coding agents via <code className="font-mono">rag:&lt;collection&gt;@&lt;model&gt;</code> and <code className="font-mono">omnirun_rag</code>.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              void loadCollections(true);
              if (selectedId) void loadCollectionDetail(selectedId);
            }}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          {canMutate && (
            <button
              type="button"
              onClick={() => setShowCreateForm((v) => !v)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              New Collection
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          className="rounded-xl border px-4 py-3 text-xs font-medium"
          style={{
            backgroundColor: 'var(--status-err-bg)',
            borderColor: 'var(--status-err-border)',
            color: 'var(--status-err-text)',
          }}
        >
          {error}
        </div>
      )}

      {statusNotice && (
        <div
          className="rounded-xl border px-4 py-3 text-xs font-medium"
          style={{
            backgroundColor: 'var(--status-local-bg)',
            borderColor: 'var(--status-local-border)',
            color: 'var(--status-local-text)',
          }}
        >
          {statusNotice}
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 items-start">
        {/* Left Sidebar: Collections */}
        <aside className="lg:col-span-4 space-y-4">
          {showCreateForm && canMutate && (
            <form
              onSubmit={(e) => void handleCreateCollection(e)}
              className="rounded-xl border border-[var(--accent-border)] bg-[var(--bg-surface)] p-4 space-y-3"
            >
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Create Knowledge Collection
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                  Collection Name
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. OmniRun Core Repo"
                  className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                    Slug ID (optional)
                  </label>
                  <input
                    type="text"
                    value={newId}
                    onChange={(e) => setNewId(e.target.value)}
                    placeholder="omnirun-core"
                    className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                    Chunking Strategy
                  </label>
                  <select
                    value={newChunkingMode}
                    onChange={(e) => setNewChunkingMode(e.target.value as RagChunkingMode)}
                    className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  >
                    <option value="auto">Auto (Code + Markdown)</option>
                    <option value="code">Code-Aware Symbols</option>
                    <option value="markdown">Markdown Headings</option>
                    <option value="fixed">Fixed Line Windows</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                  Description
                </label>
                <input
                  type="text"
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Architecture docs and TypeScript server source"
                  className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={newShared}
                  onChange={(e) => setNewShared(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                Share with all authenticated workspace users &amp; API keys
              </label>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating || !newName.trim()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Create
                </button>
              </div>
            </form>
          )}

          <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                <Database className="h-3.5 w-3.5 text-[var(--accent)]" />
                Collections
              </div>
              <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                {collections.length} total
              </span>
            </div>

            {loadingList ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Loading indexes...
              </div>
            ) : collections.length === 0 ? (
              <div className="p-6 text-center space-y-2.5">
                <p className="text-xs text-[var(--text-muted)]">
                  No knowledge collections yet. Create one to index a local codebase or upload documentation.
                </p>
                {canMutate && (
                  <button
                    type="button"
                    onClick={() => setShowCreateForm(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Create First Collection
                  </button>
                )}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {collections.map((col) => {
                  const selected = col.id === selectedId;
                  return (
                    <div
                      key={col.id}
                      className={`group flex items-start justify-between gap-2 px-4 py-3.5 transition-colors ${
                        selected
                          ? 'bg-[var(--accent-soft)]'
                          : 'hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedId(col.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-2">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {col.name}
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-[var(--accent)] truncate">
                          rag:{col.id}@auto
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                          <span>{col.documentCount} docs</span>
                          <span aria-hidden="true">·</span>
                          <span>{col.chunkCount} chunks</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatBytes(col.totalBytes)}</span>
                        </div>
                      </button>

                      {canMutate && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteCollection(col)}
                          title={`Delete ${col.name}`}
                          aria-label={`Delete ${col.name}`}
                          className="rounded-md p-1.5 text-[var(--text-muted)] opacity-70 hover:bg-[var(--bg-elevated)] hover:text-[var(--status-err-text)] hover:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>

        {/* Right Workspace: Selected Collection Details */}
        <section className="lg:col-span-8 space-y-4">
          {!activeCollection ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-10 text-center space-y-2">
              <FolderGit2 className="mx-auto h-7 w-7 text-[var(--text-muted)]" />
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                Select or create a knowledge collection
              </div>
              <p className="mx-auto max-w-md text-xs text-[var(--text-muted)]">
                Index any local project directory with automatic .gitignore filtering and code-aware chunking, or upload Markdown and source files for hybrid BM25 + vector retrieval.
              </p>
            </div>
          ) : (
            <>
              {/* Active Collection Summary Card */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-[var(--text-primary)]">
                      {activeCollection.name}
                    </h2>
                    {activeCollection.description && (
                      <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                        {activeCollection.description}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void copySnippet('vmodel', `rag:${activeCollection.id}@auto`)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-code)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] hover:border-[var(--accent-border)]"
                  >
                    <span>rag:{activeCollection.id}@auto</span>
                    {copiedKey === 'vmodel' ? (
                      <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-local-text)' }} />
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    )}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Documents
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                      {activeCollection.documentCount}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Indexed Chunks
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                      {activeCollection.chunkCount}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Vector Backend
                    </div>
                    <div className="mt-1 truncate font-mono text-xs font-medium text-[var(--text-primary)]">
                      {formatBackendLabel(activeCollection.embeddingBackend)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                    <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Dimensions
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                      {activeCollection.embeddingDims}d
                    </div>
                  </div>
                </div>

                {/* Sub-navigation tabs */}
                <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-3">
                  {(
                    [
                      { id: 'ingest', label: 'Ingest & Documents', icon: FolderGit2 },
                      { id: 'search', label: 'Hybrid Search Playground', icon: Search },
                      { id: 'ide', label: 'IDE & Coding Agent Setup', icon: Terminal },
                    ] as const
                  ).map((tab) => {
                    const Icon = tab.icon;
                    const active = subTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setSubTab(tab.id)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                          active
                            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                            : 'border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Sub-tab 1: Ingest & Documents */}
              {subTab === 'ingest' && (
                <div className="space-y-4">
                  {canMutate && (
                    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                      {/* Local Codebase Folder Indexer */}
                      <form
                        onSubmit={(e) => void handleIndexFolder(e)}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                            <FolderGit2 className="h-4 w-4 text-[var(--accent)]" />
                            Local Codebase Folder Scan
                          </div>
                          {activeCollection.linkedFolderPath && (
                            <button
                              type="button"
                              disabled={syncingFolder || indexingFolder}
                              onClick={() => void handleSyncFolder()}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            >
                              {syncingFolder ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <RefreshCw className="h-3 w-3" />
                              )}
                              Incremental Sync
                            </button>
                          )}
                        </div>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          Respects <code className="font-mono">.gitignore</code>, skips binaries &amp; <code className="font-mono">.env</code> secrets, splits functions/classes/headings with line numbers, and caches unchanged files by SHA-256.
                        </p>

                        <div>
                          <label className="block text-[11px] font-medium text-[var(--text-muted)]">
                            Directory Path (absolute or ~/project)
                          </label>
                          <input
                            type="text"
                            value={folderPath}
                            onChange={(e) => setFolderPath(e.target.value)}
                            placeholder="/path/to/your/repository"
                            className="mt-1 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                          />
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <select
                            value={folderChunkingMode}
                            onChange={(e) =>
                              setFolderChunkingMode(e.target.value as RagChunkingMode)
                            }
                            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                          >
                            <option value="auto">Auto chunking</option>
                            <option value="code">Code-aware chunking</option>
                            <option value="markdown">Markdown sections</option>
                            <option value="fixed">Fixed line windows</option>
                          </select>

                          <button
                            type="submit"
                            disabled={indexingFolder || !folderPath.trim()}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                          >
                            {indexingFolder ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <FolderGit2 className="h-3.5 w-3.5" />
                            )}
                            Index Folder
                          </button>
                        </div>

                        {lastIndexResult && (
                          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                            +{lastIndexResult.added} added · ~{lastIndexResult.updated} updated · =
                            {lastIndexResult.unchanged} unchanged · -{lastIndexResult.removed} removed ·{' '}
                            {lastIndexResult.skipped} skipped ({lastIndexResult.durationMs} ms)
                          </div>
                        )}
                      </form>

                      {/* File Upload & Quick Paste */}
                      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                            <Upload className="h-4 w-4 text-[var(--accent)]" />
                            Upload Source Files or Docs
                          </div>
                          <button
                            type="button"
                            onClick={() => setShowPasteNote((v) => !v)}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            <FileText className="h-3 w-3" />
                            {showPasteNote ? 'Hide Paste Box' : 'Paste Markdown / Code'}
                          </button>
                        </div>

                        <p className="text-[11px] text-[var(--text-muted)]">
                          Upload <code className="font-mono">.md</code>, <code className="font-mono">.ts/.tsx/.js</code>, <code className="font-mono">.py</code>, <code className="font-mono">.rs</code>, <code className="font-mono">.go</code>, <code className="font-mono">.json/.yaml</code>, or plain text files up to 2 MB each.
                        </p>

                        <input
                          ref={fileInputRef}
                          type="file"
                          multiple
                          accept=".md,.mdx,.txt,.ts,.tsx,.js,.jsx,.py,.rs,.go,.java,.c,.cpp,.h,.cs,.rb,.php,.sh,.sql,.json,.yaml,.yml,.toml,.html,.css"
                          onChange={(e) => void handleUploadFiles(e.target.files)}
                          className="hidden"
                        />

                        <button
                          type="button"
                          disabled={uploadingFiles}
                          onClick={() => fileInputRef.current?.click()}
                          className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] px-4 py-4 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          {uploadingFiles ? (
                            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                          ) : (
                            <Upload className="h-4 w-4 text-[var(--accent)]" />
                          )}
                          {uploadingFiles ? 'Chunking & embedding...' : 'Choose one or more files to index'}
                        </button>

                        {showPasteNote && (
                          <form
                            onSubmit={(e) => void handleSavePastedNote(e)}
                            className="space-y-2 border-t border-[var(--border-subtle)] pt-3"
                          >
                            <input
                              type="text"
                              value={notePath}
                              onChange={(e) => setNotePath(e.target.value)}
                              placeholder="docs/runbook.md"
                              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            />
                            <textarea
                              rows={4}
                              value={noteContent}
                              onChange={(e) => setNoteContent(e.target.value)}
                              placeholder="Paste Markdown docs, API specs, or code snippets..."
                              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            />
                            <div className="flex justify-end">
                              <button
                                type="submit"
                                disabled={uploadingFiles || !noteContent.trim()}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                              >
                                Save &amp; Index Note
                              </button>
                            </div>
                          </form>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Indexed Documents Table */}
                  <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
                      <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                        <FileCode2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                        Indexed Documents ({filteredDocs.length})
                      </div>
                      <input
                        type="text"
                        value={docFilter}
                        onChange={(e) => setDocFilter(e.target.value)}
                        placeholder="Filter by file path or language..."
                        className="h-8 w-56 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>

                    {loadingDetail ? (
                      <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Loading documents...
                      </div>
                    ) : filteredDocs.length === 0 ? (
                      <div className="p-6 text-center text-xs text-[var(--text-muted)]">
                        {detail?.documents.length
                          ? 'No documents match your filter.'
                          : 'This collection is empty. Index a local codebase folder or upload source/Markdown files above.'}
                      </div>
                    ) : (
                      <div className="max-h-96 overflow-y-auto divide-y divide-[var(--border-subtle)]">
                        {filteredDocs.map((doc) => (
                          <div
                            key={doc.id}
                            className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs hover:bg-[var(--bg-hover)]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-mono text-xs text-[var(--text-primary)]">
                                {doc.relativePath}
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                                <span>{doc.language}</span>
                                <span aria-hidden="true">·</span>
                                <span>{doc.sourceType}</span>
                                <span aria-hidden="true">·</span>
                                <span>{doc.chunkCount} chunks</span>
                                <span aria-hidden="true">·</span>
                                <span>{formatBytes(doc.sizeBytes)}</span>
                              </div>
                            </div>
                            {canMutate && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteDocument(doc.id, doc.relativePath)}
                                title={`Remove ${doc.relativePath}`}
                                className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--status-err-text)]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Sub-tab 2: Hybrid Search Playground */}
              {subTab === 'search' && (
                <div className="space-y-4">
                  <form
                    onSubmit={(e) => void handleSearch(e)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Ask a codebase question or search symbols (e.g. acquireInferenceSlot, RBAC middleware)..."
                        className="min-w-[220px] flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <select
                        value={searchMode}
                        onChange={(e) => setSearchMode(e.target.value as RagRetrievalMode)}
                        className="h-9 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      >
                        <option value="hybrid">Hybrid (RRF)</option>
                        <option value="bm25">BM25 Lexical</option>
                        <option value="dense">Dense Vector</option>
                      </select>
                      <select
                        value={searchTopK}
                        onChange={(e) => setSearchTopK(Number(e.target.value))}
                        className="h-9 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      >
                        <option value={3}>Top 3</option>
                        <option value={6}>Top 6</option>
                        <option value={10}>Top 10</option>
                      </select>
                      <button
                        type="submit"
                        disabled={searching || !searchQuery.trim()}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 text-xs font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                      >
                        {searching ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Search className="h-3.5 w-3.5" />
                        )}
                        Retrieve
                      </button>
                    </div>

                    {searchResult && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                        <span>
                          {searchResult.hits.length} hit(s) from {searchResult.totalChunksSearched}{' '}
                          chunks · mode={searchResult.mode} · backend={searchResult.embeddingBackend}
                        </span>
                        <span>{searchResult.latencyMs} ms</span>
                      </div>
                    )}
                  </form>

                  {searchResult && (
                    <div className="space-y-3">
                      {searchResult.hits.length === 0 ? (
                        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-xs text-[var(--text-muted)]">
                          No matching chunks found for this query. Try Hybrid mode or index more files.
                        </div>
                      ) : (
                        searchResult.hits.map((hit) => (
                          <div
                            key={hit.chunkId}
                            className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 text-xs">
                              <div className="flex flex-wrap items-center gap-2 min-w-0">
                                <span className="font-mono font-semibold text-[var(--accent)] tabular-nums">
                                  [{hit.rank}]
                                </span>
                                <span className="font-mono font-medium text-[var(--text-primary)] truncate">
                                  {hit.relativePath}:L{hit.startLine}-L{hit.endLine}
                                </span>
                                {hit.symbolName && (
                                  <span className="rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                    {hit.symbolName}
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                                score {hit.score.toFixed(3)} · bm25 {hit.bm25Score.toFixed(2)} · vec{' '}
                                {hit.vectorScore.toFixed(2)}
                              </div>
                            </div>
                            <pre className="max-h-72 overflow-auto bg-[var(--bg-code)] p-3.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                              <code>{hit.text}</code>
                            </pre>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Sub-tab 3: IDE & Coding Agent Setup */}
              {subTab === 'ide' && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          Target Inference Model Behind This Knowledge Base
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          IDEs that only expose a single model string can trigger Hybrid RAG via <code className="font-mono">rag:&lt;collection&gt;@&lt;model&gt;</code>.
                        </p>
                      </div>
                      <select
                        value={targetModel}
                        onChange={(e) => setTargetModel(e.target.value)}
                        className="h-9 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      >
                        <option value="auto">auto (Smart Router)</option>
                        <option value="cloud">cloud (Gemini)</option>
                        {configuredModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id}
                          </option>
                        ))}
                        {ollamaModels.map((om) => (
                          <option key={om.id} value={om.id}>
                            {om.id}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {[
                    {
                      key: 'continue',
                      title: 'Cursor / Cline / Continue.dev (OpenAI-Compatible Provider)',
                      subtitle: `Base URL: ${baseUrl}  ·  Model: ${virtualModelString}`,
                      code: continueJsonSnippet,
                    },
                    {
                      key: 'sdk',
                      title: 'OpenAI TypeScript SDK (Virtual Model Syntax)',
                      subtitle: 'Zero custom parameters required — compatible with any OpenAI SDK client',
                      code: openaiSdkSnippet,
                    },
                    {
                      key: 'curl',
                      title: 'Direct cURL with Explicit omnirun_rag Request Field',
                      subtitle: 'Override retrieval mode (hybrid / bm25 / dense), top_k, and citations per request',
                      code: curlExplicitSnippet,
                    },
                  ].map((item) => (
                    <div
                      key={item.key}
                      className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                            <Code2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                            {item.title}
                          </div>
                          <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)] truncate">
                            {item.subtitle}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void copySnippet(item.key, item.code)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          {copiedKey === item.key ? (
                            <Check
                              className="h-3.5 w-3.5"
                              style={{ color: 'var(--status-local-text)' }}
                            />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedKey === item.key ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <pre className="overflow-x-auto bg-[var(--bg-code)] p-4 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                        <code>{item.code}</code>
                      </pre>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
