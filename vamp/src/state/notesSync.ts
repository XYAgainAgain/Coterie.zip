/* Firebase-free so the no-loss rule stays testable: never delete the parent's notes field
   unless the subcollection has them or this pass writes them. */

export interface NotesReconcileInput {
  subExists: boolean;
  /* No unsynced local edits to preserve */
  cloudAuthoritative: boolean;
  parentHasNotesField: boolean;
}

export interface NotesReconcilePlan {
  adoptSubNotes: boolean;
  writeSub: boolean;
  deleteParentField: boolean;
}

export function planNotesReconcile(i: NotesReconcileInput): NotesReconcilePlan {
  if (i.subExists) {
    return { adoptSubNotes: i.cloudAuthoritative, writeSub: false, deleteParentField: i.parentHasNotesField };
  }
  return { adoptSubNotes: false, writeSub: true, deleteParentField: i.parentHasNotesField };
}
