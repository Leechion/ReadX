import { createContext, useContext } from 'react';
import type { DocumentSummary } from '@cbct/shared';
import type { IdeaCanvasNode, IdeaStatus, ResearchIdea } from '../../../api/client';

export interface IdeaCanvasContextValue {
  expandedRegions: ReadonlySet<string>;
  setRegionExpanded: (regionId: string, expanded: boolean) => void;
  detailCards: ReadonlySet<string>;
  setCardDetail: (nodeId: string, open: boolean) => void;
  selectedIdeaIds: ReadonlySet<string>;
  dropTargetRegionId: string | null;
  renamingRegionId: string | null;
  setRenamingRegionId: (regionId: string | null) => void;
  patchBoardNode: (nodeId: string, patch: Partial<IdeaCanvasNode>) => void;
  endNodeResize: (
    nodeId: string,
    geometry: { x: number; y: number; width: number; height: number },
  ) => void;
  deleteBoardNode: (nodeId: string) => void;
  detachMember: (
    regionId: string,
    ideaId: string,
    opts?: { expand?: boolean },
  ) => void;
  removeMember: (regionId: string, ideaId: string) => void;
  openIdeaDrawer: (ideaId: string) => void;
  startEditIdea: (idea: ResearchIdea) => void;
  updateIdeaStatus: (idea: ResearchIdea, status: IdeaStatus) => Promise<boolean>;
  copyIdeaText: (text: string, label: string) => Promise<void>;
  openAtPage?: (key: string, page: number, query: string) => void;
  openDocument: (id: string) => void;
  createIdeaFromPaper: (doc: DocumentSummary) => void;
}

const IdeaCanvasContext = createContext<IdeaCanvasContextValue | null>(null);

export const IdeaCanvasProvider = IdeaCanvasContext.Provider;

export function useIdeaCanvasView(): IdeaCanvasContextValue {
  const ctx = useContext(IdeaCanvasContext);
  if (!ctx) {
    throw new Error('useIdeaCanvasView must be used inside IdeaCanvasProvider');
  }
  return ctx;
}
