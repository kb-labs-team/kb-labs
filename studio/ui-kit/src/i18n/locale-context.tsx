import * as React from 'react';

export type UIKitLocale = 'en' | 'ru';

export interface UIKitMessages {
  status: Record<string, string>;
  filters: {
    title: string;
    count: (count: number) => string;
    reset: string;
    done: string;
  };
  confirm: {
    ok: string;
    cancel: string;
  };
  copy: {
    label: string;
    copied: string;
    failed: string;
  };
  codeBlock: {
    wrap: string;
    unwrap: string;
    copyAria: string;
  };
  table: {
    loading: string;
    empty: string;
  };
  drawer: {
    expandSheet: string;
    collapseSheet: string;
    dismissSheet: string;
  };
  commandPalette: {
    title: string;
    placeholder: string;
    empty: (query: string) => string;
    ariaLabel: string;
    listLabel: string;
    navigateHint: string;
    selectHint: string;
  };
  actionOverflow: {
    more: string;
  };
  errorState: {
    title: string;
    retry: string;
    codeLabel: string;
    correlationIdLabel: string;
    fallback: string;
  };
  skeleton: {
    loadingTable: string;
    loadingChart: string;
    loadingList: string;
    loadingDetails: string;
    loadingMetrics: string;
    loadingCards: string;
    loadingContent: string;
    loadingDashboard: string;
  };
  metricCard: {
    trendUp: string;
    trendDown: string;
  };
}

const EN_MESSAGES: UIKitMessages = {
  status: {
    ready: 'Running',
    running: 'Running',
    active: 'Active',
    healthy: 'Healthy',
    ok: 'Healthy',
    passed: 'Passed',
    succeeded: 'Succeeded',
    completed: 'Completed',
    starting: 'Starting',
    restarting: 'Restarting',
    reloading: 'Reloading',
    stopping: 'Stopping',
    pending: 'Pending',
    queued: 'Queued',
    warming: 'Warming up',
    degraded: 'Degraded',
    insufficient_data: 'Warming up',
    failed: 'Failed',
    error: 'Error',
    unhealthy: 'Unhealthy',
    crashed: 'Crashed',
    offline: 'Offline',
    stopped: 'Stopped',
    idle: 'Idle',
    inactive: 'Inactive',
    disabled: 'Disabled',
    cancelled: 'Cancelled',
    skipped: 'Skipped',
    unknown: 'Unknown',
  },
  filters: {
    title: 'Filters',
    count: (count) => `Filters (${count})`,
    reset: 'Reset',
    done: 'Done',
  },
  confirm: {
    ok: 'Confirm',
    cancel: 'Cancel',
  },
  copy: {
    label: 'Copy',
    copied: 'Copied',
    failed: 'Copy failed',
  },
  codeBlock: {
    wrap: 'Wrap',
    unwrap: 'No wrap',
    copyAria: 'Copy code',
  },
  table: {
    loading: 'Loading table',
    empty: 'No data',
  },
  drawer: {
    expandSheet: 'Expand sheet',
    collapseSheet: 'Collapse sheet',
    dismissSheet: 'Dismiss sheet',
  },
  commandPalette: {
    title: 'Search Studio',
    placeholder: 'Search commands...',
    empty: (query) => `No results for “${query}”`,
    ariaLabel: 'Search Studio',
    listLabel: 'Commands',
    navigateHint: 'Navigate',
    selectHint: 'Select',
  },
  actionOverflow: {
    more: 'More actions',
  },
  errorState: {
    title: 'Something went wrong',
    retry: 'Try again',
    codeLabel: 'Code',
    correlationIdLabel: 'Correlation ID',
    fallback: 'Operation failed. Please try again.',
  },
  skeleton: {
    loadingTable: 'Loading table',
    loadingChart: 'Loading chart',
    loadingList: 'Loading list',
    loadingDetails: 'Loading details',
    loadingMetrics: 'Loading metrics',
    loadingCards: 'Loading cards',
    loadingContent: 'Loading content',
    loadingDashboard: 'Loading dashboard',
  },
  metricCard: {
    trendUp: 'increased by',
    trendDown: 'decreased by',
  },
};

