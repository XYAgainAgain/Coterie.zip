import { signal, computed, effect } from '@preact/signals';

export const RPANEL_TABS = ['coterie', 'character', 'advancement', 'moves', 'rules'] as const;
export type RPanelTab = (typeof RPANEL_TABS)[number];

export const TAB_TOOLTIPS: Record<RPanelTab, string> = {
  coterie: 'My Coterie',
  character: 'My Vamp',
  moves: 'Basic Moves',
  advancement: 'Advancement',
  rules: 'Rules Reference',
};

export const CONTENT_TABS = ['vitals', 'disciplines', 'possessions', 'clocks', 'notebook'] as const;
export type ContentTab = (typeof CONTENT_TABS)[number];

export const activeRightTab = signal<RPanelTab>('coterie');
export const activeContentTab = signal<ContentTab>('vitals');

export const scrollToMove = signal<string | null>(null);

/* Bumping rulesPulse re-fires the highlight even when the section is already open */
export const rulesOpenSection = signal<string | null>(null);
export const rulesPulse = signal(0);

/* Split view lives in localStorage, never the character doc: a ratio drag through autosave would spray Firestore writes */

export function readLS(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writeLS(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* storage blocked */ }
}

export function removeLS(key: string): void {
  try { localStorage.removeItem(key); } catch { /* storage blocked */ }
}

function isContentTab(v: unknown): v is ContentTab {
  return CONTENT_TABS.includes(v as ContentTab);
}

export type SplitMode = 'off' | 'reflowing' | 'split-button';
const SPLIT_MODES: SplitMode[] = ['off', 'reflowing', 'split-button'];

const storedSplitTab = readLS('vamp-split-tab-b');
const storedRatio = parseFloat(readLS('vamp-split-ratio') ?? '');
const storedMode = readLS('vamp-split-mode');

export const splitMode = signal<SplitMode>(
  storedMode === 'reflowing' || storedMode === 'split-button' ? storedMode
    /* older releases stored a boolean under vamp-split-active */
    : readLS('vamp-split-active') === 'true' ? 'reflowing' : 'off',
);
export const splitViewActive = computed(() => splitMode.value !== 'off');
export const splitRightTab = signal<ContentTab>(isContentTab(storedSplitTab) ? storedSplitTab : 'disciplines');
export const splitRatio = signal(
  Number.isFinite(storedRatio) ? Math.min(0.67, Math.max(0.33, storedRatio)) : 0.5,
);

effect(() => { writeLS('vamp-split-mode', splitMode.value); });
effect(() => { writeLS('vamp-split-tab-b', splitRightTab.value); });
effect(() => { writeLS('vamp-split-ratio', String(splitRatio.value)); });

/* The mode a maximize left, for the next cycle press; turning split on any other way forgets it */
export const splitRestoreMode = signal<SplitMode | null>(null);
effect(() => { if (splitMode.value !== 'off') splitRestoreMode.value = null; });

export function cycleSplit() {
  const next = splitRestoreMode.value
    ?? SPLIT_MODES[(SPLIT_MODES.indexOf(splitMode.value) + 1) % SPLIT_MODES.length];
  if (next === 'reflowing' && splitRightTab.value === activeContentTab.value) {
    splitRightTab.value = activeContentTab.value === 'disciplines' ? 'vitals' : 'disciplines';
  }
  splitMode.value = next;
}

/* A double-click's first click has already moved a pane, so maximize restores pane B from here */
let panesBeforeClick: { a: ContentTab; b: ContentTab } | null = null;

export function clickPaneTab(pane: 'a' | 'b', tab: ContentTab, clickCount: number) {
  if (clickCount <= 1) panesBeforeClick = { a: activeContentTab.value, b: splitRightTab.value };
  setPaneTab(pane, tab);
}

/* Pane B keeps its tab so splitting again brings it back; maximizing pane B's own tab hands it pane A's old one */
export function maximizeTab(tab: ContentTab) {
  const mode = splitMode.value;
  if (mode === 'off') return;
  const before = panesBeforeClick ?? { a: activeContentTab.value, b: splitRightTab.value };
  panesBeforeClick = null;
  splitRightTab.value = before.b !== tab ? before.b : before.a;
  activeContentTab.value = tab;
  splitMode.value = 'off';
  splitRestoreMode.value = mode;
}

export function exitSplit() {
  splitMode.value = 'off';
  splitRestoreMode.value = null;
}

/* Reflowing panes swap rather than show the same tab; split-button renders same-tab halves merged */
export function setPaneTab(pane: 'a' | 'b', tab: ContentTab) {
  if (pane === 'a') {
    if (splitMode.value === 'reflowing' && splitRightTab.value === tab) {
      splitRightTab.value = activeContentTab.value;
    }
    activeContentTab.value = tab;
  } else {
    if (splitMode.value === 'reflowing' && activeContentTab.value === tab) {
      activeContentTab.value = splitRightTab.value;
    }
    splitRightTab.value = tab;
  }
}

export function switchTab(tab: RPanelTab) {
  activeRightTab.value = tab;
}

export function switchContentTab(tab: ContentTab) {
  /* Already in pane B: leave pane A alone */
  if (splitViewActive.value && splitRightTab.value === tab) return;
  setPaneTab('a', tab);
}

export function openMove(moveName: string) {
  activeRightTab.value = 'moves';
  scrollToMove.value = null;
  scrollToMove.value = moveName;
}
