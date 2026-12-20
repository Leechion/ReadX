import type {
  PetAccessory,
  PetKeyHand,
  PetMood,
  PetPeekEdge,
  PetSkinId,
} from '@cbct/shared';

export type PetHitZone = 'head' | 'body' | 'tail' | 'desk' | null;

export interface PetRenderKeyInfo {
  keyId: string;
  label: string;
  hand: PetKeyHand;
  row: number;
  col: number;
  mods?: string[];
}

export interface PetRenderState {
  skin: PetSkinId;
  accessory: PetAccessory;
  mood: PetMood;
  theme: 'light' | 'dark' | 'paper';
  workspaceMode?: 'research' | 'slack';
  peekEdge: PetPeekEdge;
  focusRunning: boolean;
  focusClock?: string;
  voicePlaying: boolean;
  showKeymap: boolean;
  activeKeysCount: number;
  activeKeyIds: ReadonlySet<string>;
  flashingKeys: ReadonlyMap<string, number>;
  lastKey?: PetRenderKeyInfo;
  cursor: { x: number; y: number } | null;
  dragging: boolean;
  dropHover: boolean;
  lastKeyPulseAt: number;
  lastPetAt: number;
  lastTailSlapAt: number;
  lastPageFlipAt: number;
  moodChangedAt: number;
}
