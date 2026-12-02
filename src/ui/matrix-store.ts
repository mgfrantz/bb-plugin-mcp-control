import { useSyncExternalStore } from "react";

export interface MatrixSelectionState {
  readonly hostId: string | null;
  readonly projectId: string | null;
  readonly refreshCounter: number;
}

let currentState: MatrixSelectionState = {
  hostId: null,
  projectId: null,
  refreshCounter: 0,
};

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setMatrixHostId(hostId: string | null): void {
  if (currentState.hostId === hostId) return;
  currentState = { ...currentState, hostId };
  notify();
}

export function setMatrixProjectId(projectId: string | null): void {
  if (currentState.projectId === projectId) return;
  currentState = { ...currentState, projectId };
  notify();
}

export function triggerMatrixRefresh(): void {
  currentState = {
    ...currentState,
    refreshCounter: currentState.refreshCounter + 1,
  };
  notify();
}

export function resetMatrixStore(): void {
  currentState = {
    hostId: null,
    projectId: null,
    refreshCounter: 0,
  };
  notify();
}

export function useMatrixStore(): MatrixSelectionState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => currentState,
    () => currentState,
  );
}
