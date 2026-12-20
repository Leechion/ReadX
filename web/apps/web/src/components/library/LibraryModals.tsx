import { memo, useMemo } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import type { useLibraryMeta } from '../../hooks/useLibraryMeta';
import { CitationExportDialog } from '../CitationExportDialog';
import { EmptyTrashDialog } from '../EmptyTrashDialog';
import { FlashcardsDialog } from '../FlashcardsDialog';
import { GlossaryDialog } from '../GlossaryDialog';
import { LibraryChatDialog } from '../LibraryChatDialog';
import { ReadonlyShareDialog } from '../ReadonlyShareDialog';
import { SyncSettingsDialog } from '../SyncSettingsDialog';

export interface LibraryModalsProps {
  allDocuments: DocumentSummary[];
  meta: ReturnType<typeof useLibraryMeta>;
  categoryFilter: string;
  emptyTrashKeys: string[] | null;
  onCloseEmptyTrash: () => void;
  onTrashEmptied: () => void;
  citationOpen: boolean;
  onCloseCitation: () => void;
  syncSettingsOpen: boolean;
  onCloseSyncSettings: () => void;
  onReload: () => void;
  ragOpen: boolean;
  onCloseRag: () => void;
  flashcardsOpen: boolean;
  onCloseFlashcards: () => void;
  glossaryOpen: boolean;
  onCloseGlossary: () => void;
  shareOpen: boolean;
  onCloseShare: () => void;
  onOpenAtPage: (key: string, page: number, query: string) => void;
}

export const LibraryModals = memo(function LibraryModals({
  allDocuments,
  meta,
  categoryFilter,
  emptyTrashKeys,
  onCloseEmptyTrash,
  onTrashEmptied,
  citationOpen,
  onCloseCitation,
  syncSettingsOpen,
  onCloseSyncSettings,
  onReload,
  ragOpen,
  onCloseRag,
  flashcardsOpen,
  onCloseFlashcards,
  glossaryOpen,
  onCloseGlossary,
  shareOpen,
  onCloseShare,
  onOpenAtPage,
}: LibraryModalsProps) {
  const nonDeletedDocs = useMemo(
    () => allDocuments.filter((doc) => !meta.items[doc.key]?.deleted),
    [allDocuments, meta.items],
  );
  const categoryNames = useMemo(() => meta.categories.map((cat) => cat.name), [meta.categories]);

  return (
    <>
      {emptyTrashKeys ? (
        <EmptyTrashDialog
          keysToDelete={emptyTrashKeys}
          onClose={onCloseEmptyTrash}
          onCleared={async () => {
            onCloseEmptyTrash();
            onTrashEmptied();
            await meta.reload();
          }}
        />
      ) : null}
      {citationOpen ? (
        <CitationExportDialog
          category={categoryFilter || undefined}
          scopeLabel={categoryFilter ? `书架：${categoryFilter}` : '全部文献（不含回收站）'}
          onClose={onCloseCitation}
        />
      ) : null}
      {syncSettingsOpen ? (
        <SyncSettingsDialog onClose={onCloseSyncSettings} onSyncComplete={onReload} />
      ) : null}
      {ragOpen ? (
        <LibraryChatDialog
          open={ragOpen}
          documents={nonDeletedDocs}
          categories={categoryNames}
          activeCategory={categoryFilter}
          onClose={onCloseRag}
          onOpenAtPage={onOpenAtPage}
        />
      ) : null}
      {flashcardsOpen ? (
        <FlashcardsDialog
          open={flashcardsOpen}
          onClose={onCloseFlashcards}
          onOpenAtPage={onOpenAtPage}
        />
      ) : null}
      {glossaryOpen ? (
        <GlossaryDialog open={glossaryOpen} onClose={onCloseGlossary} />
      ) : null}
      {shareOpen ? (
        <ReadonlyShareDialog documents={nonDeletedDocs} onClose={onCloseShare} />
      ) : null}
    </>
  );
});
