/**
 * Minimal strict TypeScript declarations for Chrome MV3 extension APIs used by
 * PocketAgent Browser Context, avoiding an external `@types/chrome` dependency.
 */
declare namespace chrome {
  namespace runtime {
    const id: string;
    const lastError: { message?: string } | undefined;
    function getURL(path: string): string;
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    function getContexts(filter: {
      contextTypes?: string[];
      documentUrls?: string[];
    }): Promise<Array<{ contextType: string; documentUrl?: string }>>;
    interface MessageSender {
      tab?: tabs.Tab;
      frameId?: number;
      id?: string;
      url?: string;
    }
    const onInstalled: {
      addListener(callback: () => void): void;
    };
    const onStartup: {
      addListener(callback: () => void): void;
    };
    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
      removeListener(
        callback: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
  }

  namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
  }

  namespace permissions {
    function contains(permissions: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
    function request(permissions: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
    function remove(permissions: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
    const onAdded: {
      addListener(callback: (permissions: { origins?: string[]; permissions?: string[] }) => void): void;
    };
    const onRemoved: {
      addListener(callback: (permissions: { origins?: string[]; permissions?: string[] }) => void): void;
    };
  }

  namespace alarms {
    interface Alarm {
      name: string;
    }
    function create(name: string, alarmInfo: { periodInMinutes?: number; delayInMinutes?: number }): void;
    function clear(name: string): Promise<boolean>;
    const onAlarm: {
      addListener(callback: (alarm: Alarm) => void): void;
    };
  }

  namespace windows {
    function update(windowId: number, updateInfo: { focused?: boolean }): Promise<unknown>;
  }

  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
      active?: boolean;
      audible?: boolean;
      windowId?: number;
    }
    interface TabChangeInfo {
      status?: 'loading' | 'complete' | 'unloaded';
      url?: string;
      title?: string;
      audible?: boolean;
    }
    interface TabActiveInfo {
      tabId: number;
      windowId: number;
    }
    function query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
      url?: string | string[];
    }): Promise<Tab[]>;
    function create(createProperties: { url: string }): Promise<Tab>;
    function update(tabId: number, updateProperties: { active?: boolean; url?: string }): Promise<Tab>;
    function sendMessage<T = unknown>(
      tabId: number,
      message: unknown,
      options?: { frameId?: number },
    ): Promise<T>;
    const onCreated: {
      addListener(callback: (tab: Tab) => void): void;
    };
    const onActivated: {
      addListener(callback: (activeInfo: TabActiveInfo) => void): void;
    };
    const onRemoved: {
      addListener(callback: (tabId: number) => void): void;
    };
    const onUpdated: {
      addListener(callback: (tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void): void;
    };
  }

  namespace scripting {
    interface InjectionResult<T = unknown> {
      frameId: number;
      result?: T;
    }
    function executeScript<T = unknown, A extends unknown[] = []>(injection: {
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
      func?: (...args: A) => T | Promise<T>;
      args?: A;
    }): Promise<Array<InjectionResult<T>>>;
  }

  namespace contextMenus {
    interface CreateProperties {
      id: string;
      title?: string;
      type?: 'normal' | 'separator';
      contexts?: string[];
      parentId?: string | number;
    }
    interface OnClickData {
      menuItemId: string | number;
      selectionText?: string;
      pageUrl?: string;
      linkUrl?: string;
    }
    function create(createProperties: CreateProperties, callback?: () => void): void;
    function removeAll(callback?: () => void): void;
    const onClicked: {
      addListener(callback: (info: OnClickData, tab?: tabs.Tab) => void): void;
    };
  }

  namespace tabCapture {
    function getMediaStreamId(options: { targetTabId?: number; consumerTabId?: number }): Promise<string>;
  }

  namespace offscreen {
    function createDocument(parameters: {
      url: string;
      reasons: string[];
      justification: string;
    }): Promise<void>;
    function closeDocument(): Promise<void>;
  }

  namespace storage {
    interface StorageArea {
      get(keys: string | string[] | Record<string, unknown>): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea | undefined;
  }
}
