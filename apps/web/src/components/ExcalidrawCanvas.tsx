import { Excalidraw } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import type {
  AppState as ExcalidrawAppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from '@excalidraw/excalidraw/types';

/**
 * PA-209: Isolated lazy chunk for `@excalidraw/excalidraw` and its stylesheet.
 * Keeping the third-party import in its own lazily loaded module ensures:
 * - The main application bundle is completely unaffected.
 * - Corrupt or oversized `.excalidraw.md` files fall back to Markdown without
 *   ever downloading the Excalidraw canvas bundle.
 * - `ExcalidrawView` can be tested in Node without executing browser-only canvas code.
 */

if (typeof window !== 'undefined') {
  const win = window as Window & { EXCALIDRAW_ASSET_PATH?: string };
  if (!win.EXCALIDRAW_ASSET_PATH) {
    win.EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/';
  }
}

export type { BinaryFileData, BinaryFiles, DataURL, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
export type ExcalidrawCanvasAppState = ExcalidrawAppState;

export interface ExcalidrawCanvasProps {
  initialData: {
    elements: never;
    appState: Partial<ExcalidrawAppState>;
    files: BinaryFiles;
    scrollToContent: boolean;
  } | null;
  viewModeEnabled: boolean;
  onApiReady: (api: ExcalidrawImperativeAPI) => void;
  onChange: (
    elements: readonly unknown[],
    appState: ExcalidrawAppState,
    files: BinaryFiles,
  ) => void;
  onLinkOpen: (
    element: { link?: string | null },
    event: CustomEvent<{ nativeEvent: MouseEvent | React.MouseEvent }>,
  ) => void;
}

export default function ExcalidrawCanvas({
  initialData,
  viewModeEnabled,
  onApiReady,
  onChange,
  onLinkOpen,
}: ExcalidrawCanvasProps): JSX.Element {
  return (
    <Excalidraw
      excalidrawAPI={onApiReady}
      initialData={initialData}
      viewModeEnabled={viewModeEnabled}
      onChange={onChange}
      onLinkOpen={onLinkOpen}
      UIOptions={{
        canvasActions: {
          loadScene: false,
          saveToActiveFile: false,
          export: { saveFileToDisk: true },
        },
      }}
    />
  );
}
