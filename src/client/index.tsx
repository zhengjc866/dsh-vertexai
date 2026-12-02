/**
 * DSH Web / Desktop client entry for dsh-vertex.
 * Registers scoped CSS, bilingual locales, Settings navigation section & icon,
 * Plugins bundle config panel, and Models provider-card extras.
 */

import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-ui-settings/client';
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client';
import type { ProviderCardExtrasOwnerProps } from '@deepseek-ai/dsh-client-ui-settings-models/client';
import type { SlotCore } from '@deepseek-ai/dsh-client-ui-slots';
import { useEffect, useState } from 'react';
import {
  DEFAULT_PROVIDER_ID,
  PLUGIN_PACKAGE_NAME,
  VERTEX_PANEL_CONFIG_ID,
  VERTEX_PANEL_IMAGES_ID,
  VERTEX_PANEL_USAGE_ID,
} from '../shared.js';
import {
  EN_DICT,
  readCurrentLocale,
  translate,
  VERTEX_LOCALE_NS,
  ZH_DICT,
  type LocaleServiceLike,
  type UiLang,
} from './locales.js';
import { STYLE_ELEMENT_ID, VERTEX_SCOPED_CSS } from './styles.js';
import { VertexImagesView } from './VertexImagesView.js';
import { VertexSettingsView } from './VertexSettingsView.js';
import { VertexUsageView } from './VertexUsageView.js';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.bundle.config': {
      kind: 'keyed';
      scope: 'root';
    };
    'sidebar.panellist': {
      kind: 'list';
      scope: 'root';
      inline: true;
      owner: { size: number; active: boolean };
    };
    main: {
      kind: 'keyed';
      scope: 'root';
    };
  }
}

export interface ClientSlotsLike extends Pick<SlotCore, 'register'> {
  inject?: (slotKey: string, factory: () => (() => void) | void) => () => void;
}

export type VertexClientContext = Context & {
  slots?: ClientSlotsLike;
  locale?: LocaleServiceLike;
  layout?: {
    selectPanel?: (panelId: string) => void;
    actions?: { selectPanel?: (panelId: string) => void };
  };
};

export const name = 'llm-vertex-client';
export const inject = ['slots'] as const;

function resolveLocaleService(ctx: VertexClientContext): LocaleServiceLike | undefined {
  return (ctx.get?.('locale') as LocaleServiceLike | undefined) ?? ctx.locale;
}

function useUiLang(ctx: VertexClientContext): UiLang {
  const [lang, setLang] = useState<UiLang>(() => readCurrentLocale(resolveLocaleService(ctx)));

  useEffect(() => {
    const sync = () => setLang(readCurrentLocale(resolveLocaleService(ctx)));
    sync();
    const localeSvc = resolveLocaleService(ctx);
    if (!localeSvc?.subscribe) return undefined;
    return localeSvc.subscribe(sync);
  }, [ctx]);

  return lang;
}

function VertexSectionIcon({ size, active, panelId }: { size: number; active: boolean; panelId?: string }) {
  return (
    <svg
      {...(panelId ? { 'data-dsh-panel-entry': panelId } : {})}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="12 3 21 8.5 21 15.5 12 21 3 15.5 3 8.5 12 3" />
      <polyline points="3.5 8.8 12 13.5 20.5 8.8" />
      <line x1="12" y1="13.5" x2="12" y2="21" />
    </svg>
  );
}

function VertexUsageIcon({ size, active, panelId }: { size: number; active: boolean; panelId?: string }) {
  return (
    <svg
      {...(panelId ? { 'data-dsh-panel-entry': panelId } : {})}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="4" y1="20" x2="20" y2="20" />
      <rect x="6" y="12" width="3" height="8" rx="0.8" />
      <rect x="11" y="7" width="3" height="13" rx="0.8" />
      <rect x="16" y="4" width="3" height="16" rx="0.8" />
    </svg>
  );
}

function VertexImagesIcon({ size, active, panelId }: { size: number; active: boolean; panelId?: string }) {
  return (
    <svg
      {...(panelId ? { 'data-dsh-panel-entry': panelId } : {})}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <polyline points="21 16 15.5 10.5 7 19" />
    </svg>
  );
}

function safeInjectSlot(
  slots: ClientSlotsLike,
  slotName: string,
  registerFn: () => () => void,
): () => void {
  if (typeof slots.inject === 'function') {
    return slots.inject(slotName, registerFn);
  }
  return registerFn();
}

