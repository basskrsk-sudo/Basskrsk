// ================================================================
//  ХВОСТМАРКЕТ — публичные настройки сайта
//  Секретные ключи здесь хранить нельзя: этот файл видят все посетители.
// ================================================================

window.TAIGA_CONFIG = {

  // ── Оплата (ЮKassa) ───────────────────────────────────────────
  // Здесь ключей больше нет и не будет: shopId и секретный ключ
  // задаются переменными окружения YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY
  // в панели Amvera (Настройки проекта → Переменные окружения), а не в этом
  // файле — этот файл виден всем посетителям сайта, а секретный ключ
  // ЮKassa нельзя показывать браузеру ни при каких условиях.

  // ── Домен сайта ───────────────────────────────────────────────
  // Ваш домен после подключения на Amvera (без слеша в конце)
  SITE_URL: 'https://хвостмаркет.рф',

  // ── Яндекс.Карты (для карты точек на странице «Контакты») ──────
  // Получить бесплатный ключ: https://developer.tech.yandex.ru/services/
  // (раздел «JavaScript API и HTTP Геокодер») — понадобится подтверждённый
  // аккаунт Яндекса, ключ выдаётся сразу после создания приложения.
  YANDEX_MAPS_API_KEY: '698abee5-569e-4090-81f8-4c9615015e93',

  // ── Яндекс.Метрика (аналитика посещаемости) ─────────────────────
  // Получить номер счётчика: https://metrika.yandex.ru → «Добавить счётчик»
  // (нужен подтверждённый аккаунт Яндекса — тот же, что и для Карт).
  // Просто вставьте число из ссылки вида metrika.yandex.ru/dashboard?id=XXXXXXX
  YANDEX_METRICA_ID: '', // Legacy setting is inactive; see analytics-settings.js.

  // ── Название компании ─────────────────────────────────────────
  COMPANY_NAME: 'ИП Соколов В.П.',
  COMPANY_INN:  'ВАШ_ИНН',             // ИНН физлица-предпринимателя, пример: 246012345678
  COMPANY_OGRNIP: 'ВАШ_ОГРНИП',        // пример: 324246800000123
  COMPANY_CITY: 'Красноярск',

};


// QR generation is independent from SITE_URL. An explicit Amvera runtime
// flag is set only after the independent hostname, TLS and both routes pass.
// No remote destination is trusted from an API response.
window.TAIGA_QR = (() => {
  const INDEPENDENT = 'https://qr.хвостмаркет.рф/q';
  let active = null;
  let pending = null;
  return {
    load() {
      if (pending) return pending;
      active = null;
      pending = (async () => {
        const response = await fetch('/api/product-qr-route', {
          cache: 'no-store', credentials: 'same-origin',
          signal: AbortSignal.timeout(6000)
        });
        if (!response.ok) throw Error('QR route unavailable');
        const data = await response.json();
        if (typeof data?.independent !== 'boolean') throw Error('QR route invalid');
        active = data.independent;
      })().finally(() => { pending = null; });
      return pending;
    },
    isLoaded() { return active !== null; },
    isIndependent() { return active === true; },
    product(point, item) {
      if (active !== true) throw Error('Выпуск товарных QR временно недоступен: независимый маршрут не активирован.');
      const encode = value => encodeURIComponent(value).replace(/'/g, '%27');
      return INDEPENDENT + '/p/' + encode(point) + '/' + encode(item);
    },
    status() {
      return active === true ? 'Товарные QR: независимый адрес qr.хвостмаркет.рф (резервируемый)' :
        active === false ? 'Товарные QR: выпуск приостановлен до активации независимого маршрута. Ранее напечатанные этикетки не изменены.' :
        'Маршрут товарных QR не проверен. Обновите страницу.';
    }
  };
})();
