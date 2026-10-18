import { describe, it, expect, beforeEach } from 'vitest';
import {
  activeContentTab, splitMode, splitRightTab, splitRestoreMode,
  cycleSplit, clickPaneTab, maximizeTab, exitSplit,
} from '../state/panel';

beforeEach(() => {
  activeContentTab.value = 'vitals';
  splitMode.value = 'off';
  splitRightTab.value = 'disciplines';
  splitRestoreMode.value = null;
});

describe('maximizeTab', () => {
  it('makes the tab pane A, turns split off, and keeps pane B', () => {
    splitMode.value = 'reflowing';
    splitRightTab.value = 'clocks';
    maximizeTab('possessions');
    expect(activeContentTab.value).toBe('possessions');
    expect(splitMode.value).toBe('off');
    expect(splitRightTab.value).toBe('clocks');
    expect(splitRestoreMode.value).toBe('reflowing');
  });

  it('does nothing when split is off', () => {
    maximizeTab('clocks');
    expect(activeContentTab.value).toBe('vitals');
    expect(splitRestoreMode.value).toBeNull();
  });
});

describe('unmaximize via cycleSplit', () => {
  it('restores split-button mode, then cycles normally', () => {
    splitMode.value = 'split-button';
    splitRightTab.value = 'notebook';
    maximizeTab('clocks');
    cycleSplit();
    expect(splitMode.value).toBe('split-button');
    expect(splitRightTab.value).toBe('notebook');
    expect(splitRestoreMode.value).toBeNull();
    cycleSplit();
    expect(splitMode.value).toBe('off');
    cycleSplit();
    expect(splitMode.value).toBe('reflowing');
  });

  it("hands pane B the old pane A tab when pane B's own tab is maximized", () => {
    splitMode.value = 'reflowing';
    splitRightTab.value = 'clocks';
    maximizeTab('clocks');
    cycleSplit();
    expect(splitMode.value).toBe('reflowing');
    expect(activeContentTab.value).toBe('clocks');
    expect(splitRightTab.value).toBe('vitals');
  });
});

describe('double-click in a pane B bar', () => {
  it('takes back the first click, so unmaximize restores the right pane', () => {
    splitMode.value = 'reflowing';
    splitRightTab.value = 'clocks';
    clickPaneTab('b', 'notebook', 1);
    clickPaneTab('b', 'notebook', 2);
    expect(splitRightTab.value).toBe('notebook');
    maximizeTab('notebook');
    expect(activeContentTab.value).toBe('notebook');
    expect(splitRightTab.value).toBe('clocks');
  });

  it('does the same on a split-button right half', () => {
    splitMode.value = 'split-button';
    splitRightTab.value = 'clocks';
    clickPaneTab('b', 'possessions', 1);
    clickPaneTab('b', 'possessions', 2);
    maximizeTab('possessions');
    cycleSplit();
    expect(splitMode.value).toBe('split-button');
    expect(activeContentTab.value).toBe('possessions');
    expect(splitRightTab.value).toBe('clocks');
  });

  it("puts both panes back when pane A's tab is double-clicked in pane B's bar", () => {
    splitMode.value = 'reflowing';
    splitRightTab.value = 'clocks';
    clickPaneTab('b', 'vitals', 1);
    expect(activeContentTab.value).toBe('clocks');
    maximizeTab('vitals');
    expect(activeContentTab.value).toBe('vitals');
    expect(splitRightTab.value).toBe('clocks');
  });
});

describe('clearing the remembered mode', () => {
  it('forgets it when split turns on by another path', () => {
    splitMode.value = 'split-button';
    maximizeTab('clocks');
    splitMode.value = 'reflowing';
    expect(splitRestoreMode.value).toBeNull();
    cycleSplit();
    cycleSplit();
    expect(splitMode.value).toBe('off');
    cycleSplit();
    expect(splitMode.value).toBe('reflowing');
  });

  it('forgets it when exitSplit forces split off', () => {
    splitMode.value = 'split-button';
    maximizeTab('clocks');
    exitSplit();
    expect(splitRestoreMode.value).toBeNull();
    cycleSplit();
    expect(splitMode.value).toBe('reflowing');
  });
});