function injectScopedStyles(doc: Document): () => void {
  let el = doc.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  let created = false;
  if (!el) {
    el = doc.createElement('style');
    el.id = STYLE_ELEMENT_ID;
    el.textContent = VERTEX_SCOPED_CSS;
    doc.head.appendChild(el);
    created = true;
  }
  return () => {
    if (created && el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  };
}

export function apply(ctx: VertexClientContext): void {
  const slots = (ctx.get?.('slots') as ClientSlotsLike | undefined) ?? ctx.slots;
  if (!slots) return;

  if (typeof document !== 'undefined' && document.head) {
    ctx.effect(() => injectScopedStyles(document), 'dsh-vertex:styles');
  }

  const registerLocales = (localeSvc: LocaleServiceLike | undefined) => {
    if (!localeSvc?.register) return;
    try {
      const disposeEn = localeSvc.register(VERTEX_LOCALE_NS, 'en', { ...EN_DICT });
      const disposeZh = localeSvc.register(VERTEX_LOCALE_NS, 'zh-CN', { ...ZH_DICT });
      const disposeZhShort = localeSvc.register(VERTEX_LOCALE_NS, 'zh', { ...ZH_DICT });
      ctx.effect(
        () => () => {
          disposeEn?.();
          disposeZh?.();
          disposeZhShort?.();
        },
        'dsh-vertex:locales',
      );
    } catch {
      // Ignore if locale registry rejects duplicate or optional namespaces
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['locale'], (locCtx) => {
      registerLocales(resolveLocaleService(locCtx as VertexClientContext));
    });
  } else {
    registerLocales(resolveLocaleService(ctx));
  }

  const SettingsPanelWrapper = () => {
    const lang = useUiLang(ctx);
    return <VertexSettingsView lang={lang} />;
  };

  const MainConfigWrapper = () => {
    const lang = useUiLang(ctx);
    return (
      <div className="dvx-main-page" data-dsh-vertex-panel="config" data-dsh-plugin="dsh-vertex">
        <div className="dvx-main-inner">
          <VertexSettingsView lang={lang} />
        </div>
      </div>
    );
  };

  const MainUsageWrapper = () => {
    const lang = useUiLang(ctx);
    return (
      <div className="dvx-main-page" data-dsh-vertex-panel="usage" data-dsh-plugin="dsh-vertex">
        <div className="dvx-main-inner">
          <VertexUsageView lang={lang} />
        </div>
      </div>
    );
  };

  const MainImagesWrapper = () => {
    const lang = useUiLang(ctx);
    return (
      <div className="dvx-main-page" data-dsh-vertex-panel="images" data-dsh-plugin="dsh-vertex">
        <div className="dvx-main-inner">
          <VertexImagesView lang={lang} />
        </div>
      </div>
    );
  };

  const ProviderCardExtras = (_props: ProviderCardExtrasOwnerProps) => {
    const lang = useUiLang(ctx);
    const layoutSvc = (ctx.get?.('layout') as VertexClientContext['layout']) ?? ctx.layout;
    const selectFn = layoutSvc?.selectPanel ?? layoutSvc?.actions?.selectPanel;
    return (
      <div className="dvx-compact-card">
        <div className="dvx-compact-meta">
          <span>{translate(lang, 'providerCardBadge')}</span>
        </div>
        {typeof selectFn === 'function' && (
          <button
            type="button"
            className="dvx-btn small"
            onClick={() => {
              selectFn(VERTEX_PANEL_CONFIG_ID);
            }}
          >
            {translate(lang, 'openVertexSettings')}
          </button>
        )}
      </div>
    );
  };

  const currentLabel = (key: 'settingsNav' | 'sidebarConfigLabel' | 'sidebarUsageLabel' | 'sidebarImagesLabel') =>
    translate(readCurrentLocale(resolveLocaleService(ctx)), key);

  const disposers: Array<() => void> = [];

  disposers.push(
    safeInjectSlot(slots, 'settings.section', () =>
      slots.register(
        {
          name: 'settings.section',
          id: DEFAULT_PROVIDER_ID,
          order: 28,
          label: () => currentLabel('settingsNav'),
        },
        SettingsPanelWrapper,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'settings.section.icon', () =>
      slots.register(
        {
          name: 'settings.section.icon',
          id: DEFAULT_PROVIDER_ID,
        },
        ({ size, active }) => <VertexSectionIcon size={size} active={active} />,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'plugins.bundle.config', () =>
      slots.register(
        {
          name: 'plugins.bundle.config',
          key: PLUGIN_PACKAGE_NAME,
        },
        SettingsPanelWrapper,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'settings.models.provider-card', () =>
      slots.register(
        {
          name: 'settings.models.provider-card',
          key: DEFAULT_PROVIDER_ID,
        },
        ProviderCardExtras,
      ),
    ),
  );

  // Left-sidebar global panels: Config Editor & Usage Statistics
  disposers.push(
    safeInjectSlot(slots, 'sidebar.panellist', () =>
      slots.register(
        {
          name: 'sidebar.panellist',
          id: VERTEX_PANEL_CONFIG_ID,
          order: 30,
          label: () => currentLabel('sidebarConfigLabel'),
        },
        ({ size, active }) => <VertexSectionIcon size={size} active={active} panelId={VERTEX_PANEL_CONFIG_ID} />,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'main', () =>
      slots.register(
        {
          name: 'main',
          key: VERTEX_PANEL_CONFIG_ID,
        },
        MainConfigWrapper,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'sidebar.panellist', () =>
      slots.register(
        {
          name: 'sidebar.panellist',
          id: VERTEX_PANEL_USAGE_ID,
          order: 31,
          label: () => currentLabel('sidebarUsageLabel'),
        },
        ({ size, active }) => <VertexUsageIcon size={size} active={active} panelId={VERTEX_PANEL_USAGE_ID} />,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'main', () =>
      slots.register(
        {
          name: 'main',
          key: VERTEX_PANEL_USAGE_ID,
        },
        MainUsageWrapper,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'sidebar.panellist', () =>
      slots.register(
        {
          name: 'sidebar.panellist',
          id: VERTEX_PANEL_IMAGES_ID,
          order: 32,
          label: () => currentLabel('sidebarImagesLabel'),
        },
        ({ size, active }) => <VertexImagesIcon size={size} active={active} panelId={VERTEX_PANEL_IMAGES_ID} />,
      ),
    ),
  );

  disposers.push(
    safeInjectSlot(slots, 'main', () =>
      slots.register(
        {
          name: 'main',
          key: VERTEX_PANEL_IMAGES_ID,
        },
        MainImagesWrapper,
      ),
    ),
  );

  ctx.effect(
    () => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore cleanup failure during shutdown
        }
      }
    },
    'dsh-vertex:slots',
  );
}
