import { describe, it, expect, beforeEach } from 'vitest';
import { editMode, viewingOtherSheet, toggleEditMode } from '../state/ui';

const attr = () => document.documentElement.getAttribute('data-edit-mode');

describe('edit mode state', () => {
  beforeEach(() => {
    viewingOtherSheet.value = false;
    editMode.value = false;
  });

  it('keeps data-edit-mode in sync with direct signal writes', () => {
    editMode.value = true;
    expect(attr()).toBe('true');
    editMode.value = false;
    expect(attr()).toBe('false');
  });

  it('keeps data-edit-mode in sync through toggleEditMode', () => {
    toggleEditMode();
    expect(editMode.value).toBe(true);
    expect(attr()).toBe('true');
  });

  it('forces edit mode off when viewing another sheet', () => {
    editMode.value = true;
    viewingOtherSheet.value = true;
    expect(editMode.value).toBe(false);
    expect(attr()).toBe('false');
  });

  it('refuses to enable edit mode on another sheet', () => {
    viewingOtherSheet.value = true;
    toggleEditMode();
    expect(editMode.value).toBe(false);
    editMode.value = true;
    expect(editMode.value).toBe(false);
  });
});
