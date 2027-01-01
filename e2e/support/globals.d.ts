// The test hook redcolumn sets in development and VITE_E2E builds (apps/web/src/App.tsx). Typed
// loosely: the tests only reach into what they assert on.
interface NbMarkup {
  id: string;
  type: string;
  pageIndex: number;
}

interface NbCommand {
  id: string;
  label: string;
  category: string;
  enabled: boolean;
  checked?: boolean;
  run: () => void;
}

interface Window {
  __nb: {
    /** The right pane's viewer, while the view is split. */
    viewerB: {
      pageSize(pageIndex: number): { width: number; height: number } | null;
      currentPageIndex: number;
      pageToClient(p: [number, number], pageIndex: number): [number, number];
      getView(): { pageIndex: number; zoom: number; mode: string; panX: number; panY: number };
    } | null;
    /** The right pane's markup tools, while the view is split. */
    toolsB: {
      setTool(tool: string): void;
      getState(): { tool: string; selected: Set<string> };
      store: { all(): NbMarkup[] };
    } | null;
    viewer: {
      currentPageIndex: number;
      pageToClient(p: [number, number], pageIndex?: number): [number, number];
      clientToPage(x: number, y: number, pageIndex?: number): [number, number];
      fit(): void;
      zoomToRect(r: { x: number; y: number; w: number; h: number }, margin?: number): void;
      goToPage(i: number): void;
      setPageMode(mode: 'single' | 'continuous'): void;
      zoomFor(pageIndex: number): number;
      getView(): { pageIndex: number; zoom: number; mode: string; panX: number; panY: number };
      pageSize(pageIndex: number): { width: number; height: number } | null;
      zoomBy(factor: number, x?: number, y?: number): void;
      rotateView(quarterTurns: number): void;
      pageView(): { pageIndex: number; centre: [number, number]; zoom: number; rotation: number };
      setPageView(view: { pageIndex: number; centre: [number, number]; zoom: number; rotation: number }): void;
      readonly currentZoom: number;
      setStitch(layout: { pageIndex: number; toWorld: number[]; clips: unknown[] }[] | null, focusPage?: number): void;
      updateStitch(layout: { pageIndex: number; toWorld: number[]; clips: unknown[] }[]): boolean;
    };
    tools: {
      setTool(tool: string): void;
      getState(): { tool: string; selected: Set<string>; measuring: unknown; textSelection: { text: string; pageIndex: number } | null };
      select(ids: string[]): void;
      selectOnly(ids: string[]): void;
      setRouteOf(id: string, route: 'elbow' | 'straight' | 'reset'): void;
      copySelected(): unknown[];
      paste(markups: unknown[], pageIndex: number, at: [number, number] | 'inPlace' | null): void;
      store: {
        all(): NbMarkup[];
        remove(ids: string[]): void;
        hasScale(pageIndex: number): boolean;
        annotationsImported(): boolean;
        update(id: string, patch: Record<string, unknown>): void;
        checkpoint(): void;
        setScale(pages: number[], scale: unknown): void;
        portals(): { name: string; pages: number[]; points: [number, number][] }[];
      };
    };
    commands(): ReadonlyMap<string, NbCommand>;
    assistant(method: string, params: unknown): Promise<unknown>;
  };
}
