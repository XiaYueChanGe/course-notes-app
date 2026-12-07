"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { ensureClientId } from "@/lib/client-id";
import { readSnapshot } from "@/lib/db/indexeddb";
import type { DataSnapshot } from "@/lib/db/schema";

interface DataState extends DataSnapshot {
  loading: boolean;
  error: string | null;
  dirtyNoteIds: string[];
}

type DataAction =
  | { type: "loaded"; snapshot: DataSnapshot }
  | { type: "load_error"; message: string }
  | { type: "note_dirty"; courseId: string; dirty: boolean };

const initialState: DataState = {
  loading: true,
  error: null,
  dirtyNoteIds: [],
  courses: [],
  categories: [],
  tags: [],
  transcripts: [],
  notes: [],
  mindmaps: [],
  meta: [],
  replacementAnnotations: [],
  transcriptDrafts: [],
  replacementEvents: [],
};

function reducer(state: DataState, action: DataAction): DataState {
  switch (action.type) {
    case "loaded":
      return { ...state, ...action.snapshot, loading: false, error: null };
    case "load_error":
      return { ...state, loading: false, error: action.message };
    case "note_dirty":
      return {
        ...state,
        dirtyNoteIds: action.dirty
          ? [...new Set([...state.dirtyNoteIds, action.courseId])]
          : state.dirtyNoteIds.filter((id) => id !== action.courseId),
      };
  }
}

interface AppDataContextValue extends DataState {
  refresh: () => Promise<void>;
  setNoteDirty: (courseId: string, dirty: boolean) => void;
  clearNoteDirty: (courseId: string) => void;
}

const AppDataContext = createContext<AppDataContextValue | null>(null);

const subscribeToMount = () => () => {};
const getClientMount = () => true;
const getServerMount = () => false;

export default function AppDataProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const mounted = useSyncExternalStore(subscribeToMount, getClientMount, getServerMount);

  const refresh = useCallback(async () => {
    try {
      const snapshot = await readSnapshot();
      dispatch({ type: "loaded", snapshot });
    } catch (reason) {
      dispatch({
        type: "load_error",
        message: reason instanceof Error ? reason.message : "本地数据读取失败",
      });
    }
  }, []);

  useEffect(() => {
    let active = true;
    void ensureClientId()
      .then(() => readSnapshot())
      .then((snapshot) => {
        if (active) dispatch({ type: "loaded", snapshot });
      })
      .catch((reason: unknown) => {
        if (active) {
          dispatch({
            type: "load_error",
            message: reason instanceof Error ? reason.message : "本地数据读取失败",
          });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const setNoteDirty = useCallback((courseId: string, dirty: boolean) => {
    dispatch({ type: "note_dirty", courseId, dirty });
  }, []);

  const clearNoteDirty = useCallback((courseId: string) => {
    dispatch({ type: "note_dirty", courseId, dirty: false });
  }, []);

  const value = useMemo(
    () => ({ ...state, loading: !mounted || state.loading, refresh, setNoteDirty, clearNoteDirty }),
    [state, mounted, refresh, setNoteDirty, clearNoteDirty],
  );

  return <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>;
}

export function useAppData(): AppDataContextValue {
  const context = useContext(AppDataContext);
  if (!context) throw new Error("useAppData 必须在 AppDataProvider 内使用");
  return context;
}