const RU_MESSAGES: UIKitMessages = {
  status: {
    ready: 'Работает',
    running: 'Работает',
    active: 'Активно',
    healthy: 'Исправно',
    ok: 'Исправно',
    passed: 'Пройдено',
    succeeded: 'Успешно',
    completed: 'Завершено',
    starting: 'Запуск',
    restarting: 'Перезапуск',
    reloading: 'Перезагрузка',
    stopping: 'Остановка',
    pending: 'Ожидание',
    queued: 'В очереди',
    warming: 'Прогрев',
    degraded: 'Деградация',
    insufficient_data: 'Прогрев',
    failed: 'Ошибка',
    error: 'Ошибка',
    unhealthy: 'Неисправно',
    crashed: 'Сбой',
    offline: 'Не в сети',
    stopped: 'Остановлено',
    idle: 'Простой',
    inactive: 'Неактивно',
    disabled: 'Отключено',
    cancelled: 'Отменено',
    skipped: 'Пропущено',
    unknown: 'Неизвестно',
  },
  filters: {
    title: 'Фильтры',
    count: (count) => `Фильтры (${count})`,
    reset: 'Сбросить',
    done: 'Готово',
  },
  confirm: {
    ok: 'Подтвердить',
    cancel: 'Отмена',
  },
  copy: {
    label: 'Копировать',
    copied: 'Скопировано',
    failed: 'Ошибка копирования',
  },
  codeBlock: {
    wrap: 'Переносить строки',
    unwrap: 'Без переноса',
    copyAria: 'Копировать код',
  },
  table: {
    loading: 'Загрузка таблицы',
    empty: 'Нет данных',
  },
  drawer: {
    expandSheet: 'Развернуть панель',
    collapseSheet: 'Свернуть панель',
    dismissSheet: 'Закрыть панель',
  },
  commandPalette: {
    title: 'Поиск по Studio',
    placeholder: 'Поиск команд...',
    empty: (query) => `Ничего не найдено по «${query}»`,
    ariaLabel: 'Поиск по Studio',
    listLabel: 'Команды',
    navigateHint: 'Навигация',
    selectHint: 'Выбрать',
  },
  actionOverflow: {
    more: 'Ещё действия',
  },
  errorState: {
    title: 'Что-то пошло не так',
    retry: 'Повторить',
    codeLabel: 'Код',
    correlationIdLabel: 'Correlation ID',
    fallback: 'Операция не выполнена. Попробуйте ещё раз.',
  },
  skeleton: {
    loadingTable: 'Загрузка таблицы',
    loadingChart: 'Загрузка графика',
    loadingList: 'Загрузка списка',
    loadingDetails: 'Загрузка деталей',
    loadingMetrics: 'Загрузка метрик',
    loadingCards: 'Загрузка карточек',
    loadingContent: 'Загрузка содержимого',
    loadingDashboard: 'Загрузка дашборда',
  },
  metricCard: {
    trendUp: 'увеличилось на',
    trendDown: 'уменьшилось на',
  },
};

const UI_KIT_MESSAGES: Record<UIKitLocale, UIKitMessages> = {
  en: EN_MESSAGES,
  ru: RU_MESSAGES,
};

export interface UIKitLocaleContextValue {
  locale: UIKitLocale;
  messages: UIKitMessages;
}

const DEFAULT_VALUE: UIKitLocaleContextValue = {
  locale: 'en',
  messages: EN_MESSAGES,
};

const UIKitLocaleContext = React.createContext<UIKitLocaleContextValue>(DEFAULT_VALUE);

function resolveUIKitLocale(locale: string | undefined): UIKitLocale {
  return locale?.toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

export function UIKitLocaleProvider({
  locale,
  children,
}: {
  locale: string;
  children: React.ReactNode;
}) {
  const value = React.useMemo<UIKitLocaleContextValue>(() => {
    const resolved = resolveUIKitLocale(locale);
    return {
      locale: resolved,
      messages: UI_KIT_MESSAGES[resolved],
    };
  }, [locale]);

  return (
    <UIKitLocaleContext.Provider value={value}>
      {children}
    </UIKitLocaleContext.Provider>
  );
}

export function useUIKitLocale(): UIKitLocaleContextValue {
  return React.useContext(UIKitLocaleContext);
}
