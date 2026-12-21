import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// URL prefix of files uploaded through this app (matches the server's
// APP_FILES_URL_PREFIX). Only these get replace/delete affordances —
// external links are managed wherever they live.
const APP_FILES_PREFIX = '/api/files/files/raw?path=';

function isUploadedDoc(doc: DocumentLink): boolean {
  return doc.url.startsWith(APP_FILES_PREFIX);
}

interface DocumentLink {
  id: string;
  title: string;
  url: string;
}

interface DocumentSection {
  id: string;
  title: string;
  documents: DocumentLink[];
}

interface DocumentsResponse {
  sections: DocumentSection[];
}

// Documents — a simple index: document_types are the section headings, and
// each entry's name is a link that opens the document url in a new window.
export function DocumentsPage() {
  const [sections, setSections] = useState<DocumentSection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadTypeId, setUploadTypeId] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState<DocumentLink | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  const loadSections = useCallback(() => {
    fetch('/api/documents')
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to load documents: ${res.statusText}`);
        }
        return res.json() as Promise<DocumentsResponse>;
      })
      .then((body) => setSections(body.sections))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load documents'));
  }, []);

  useEffect(() => {
    loadSections();
  }, [loadSections]);

  if (sections == null && error == null) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold text-foreground">Documents</h2>
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  if (error != null || sections == null) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold text-foreground">Documents</h2>
        <div className="text-destructive bg-destructive/10 p-3 rounded-md">{error}</div>
      </div>
    );
  }

  const openUploadDialog = () => {
    const firstType = sections?.find((section) => GUID_RE.test(section.id)) ?? null;
    setUploadFile(null);
    setUploadTitle('');
    setUploadTypeId(firstType == null ? '' : firstType.id);
    setUploadError(null);
    setUploadOpen(true);
  };

  // Upload sends the File as the raw request body; title, filename and type
  // travel in the query string. On success the sections reload.
  const uploadDocument = async () => {
    if (uploadFile == null) {
      setUploadError('Choose a file to upload.');
      return;
    }
    if (uploadTitle.trim() === '') {
      setUploadError('Title is required.');
      return;
    }
    if (uploadTypeId === '') {
      setUploadError('Choose a document type.');
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const params = new URLSearchParams({
        title: uploadTitle.trim(),
        filename: uploadFile.name,
        type: uploadTypeId,
      });
      const res = await fetch(`/api/documents/upload?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: uploadFile,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to upload document: ${res.statusText}`);
      }
      setUploadOpen(false);
      setUploadFile(null);
      setUploadTitle('');
      setUploadTypeId('');
      loadSections();
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to upload document');
    } finally {
      setUploading(false);
    }
  };

  // Replace: opens the file picker; the chosen file is PUT to the row's
  // /file endpoint, swapping the stored volume file in place (title and
  // type stay).
  const startReplace = (doc: DocumentLink) => {
    setActionError(null);
    setReplacingId(doc.id);
    replaceInputRef.current?.click();
  };

  const handleReplaceFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (file == null || replacingId == null) return;
    setReplacing(true);
    setActionError(null);
    try {
      const params = new URLSearchParams({ filename: file.name });
      const res = await fetch(
        `/api/documents/${encodeURIComponent(replacingId)}/file?${params.toString()}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to replace document file: ${res.statusText}`);
      }
      loadSections();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to replace document file');
    } finally {
      setReplacing(false);
      setReplacingId(null);
      e.target.value = '';
    }
  };

  const deleteDocument = async () => {
    if (confirmDeleteDoc == null) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/documents/${encodeURIComponent(confirmDeleteDoc.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to delete document: ${res.statusText}`);
      }
      setConfirmDeleteDoc(null);
      loadSections();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete document');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-2xl font-bold text-foreground">Documents</h2>
        <button
          type="button"
          onClick={openUploadDialog}
          className="h-9 shrink-0 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          Upload
        </button>
      </div>

      {actionError && (
        <div className="rounded-md bg-destructive/10 p-3 text-destructive">{actionError}</div>
      )}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {sections.map((section) => (
          <Card key={section.id} className="gap-0 overflow-hidden py-0">
            <CardHeader className="[.border-b]:pb-2 border-b border-border bg-muted px-6 py-3">
              <CardTitle className="font-semibold">{section.title}</CardTitle>
            </CardHeader>
            <CardContent className="px-6 pt-4 pb-6">
              {section.documents.length === 0 ? (
                <p className="text-sm text-muted-foreground">No documents yet.</p>
              ) : (
                <ul className="space-y-2">
                  {section.documents.map((doc) => (
                    <li key={doc.id} className="flex items-center gap-2 text-sm">
                      <a
                        href={doc.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-primary underline-offset-2 hover:underline"
                      >
                        {doc.title}
                      </a>
                      {isUploadedDoc(doc) && (
                        <span className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => startReplace(doc)}
                            disabled={replacing || uploading}
                            className="h-6 rounded-md border border-input px-2 text-xs hover:bg-muted/50 disabled:opacity-50"
                          >
                            Replace
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${doc.title}`}
                            onClick={() => {
                              setDeleteError(null);
                              setConfirmDeleteDoc(doc);
                            }}
                            disabled={replacing || uploading}
                            className="h-6 rounded-md border border-destructive/40 px-2 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
                          >
                            ✕
                          </button>
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      {uploadOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Upload document"
          onClick={() => {
            if (!uploading) setUploadOpen(false);
          }}
        >
          <div
            className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">Upload Document</h3>

            {uploadError && (
              <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">
                {uploadError}
              </div>
            )}

            <div className="mt-4 space-y-4">
              <input
                type="file"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  setUploadFile(file);
                  if (file != null) {
                    setUploadTitle((current) =>
                      current === '' ? file.name.replace(/\.[^.]+$/, '') : current,
                    );
                  }
                }}
                disabled={uploading}
                className="w-full rounded-md border border-input bg-background p-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm file:text-foreground"
              />
              <Input
                value={uploadTitle}
                onChange={(e) => setUploadTitle(e.target.value)}
                placeholder="Title"
                disabled={uploading}
                aria-label="Title"
              />
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">Type *</span>
                <select
                  value={uploadTypeId}
                  onChange={(e) => setUploadTypeId(e.target.value)}
                  disabled={uploading}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground"
                >
                  <option value="">Select a type…</option>
                  {(sections ?? [])
                    .filter((section) => GUID_RE.test(section.id))
                    .map((section) => (
                      <option key={section.id} value={section.id}>
                        {section.title}
                      </option>
                    ))}
                </select>
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setUploadOpen(false)}
                disabled={uploading}
                className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={uploadDocument}
                disabled={uploading}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {uploading ? 'Uploading…' : 'Upload'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hidden picker used by Replace; kept outside the dialogs. */}
      <input ref={replaceInputRef} type="file" className="hidden" onChange={handleReplaceFile} />

      {confirmDeleteDoc != null && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Delete document"
          onClick={() => {
            if (!deleting) setConfirmDeleteDoc(null);
          }}
        >
          <div
            className="w-full max-w-md rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">Delete Document</h3>

            {deleteError && (
              <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">
                {deleteError}
              </div>
            )}

            <p className="mt-3 text-sm text-foreground">
              Delete “{confirmDeleteDoc.title}”? The uploaded file and its entry will be removed.
            </p>

            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteDoc(null)}
                disabled={deleting}
                className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={deleteDocument}
                disabled={deleting}
                className="h-9 rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
