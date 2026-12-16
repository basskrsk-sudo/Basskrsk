// db.js — вся работа с SQLite через встроенный node:sqlite (Node.js 22+).
// Никаких внешних зависимостей: только то, что уже есть в самом Node.
'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const { PAID_PHONE_KEY_SQL, ORDER_HISTORY_PHONE_KEY_SQL } = require('./report-phone-key');

// На Amvera постоянное хранилище монтируется в /data (папка "Artifacts"/app
// пересобирается и стирается при каждом деплое!). Локально при разработке —
// обычная папка ../data рядом с проектом.
const DB_PATH = process.env.DATA_DIR
  ? path.join(process.env.DATA_DIR, 'taiga.db')
  : path.join(__dirname, '..', 'data', 'taiga.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const {instrumentSqlite,observeSqlite}=require('./sqlite-runtime-diagnostics');
const db = instrumentSqlite(observeSqlite('sqlite_open',()=>new DatabaseSync(DB_PATH)));
// WAL persists inside an existing SQLite database across restarts. Do not
// force it again: Amvera /data may be slow, and an explicitly maintained
// DELETE database must not silently switch back to WAL after deployment.
// On a NEW SQLite database, SQLite's rollback journal default is DELETE.
// Production WAL -> DELETE migration is a separate OFFLINE maintenance step
// after a verified backup, not a change performed by normal app startup.
const JOURNAL_MODE = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
if (JOURNAL_MODE !== 'wal' && JOURNAL_MODE !== 'delete')
  throw new Error('Unsupported SQLite journal mode; manual review required');
db.exec('PRAGMA foreign_keys = ON;');

// ── МИГРАЦИЯ: «амбассадор» → «менеджер» (июль 2026) ─────────────────────────
// На проде уже могла существовать база со старыми именами таблиц/колонок и
// старыми строковыми значениями ролей (amb_code, ambassadors, ambassador_id,
// initiated_by='ambassador' и т.п.) — переименовываем всё это здесь, ДО того,
// как ниже выполнится `CREATE TABLE IF NOT EXISTS managers/manager_points`
// (иначе на старой базе получилась бы пустая новая таблица рядом со старой,
// набитой реальными данными). На чистой базе (без старых таблиц) все проверки
// ниже просто не сработают — миграция сама себя пропускает.
function tableExists(name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}
function columnExists(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}
function renameTableIfNeeded(oldName, newName) {
  if (tableExists(oldName) && !tableExists(newName)) {
    db.exec(`ALTER TABLE ${oldName} RENAME TO ${newName}`);
    console.log(`Миграция «амбассадор→менеджер»: таблица ${oldName} → ${newName}`);
  }
}
function renameColumnIfNeeded(table, oldCol, newCol) {
  if (tableExists(table) && columnExists(table, oldCol) && !columnExists(table, newCol)) {
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${oldCol} TO ${newCol}`);
    console.log(`Миграция «амбассадор→менеджер»: ${table}.${oldCol} → ${table}.${newCol}`);
  }
}

renameTableIfNeeded('ambassadors', 'managers');
renameTableIfNeeded('ambassador_points', 'manager_points');
renameColumnIfNeeded('managers', 'amb_code', 'mgr_code');
renameColumnIfNeeded('manager_points', 'ambassador_id', 'manager_id');
renameColumnIfNeeded('manager_points', 'bonus_ambassador_amount', 'bonus_manager_amount');
renameColumnIfNeeded('points', 'ambassador_id', 'manager_id');
renameColumnIfNeeded('points', 'ambassador_code', 'manager_code');
renameColumnIfNeeded('restock_requests', 'ambassador_id', 'manager_id');

// Строковые значения-данные в уже существующих строках (не только имена колонок/таблиц) —
// старые заявки/новости/токены могли быть сохранены со значением роли 'ambassador'.
if (tableExists('restock_requests')) {
  db.exec("UPDATE restock_requests SET initiated_by = 'manager' WHERE initiated_by = 'ambassador'");
}
if (tableExists('news')) {
  db.exec("UPDATE news SET target_role = 'manager' WHERE target_role = 'ambassador'");
}
if (tableExists('telegram_login_tokens')) {
  db.exec("UPDATE telegram_login_tokens SET role = 'manager' WHERE role = 'ambassador'");
}
// Старые логин-коды формата 'AMB-2025-001', выданные ДО переименования, продолжают
// работать как есть (это просто текстовое значение в БД) — принудительно переписывать
// уже выданные людям коды на 'MGR-...' не нужно и не нужно ломать то, что у них на руках.

db.exec(`
CREATE TABLE IF NOT EXISTS cities (
  id      TEXT PRIMARY KEY,     -- 'krsk' | 'spb' | слаг для новых городов
  name    TEXT NOT NULL,
  active  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS points (
  id               TEXT PRIMARY KEY,     -- сгенерированный slug (например, из названия точки при создании)
  name             TEXT NOT NULL,
  addr             TEXT NOT NULL,
  icon             TEXT NOT NULL,
  lat              REAL,                                  -- широта — для отображения на Яндекс.Картах
  lng              REAL,                                  -- долгота
  manager_id    INTEGER REFERENCES managers(id),  -- кто отвечает за пополнение этой точки (NULL = хаб)
  is_hub           INTEGER NOT NULL DEFAULT 0,           -- legacy marker: 1 = archived demonstration record; retain until reviewed
  active           INTEGER NOT NULL DEFAULT 1,           -- 0 — скрыта из чекаута/списков, но история заказов сохранена
  created_at       TEXT,                                 -- дата и время СОЗДАНИЯ записи, UTC
  created_at_source TEXT                                 -- recorded | manager_action_log | manual_date_only
);

CREATE TABLE IF NOT EXISTS products (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  slug      TEXT UNIQUE NOT NULL,
  name      TEXT NOT NULL,
  category  TEXT NOT NULL,        -- 'treats' | 'toys' | 'accessories' | 'care'
  icon      TEXT NOT NULL,
  badge     TEXT,
  img       TEXT,
  desc      TEXT NOT NULL,
  comp      TEXT NOT NULL,        -- JSON-массив строк состава
  pet_suitability TEXT,           -- для какого питомца / размера подходит
  purpose         TEXT,           -- назначение товара
  restrictions    TEXT,           -- ограничения и важные предостережения
  active    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS product_variants (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  weight      TEXT NOT NULL,      -- '50 г', '1 шт.' и т.п.
  price       INTEGER NOT NULL,   -- в рублях, целое число
  cost_price  REAL,               -- закупочная себестоимость за штуку (для расчёта прибыли)
  active      INTEGER NOT NULL DEFAULT 1,  -- показывать ли именно этот вес на сайте
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stock (
  variant_id  INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  point_id    TEXT NOT NULL REFERENCES points(id) ON DELETE CASCADE,
  qty         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (variant_id, point_id)
);

-- Отзывы о товарах со звёздным рейтингом. Проходят модерацию (status)
-- перед публикацией — админ одобряет/отклоняет в разделе «Отзывы».
-- Один клиент — один отзыв на товар (UNIQUE), повторная отправка обновляет
-- существующий и заново отправляет его на проверку.
CREATE TABLE IF NOT EXISTS product_reviews (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id   INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  customer_id  INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  rating       INTEGER NOT NULL,                    -- 1..5
  text         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',      -- 'pending' | 'approved' | 'rejected'
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(product_id, customer_id)
);

CREATE TABLE IF NOT EXISTS admins (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  login          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  full_name      TEXT,
  telegram_chat_id TEXT,
  role           TEXT NOT NULL DEFAULT 'admin', -- 'super' — может создавать/отключать других админов; 'admin' — обычный, всё остальное
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS partners (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_code           TEXT UNIQUE NOT NULL,     -- 'GR-001' и т.п.
  login                  TEXT UNIQUE NOT NULL,
  password_hash          TEXT NOT NULL,
  full_name              TEXT NOT NULL,
  phone                  TEXT NOT NULL,
  telegram_chat_id       TEXT,                    -- появляется после подтверждённого входа через Telegram
  max_chat_id            TEXT,                    -- появляется после подтверждённого подключения MAX
  point_id               TEXT REFERENCES points(id),  -- связь с точкой в общем справочнике (складской учёт)
  point_name             TEXT NOT NULL,
  point_address          TEXT,
  legal_form             TEXT,                     -- 'npd' | 'ip' | 'ooo'
  inn                    TEXT,
  bank_details           TEXT,
  payout_method          TEXT,                    -- sbp | card | bank_account | cash
  commission_rate        REAL NOT NULL DEFAULT 0.15,
  tier_confirmed_month   TEXT,                     -- 'YYYY-MM' — когда показатели последний раз реально подтверждали текущий уровень (не просто перенесён по льготному месяцу)
  display_stand          INTEGER NOT NULL DEFAULT 1,  -- формат размещения на точке: полноценная стойка
  display_poster         INTEGER NOT NULL DEFAULT 0,  -- компактная картинка/постер с QR — почти не занимает места
  display_basket         INTEGER NOT NULL DEFAULT 0,  -- небольшая корзинка вместо/вместе со стойкой
  manager_code        TEXT,
  referred_by_partner_id INTEGER REFERENCES partners(id),  -- какой грумер привёл этого (реферальная программа)
  salon_tagline          TEXT,     -- короткий слоган для публичной страницы салона
  salon_description      TEXT,     -- свободное описание салона/услуг
  salon_photo_url        TEXT,     -- первое/главное фото (совместимость со старыми версиями)
  salon_photo_urls       TEXT NOT NULL DEFAULT '[]', -- JSON-массив фотографий галереи
  salon_instagram        TEXT,
  salon_vk                TEXT,
  salon_website           TEXT,
  salon_page_published    INTEGER NOT NULL DEFAULT 0,  -- партнёр сам включает публикацию своей страницы
  active                 INTEGER NOT NULL DEFAULT 1,
  created_at             TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS managers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  mgr_code       TEXT UNIQUE NOT NULL,        -- 'MGR-2025-001'
  login          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  full_name      TEXT NOT NULL,
  phone          TEXT NOT NULL,
  email          TEXT,
  telegram_chat_id TEXT,                    -- появляется после подтверждённого входа через Telegram
  max_chat_id    TEXT,                       -- появляется после подтверждённого подключения MAX
  legal_form     TEXT,                        -- 'npd' | 'ip' | 'ooo' — для договора и налоговых рисков (см. партнёров)
  inn            TEXT,
  bank_details   TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS manager_points (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id            INTEGER NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
  point_id                 TEXT REFERENCES points(id),  -- связь с реальной точкой в points, если включён складской учёт
  point_name               TEXT NOT NULL,
  point_type               TEXT NOT NULL,     -- 'Грумминг' | 'Вет.клиника' и т.п.
  revenue                  INTEGER NOT NULL DEFAULT 0,
  commission_rate          REAL NOT NULL DEFAULT 0.07,  -- постоянная ставка 7% (см. routes-managers.js)
  active                   INTEGER NOT NULL DEFAULT 1,
  bonus_paid               INTEGER NOT NULL DEFAULT 0, -- историческое имя: бонус начислен, но ещё не обязательно выплачен
  bonus_manager_amount  INTEGER,           -- начисленная сумма менеджеру (может быть уменьшена при сплите)
  referred_groomer_id      INTEGER REFERENCES partners(id),  -- если точку привёл другой грумер — сплит бонуса с ним
  referred_groomer_amount  INTEGER
);

-- Фактические выплаты менеджерам. Начисление 7% и бонуса за запуск отделено
-- от отметки о реальном переводе денег. Заказ может попасть только в одну
-- комиссионную выплату, а бонус конкретной точки — только в одну выплату.
CREATE TABLE IF NOT EXISTS manager_commission_payouts (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id           INTEGER REFERENCES managers(id) ON DELETE SET NULL,
  manager_name         TEXT NOT NULL,
  manager_code         TEXT,
  amount               INTEGER NOT NULL,
  orders_count         INTEGER NOT NULL DEFAULT 0,
  paid_by_admin_id     INTEGER,
  paid_by_admin_login  TEXT,
  paid_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS manager_commission_payout_items (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  payout_id          INTEGER NOT NULL REFERENCES manager_commission_payouts(id) ON DELETE CASCADE,
  order_id           INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  order_code         TEXT NOT NULL,
  point_id           TEXT,
  point_name         TEXT,
  commission_rate    REAL NOT NULL,
  commission_amount  INTEGER NOT NULL,
  UNIQUE(order_id)
);

CREATE TABLE IF NOT EXISTS manager_launch_bonus_payouts (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_point_id     INTEGER REFERENCES manager_points(id) ON DELETE SET NULL,
  manager_id           INTEGER REFERENCES managers(id) ON DELETE SET NULL,
  manager_name         TEXT NOT NULL,
  manager_code         TEXT,
  point_id             TEXT,
  point_name           TEXT NOT NULL,
  amount               INTEGER NOT NULL,
  paid_by_admin_id     INTEGER,
  paid_by_admin_login  TEXT,
  paid_at              TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(manager_point_id)
);

CREATE INDEX IF NOT EXISTS idx_manager_commission_payouts_manager
  ON manager_commission_payouts(manager_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_manager_launch_payouts_manager
  ON manager_launch_bonus_payouts(manager_id, paid_at DESC);

-- ── СКЛАД И РАСПРОСТРАНЕНИЕ ЧЕРЕЗ МЕНЕДЖЕРОВ ───────────────────────
-- Транзитная модель: раз в неделю менеджер забирает запас с центрального
-- склада и в тот же день развозит по своим точкам — остаток у него самого
-- не хранится долго, что снимает риск порчи натурального товара.

CREATE TABLE IF NOT EXISTS warehouse_stock (
  variant_id  INTEGER PRIMARY KEY REFERENCES product_variants(id) ON DELETE CASCADE,
  qty         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS warehouse_keepers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  login          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  full_name      TEXT NOT NULL,
  phone          TEXT NOT NULL,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Владелец салона — отдельная роль входа, видит статистику по своей точке
-- целиком: общую выручку, разбивку по каждому грумеру на этой точке и по
-- менеджеру, который её курирует. Один владелец = одна точка (если у
-- человека несколько салонов — заводим ему отдельный логин на каждый).
CREATE TABLE IF NOT EXISTS salon_owners (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  login          TEXT UNIQUE NOT NULL,
  password_hash  TEXT NOT NULL,
  full_name      TEXT NOT NULL,
  phone          TEXT NOT NULL,
  telegram_chat_id TEXT,
  max_chat_id    TEXT,
  point_id       TEXT REFERENCES points(id),
  payout_method  TEXT,                           -- recipient payout preference
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Приход товара от поставщика — увеличивает warehouse_stock, с историей
-- (кто принял, когда, со ссылкой на накладную/поставку).
CREATE TABLE IF NOT EXISTS warehouse_receipts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  variant_id    INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  qty           INTEGER NOT NULL,
  supplier_note TEXT,                 -- номер накладной/комментарий, например "Счастливый хвостик, накладная №123"
  keeper_id     INTEGER REFERENCES warehouse_keepers(id),
  received_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Ручные удаления и корректировки складских строк администратором.
-- Название и фасовка сохраняются снимком, поэтому журнал остаётся понятным,
-- даже если сам товар позднее удалят из каталога.
CREATE TABLE IF NOT EXISTS warehouse_stock_adjustments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  city_id       TEXT NOT NULL,
  variant_id    INTEGER NOT NULL,
  product_name  TEXT NOT NULL,
  weight        TEXT NOT NULL,
  old_qty       INTEGER NOT NULL,
  new_qty       INTEGER,
  action        TEXT NOT NULL,
  reason        TEXT,
  admin_id      INTEGER,
  admin_login   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ── ПЕРЕМЕЩЕНИЕ ТОВАРА НА ТОЧКУ (без кладовщика) ───────────────────
-- После фактического размещения товара менеджер проводит перемещение.
-- Новые записи создаются, проводятся и журналируются в одной транзакции.
-- Статус pending сохраняется только для совместимости со старой историей.
CREATE TABLE IF NOT EXISTS stock_movements (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id     INTEGER NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
  point_id       TEXT NOT NULL REFERENCES points(id),
  city_id        TEXT NOT NULL REFERENCES cities(id),
  status         TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'approved' | 'rejected'
  comment        TEXT,                              -- комментарий менеджера к отчёту (необязательно)
  reject_reason  TEXT,                              -- почему администратор отклонил (если отклонил)
  reported_at    TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at    TEXT,
  reviewed_by    TEXT                               -- логин менеджера, проведшего перенос, либо администратора старой заявки
);

CREATE TABLE IF NOT EXISTS stock_movement_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  movement_id   INTEGER NOT NULL REFERENCES stock_movements(id) ON DELETE CASCADE,
  variant_id    INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  qty           INTEGER NOT NULL
);

-- ── (устарело, оставлено для истории уже выданных заявок) ──────────
-- Раньше выдачей со склада занимался кладовщик — роль убрана, новые
-- перемещения товара идут через stock_movements выше. Таблицы ниже больше
-- не используются в новых операциях, но старые записи не удаляем.
CREATE TABLE IF NOT EXISTS restock_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id   INTEGER REFERENCES managers(id) ON DELETE CASCADE,  -- кто физически развезёт (может быть выведен из точки)
  point_id        TEXT REFERENCES points(id),   -- если заявка от конкретного грумера — про его точку
  initiated_by    TEXT NOT NULL DEFAULT 'manager',  -- 'manager' | 'partner'
  status          TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'fulfilled' | 'cancelled'
  fulfilled_by    INTEGER REFERENCES warehouse_keepers(id),  -- какой кладовщик выдал
  requested_at    TEXT NOT NULL DEFAULT (datetime('now')),
  fulfilled_at    TEXT
);

CREATE TABLE IF NOT EXISTS restock_request_items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id      INTEGER NOT NULL REFERENCES restock_requests(id) ON DELETE CASCADE,
  variant_id      INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  qty_requested   INTEGER NOT NULL,
  qty_allocated   INTEGER NOT NULL DEFAULT 0   -- сколько реально выдал склад (может быть меньше запроса)
);

CREATE TABLE IF NOT EXISTS restock_deliveries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    INTEGER NOT NULL REFERENCES restock_requests(id) ON DELETE CASCADE,
  point_id      TEXT NOT NULL REFERENCES points(id),
  variant_id    INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  qty           INTEGER NOT NULL,
  delivered_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Existing historic warehouse rows remain untouched; indexes support the
-- active movement list and older restock/delivery history at any scale.
CREATE INDEX IF NOT EXISTS idx_stock_movement_items_movement
  ON stock_movement_items(movement_id, id);
CREATE INDEX IF NOT EXISTS idx_restock_request_items_request
  ON restock_request_items(request_id, id);
CREATE INDEX IF NOT EXISTS idx_restock_deliveries_request
  ON restock_deliveries(request_id, id);
CREATE INDEX IF NOT EXISTS idx_restock_requests_manager
  ON restock_requests(manager_id, id DESC);

-- ── КЛИЕНТЫ ────────────────────────────────────────────────────────
-- Фиксация клиентов по телефону — заменяет старую систему промокодов
-- "-20% на первый заказ" (та проверялась через localStorage в браузере
-- и слетала при смене устройства). Теперь первый заказ определяется
-- надёжно на сервере: если такого телефона раньше не было — скидка.
-- ── НОВОСТИ / ОБНОВЛЕНИЯ ───────────────────────────────────────────
-- Публикуются из админки, показываются в кабинетах грумеров и/или
-- менеджеров в зависимости от target_role.
CREATE TABLE IF NOT EXISTS news (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  body        TEXT,
  target_role TEXT NOT NULL DEFAULT 'all',  -- 'all'|'partner'|'manager' (кабинеты) | 'public' (сайт)
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ── ПРОЗВОН ГРУМЕРСКИХ САЛОНОВ (привлечение новых партнёров) ────────
-- Один лид = одно заведение (груминг-салон/ветклиника/кинолог/зоогостиница),
-- с которым ведутся переговоры о размещении стойки. История звонков и
-- договорённостей хранится отдельно (partner_lead_notes), а сама карточка
-- лида — только текущее состояние (статус, следующий контакт, ответственный).
CREATE TABLE IF NOT EXISTS partner_leads (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  salon_name          TEXT NOT NULL,
  category            TEXT,                        -- 'groomer'|'vet'|'training_center'|'kennel'|'hotel'|'other'
  city_id             TEXT,
  address             TEXT,
  contact_name        TEXT,
  phone               TEXT,
  status              TEXT NOT NULL DEFAULT 'to_call',
  -- 'to_call'|'no_answer'|'meeting_scheduled'|'meeting_held'|'signed'|'declined'
  next_contact_date   TEXT,                          -- YYYY-MM-DD, когда перезвонить/напомнить
  assigned_manager_id INTEGER REFERENCES managers(id),
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS partner_lead_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id     INTEGER NOT NULL REFERENCES partner_leads(id) ON DELETE CASCADE,
  author      TEXT NOT NULL,                        -- 'Администратор' или имя менеджера
  note        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ── ПРОВЕРКА ВНЕШНИХ ОРГАНИЗАЦИЙ НА КАРТЕ ───────────────────────
-- Кандидаты из отдельного XLSX-реестра не записываются в CRM partner_leads.
-- Здесь хранится только результат проверки: скрыто/восстановлено и кем.
-- Данные переживают перезапуск приложения в постоянной SQLite на /data.
CREATE TABLE IF NOT EXISTS partner_map_candidate_reviews (
  candidate_id    INTEGER PRIMARY KEY CHECK(candidate_id > 0),
  hidden          INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
  reason          TEXT,                              -- not_grooming|duplicate|closed|not_suitable|other
  note            TEXT,
  reviewed_by_role TEXT NOT NULL CHECK(reviewed_by_role IN ('admin','manager')),
  reviewed_by_id   INTEGER NOT NULL,
  reviewed_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS partner_map_candidate_review_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id    INTEGER NOT NULL,
  action          TEXT NOT NULL CHECK(action IN ('hide','restore')),
  reason          TEXT,
  note            TEXT,
  actor_role      TEXT NOT NULL CHECK(actor_role IN ('admin','manager')),
  actor_id        INTEGER NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_partner_map_candidate_review_log
  ON partner_map_candidate_review_log(candidate_id, id DESC);

-- ── ПЛАН ЗАПУСКА ПРОЕКТА ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS launch_tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  category    TEXT NOT NULL,
  title       TEXT NOT NULL,
  note        TEXT,
  done        INTEGER NOT NULL DEFAULT 0,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

-- ── ВОССТАНОВЛЕНИЕ ПАРОЛЯ АДМИНА ───────────────────────────────────
-- Только для роли admin — у неё нет "начальника" в системе, который мог бы
-- сбросить пароль вручную (в отличие от партнёров/менеджеров/кладовщиков,
-- которым пароль сбрасывает сам админ). Токен уходит на почту одноразово.
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token       TEXT UNIQUE NOT NULL,
  admin_id    INTEGER NOT NULL REFERENCES admins(id),
  expires_at  TEXT NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Отдельная таблица (не переиспользуем password_reset_tokens выше) — там
-- admin_id NOT NULL, а трогать существующее ограничение на боевой таблице
-- рискованно. Восстановление пароля клиента — по почте, без SMS: письмо
-- со ссылкой уходит на email, указанный в профиле клиента.
CREATE TABLE IF NOT EXISTS customer_password_reset_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token       TEXT UNIQUE NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  expires_at  TEXT NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ── SMS-ВХОД В ЛИЧНЫЙ КАБИНЕТ КЛИЕНТА ──────────────────────────────
-- Второй способ входа в кабинет наряду с паролем — код из SMS, короткоживущий.
-- ── ВХОД В ЛИЧНЫЙ КАБИНЕТ ЧЕРЕЗ TELEGRAM ───────────────────────────
-- Бот не может написать клиенту первым — только после того, как клиент сам
-- откроет диалог по ссылке-приглашению с этим токеном (нажмёт /start).
CREATE TABLE IF NOT EXISTS telegram_login_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token       TEXT UNIQUE NOT NULL,
  phone       TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'customer', -- 'customer' | 'partner' | 'manager' | 'owner' | 'admin'
  account_id  INTEGER,                         -- для привязки из уже открытого кабинета
  chat_id     TEXT,
  verified    INTEGER NOT NULL DEFAULT 0,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ── ВХОД В ЛИЧНЫЙ КАБИНЕТ ЧЕРЕЗ MAX ────────────────────────────────
-- То же самое, что и для Telegram, но для мессенджера MAX.
CREATE TABLE IF NOT EXISTS max_login_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token       TEXT UNIQUE NOT NULL,
  phone       TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'customer',
  account_id  INTEGER,
  chat_id     TEXT,
  verified    INTEGER NOT NULL DEFAULT 0,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  phone           TEXT UNIQUE NOT NULL,
  name            TEXT,
  lname           TEXT,
  email           TEXT,
  password_hash   TEXT,  -- задаётся клиентом самостоятельно для личного кабинета, изначально NULL
  pet_name        TEXT,  -- кличка питомца — для персонализации и поздравления с ДР
  pet_birthday    TEXT,  -- дата рождения питомца, 'YYYY-MM-DD' (используется только месяц/день — для скидки 15% в этот день ежегодно)
  pet_breed       TEXT,  -- порода — для будущей персонализации рекомендаций (например, для коробки-подписки)
  pet_size        TEXT,  -- 'small' | 'medium' | 'large' — размер, влияет на подходящий размер лакомств/жевательных
  pet_notes       TEXT,  -- особенности: аллергии, предпочтения, на что реагирует плохо
  first_order_at  TEXT,
  last_order_at   TEXT,  -- дата последнего заказа — по ней определяем "давно не заказывал" для win-back
  telegram_chat_id TEXT, -- заполняется при первом входе через Telegram — нужен, чтобы написать клиенту самим (win-back и т.п.)
  winback_sent_at TEXT,  -- когда в последний раз отправили win-back-сообщение — не шлём повторно бесконечно
  orders_count    INTEGER NOT NULL DEFAULT 0,
  total_spent     INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Аудит удаления тестовых клиентов администратором. Сам клиент удаляется,
-- поэтому сохраняем достаточный текстовый снимок, чтобы позже было понятно,
-- кто, когда и какую запись убрал из базы.
CREATE TABLE IF NOT EXISTS customer_deletion_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id    INTEGER NOT NULL,
  phone          TEXT NOT NULL,
  full_name      TEXT,
  orders_count   INTEGER NOT NULL DEFAULT 0,
  total_spent    INTEGER NOT NULL DEFAULT 0,
  bones_balance  INTEGER NOT NULL DEFAULT 0,
  reason         TEXT,
  admin_id       INTEGER,
  admin_login    TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Операционные действия менеджеров. Храним снимок ФИО/логина и название
-- объекта, чтобы журнал оставался понятным после изменения или удаления
-- соответствующего аккаунта, точки или партнёра.
CREATE TABLE IF NOT EXISTS manager_action_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  manager_id     INTEGER NOT NULL,
  manager_name   TEXT,
  manager_login  TEXT,
  action         TEXT NOT NULL,
  target_type    TEXT,
  target_id      TEXT,
  target_name    TEXT,
  details        TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Финансово значимые исправления атрибуции уже оплаченных заказов.
-- Храним оба состояния и снимок администратора: это позволяет понять,
-- кто и когда переназначил комиссию, даже если партнёра позже переименуют.
CREATE TABLE IF NOT EXISTS order_partner_change_log (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id           INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  order_code         TEXT NOT NULL,
  old_partner_id     INTEGER,
  old_partner_name   TEXT,
  old_commission_rate REAL,
  new_partner_id     INTEGER,
  new_partner_name   TEXT,
  new_commission_rate REAL NOT NULL,
  admin_id           INTEGER,
  admin_login        TEXT,
  reason             TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS site_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,  -- JSON
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_code       TEXT UNIQUE NOT NULL,   -- 'TG-...'
  display_number   TEXT,                   -- 'ХМ-00127' for new orders; legacy remains NULL
  customer_name    TEXT NOT NULL,
  customer_lname   TEXT,
  customer_phone   TEXT NOT NULL,
  customer_email   TEXT,
  pickup_point     TEXT NOT NULL,          -- человекочитаемый текст для Telegram/чека
  point_id         TEXT,                   -- id любой реальной точки, либо NULL (для "другой точки")
  partner_id       INTEGER REFERENCES partners(id),  -- если на точке несколько грумеров — кого выбрал клиент
  partner_name     TEXT,                   -- имя выбранного грумера, зафиксированное на момент заказа
  comment          TEXT,
  subtotal         INTEGER NOT NULL,
  discount         INTEGER NOT NULL DEFAULT 0,
  total            INTEGER NOT NULL,
  promo_code       TEXT,
  payment_method   TEXT NOT NULL,        -- 'card' | 'bank_card' | 'sbp' | 'yookassa'
  needs_delivery   INTEGER NOT NULL DEFAULT 0,
  fulfillment_type TEXT NOT NULL DEFAULT 'pickup',  -- 'pickup' | 'home_delivery'
  delivery_address TEXT,                 -- адрес для 'home_delivery' (доставка курьером/своими силами)
  delivery_fee     INTEGER NOT NULL DEFAULT 0,       -- стоимость доставки, уже включена в total
  has_custom_item  INTEGER NOT NULL DEFAULT 0,
  commission_rate  REAL,                 -- ставка партнёра, зафиксированная НА МОМЕНТ этого заказа. NULL у старых заказов — тогда используется текущая ставка партнёра как раньше.
  is_partner_self_order INTEGER NOT NULL DEFAULT 0, -- самозаказ грумера: комиссия по тарифу, косточки отключены
  status           TEXT NOT NULL DEFAULT 'pending', -- 'pending'|'paid'|'failed'|'cancelled'
  yookassa_payment_id TEXT,
  reservation_status TEXT NOT NULL DEFAULT 'none', -- 'none'|'active'|'consumed'|'released'
  reservation_expires_at TEXT,
  inventory_source_type TEXT,                    -- 'point' | 'warehouse'
  inventory_source_id TEXT,                      -- point_id либо city_id
  payment_return_url TEXT,                         -- exact URL for safe provider retries
  refund_status    TEXT NOT NULL DEFAULT 'none',  -- 'none' | 'refunded'
  refunded_amount  INTEGER,
  refund_reason    TEXT,
  refunded_at      TEXT,
  yookassa_refund_id TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  variant_id  INTEGER REFERENCES product_variants(id),
  name        TEXT NOT NULL,
  weight      TEXT NOT NULL,
  price       INTEGER NOT NULL,
  qty         INTEGER NOT NULL,
  is_custom   INTEGER NOT NULL DEFAULT 0
);

-- Оперативные уведомления о проблемах с оплатой. Один заказ получает не
-- больше одного предупреждения каждого типа, в том числе после рестарта.
CREATE TABLE IF NOT EXISTS unpaid_order_alert_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  alert_type  TEXT NOT NULL, -- pending | failed
  reason      TEXT,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed | skipped
  error       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at     TEXT,
  UNIQUE(order_id, alert_type)
);

CREATE INDEX IF NOT EXISTS idx_unpaid_order_alert_status
  ON unpaid_order_alert_log(status, created_at);

-- Реестр фактически выплаченных комиссий грумерам. Отдельная таблица
-- partner_payout_items связывает выплату с конкретными заказами и не даёт
-- повторно включить один и тот же заказ в следующую выплату.
CREATE TABLE IF NOT EXISTS partner_payouts (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_id           INTEGER REFERENCES partners(id) ON DELETE SET NULL,
  partner_name         TEXT NOT NULL,
  partner_code         TEXT,
  manager_id           INTEGER REFERENCES managers(id) ON DELETE SET NULL,
  manager_name         TEXT,
  amount               INTEGER NOT NULL,
  orders_count         INTEGER NOT NULL DEFAULT 0,
  paid_by_admin_id     INTEGER,
  paid_by_admin_login  TEXT,
  paid_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS partner_payout_items (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  payout_id          INTEGER NOT NULL REFERENCES partner_payouts(id) ON DELETE CASCADE,
  order_id           INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  order_code         TEXT NOT NULL,
  commission_amount  INTEGER NOT NULL,
  UNIQUE(order_id)
);

-- Журнал автоматических напоминаний о выплате. Уникальность не позволяет
-- повторно отправить одно и то же сообщение после рестарта приложения.
CREATE TABLE IF NOT EXISTS payout_reminder_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_role TEXT NOT NULL, -- 'partner' | 'owner' | роли выплат менеджеру
  recipient_id   INTEGER NOT NULL,
  payout_date    TEXT NOT NULL, -- YYYY-MM-DD по часовому поясу Красноярска
  channel        TEXT NOT NULL, -- 'telegram' | 'max'
  amount         INTEGER NOT NULL DEFAULT 0,
  orders_count   INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed
  error          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at        TEXT,
  UNIQUE(recipient_role, recipient_id, payout_date, channel)
);

-- Журнал уведомлений о фактически выполненных выплатах. Запись привязана
-- к выплате, поэтому повторный запрос не сможет продублировать сообщение.
CREATE TABLE IF NOT EXISTS payout_notification_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_role TEXT NOT NULL, -- 'partner' | 'owner'
  recipient_id   INTEGER NOT NULL,
  payout_id      INTEGER NOT NULL,
  channel        TEXT NOT NULL, -- 'telegram' | 'max'
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed
  error          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at        TEXT,
  UNIQUE(recipient_role, payout_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_partner_payouts_partner
  ON partner_payouts(partner_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_payouts_manager
  ON partner_payouts(manager_id, paid_at DESC);

-- Реестр выплат владельцам салонов. Как и у грумеров, каждая выплата
-- связывается с конкретными оплаченными заказами: один заказ нельзя включить
-- во вторую выплату, а история остаётся даже после удаления заказа/аккаунта.
CREATE TABLE IF NOT EXISTS owner_payouts (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id             INTEGER REFERENCES salon_owners(id) ON DELETE SET NULL,
  owner_name           TEXT NOT NULL,
  owner_code           TEXT,
  point_id             TEXT REFERENCES points(id) ON DELETE SET NULL,
  point_name           TEXT,
  amount               INTEGER NOT NULL,
  orders_count         INTEGER NOT NULL DEFAULT 0,
  paid_by_admin_id     INTEGER,
  paid_by_admin_login  TEXT,
  paid_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS owner_payout_items (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  payout_id          INTEGER NOT NULL REFERENCES owner_payouts(id) ON DELETE CASCADE,
  order_id           INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  order_code         TEXT NOT NULL,
  commission_amount  INTEGER NOT NULL,
  UNIQUE(order_id)
);

CREATE INDEX IF NOT EXISTS idx_owner_payouts_owner
  ON owner_payouts(owner_id, paid_at DESC);

-- ── КОСТОЧКИ (внутренняя валюта «Тайги») ────────────────────────────
-- Полная история начислений/списаний — источник истины. Текущий баланс
-- дублируется в customers.bones_balance для быстрого чтения (обновляется
-- атомарно вместе с каждой вставкой сюда, см. server/bones.js).
CREATE TABLE IF NOT EXISTS bone_transactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id   INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount        INTEGER NOT NULL,   -- положительное — начисление, отрицательное — списание
  type          TEXT NOT NULL,      -- 'referral' | 'gift' | 'reserve' | 'spend' | 'release' | 'refund'
  description   TEXT,
  order_id      INTEGER REFERENCES orders(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Payment-time lookups touch only current reserves, not historic ledger rows.
CREATE INDEX IF NOT EXISTS idx_bone_transactions_active_reserve
  ON bone_transactions(order_id,id DESC) WHERE type='reserve';
-- Support latest-first customer histories and customer FK lookups.
CREATE INDEX IF NOT EXISTS idx_bone_transactions_customer_latest
  ON bone_transactions(customer_id,id DESC);
`);

// ── МИГРАЦИИ ───────────────────────────────────────────────────────
// CREATE TABLE IF NOT EXISTS не меняет уже существующую таблицу — если база
// была создана раньше, чем добавили новую колонку, её нужно добавить отдельно
// через ALTER TABLE, не теряя уже накопленные данные (реальные заказы и т.п.).
// During a single startup, the same core tables are checked 151 times for
// missing columns. Cache the initial PRAGMA once per table (23 tables). All
// ensureColumn() calls below share the same connection and only ADD columns;
// update this cache after each successful ALTER. Do not persist it across boots.
// A completed data repair is marked in the SAME SQLite transaction as its
// changes. On crashes it rolls back and safely retries on the next startup.
function runStartupBackfillOnce(key, repair) {
  const exists = db.prepare('SELECT 1 FROM site_settings WHERE key=?');
  if (exists.get(key)) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (exists.get(key)) { db.exec('COMMIT'); return false; }
    repair();
    db.prepare("INSERT INTO site_settings(key,value) VALUES(?,'1')").run(key);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
}
const startupColumnCache = new Map();
function ensureColumn(table, column, definition) {
  let columns = startupColumnCache.get(table);
  if (!columns) {
    columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    startupColumnCache.set(table, columns);
  }
  if (!columns.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    columns.add(column);
    console.log(`Миграция: добавлена колонка ${table}.${column}`);
  }
}

// Separate interaction history for UNAPPROVED external map candidates.
// The original registry (114 rows) and the working CRM remain untouched.
ensureColumn('partner_map_candidate_reviews', 'contact_status', 'TEXT');
ensureColumn('partner_map_candidate_reviews', 'contact_channel', 'TEXT');
ensureColumn('partner_map_candidate_reviews', 'contact_note', 'TEXT');
ensureColumn('partner_map_candidate_reviews', 'next_contact_date', 'TEXT');
ensureColumn('partner_map_candidate_reviews', 'contact_updated_at', 'TEXT');
ensureColumn('partner_map_candidate_reviews', 'contact_updated_by_role', 'TEXT');
ensureColumn('partner_map_candidate_reviews', 'contact_updated_by_id', 'INTEGER');
db.exec(`
CREATE TABLE IF NOT EXISTS partner_map_candidate_contact_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id INTEGER NOT NULL,
  contact_status TEXT NOT NULL,
  contact_channel TEXT,
  next_contact_date TEXT,
  note TEXT,
  actor_role TEXT NOT NULL,
  actor_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_partner_map_candidate_contact_log
ON partner_map_candidate_contact_log(candidate_id, id DESC);
`);

// Архивация вместо физического удаления товара: сохраняем историю и остатки.
// archived_prev_active восстанавливает исходную видимость на сайте после возврата.
ensureColumn('products', 'archived_at', 'TEXT');
ensureColumn('products', 'archived_prev_active', 'INTEGER');
db.exec(`
CREATE TABLE IF NOT EXISTS qr_funnel_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 point_id TEXT NOT NULL,
 product_id INTEGER NOT NULL,
 event_type TEXT NOT NULL CHECK(event_type IN ('open','checkout','payment_created')),
 visit_id TEXT NOT NULL,
 order_code TEXT,
 created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_qr_funnel_point_date ON qr_funnel_events(point_id,created_at);
CREATE INDEX IF NOT EXISTS idx_qr_funnel_event ON qr_funnel_events(event_type,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_qr_funnel_dedup ON qr_funnel_events(visit_id,point_id,product_id,event_type);
-- All-point reports use a time range. Paid-order attribution must not scan
-- unrelated QR events per order. The latter index contains payment events only.
CREATE INDEX IF NOT EXISTS idx_qr_funnel_created_point ON qr_funnel_events(created_at,point_id);
CREATE INDEX IF NOT EXISTS idx_qr_funnel_payment_order_point_date
  ON qr_funnel_events(order_code,point_id,created_at) WHERE event_type='payment_created';
`);
// Сканирования QR бесплатных пробников хранятся независимо от воронки покупок.
db.exec(`
CREATE TABLE IF NOT EXISTS sample_qr_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  point_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sample_qr_scans_point_date
  ON sample_qr_scans(point_id, created_at);
`);
// Гостевые отзывы не требуют клиентского аккаунта и не меняют историю
// product_reviews (там строгое ограничение customer_id).
db.exec(`
CREATE TABLE IF NOT EXISTS guest_product_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  text TEXT NOT NULL,
  visitor_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_guest_product_reviews_product ON guest_product_reviews(product_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_guest_product_reviews_rate ON guest_product_reviews(visitor_hash, created_at DESC);
`);
// Customer photos for reviews: file names only; originals live in persistent /data.
ensureColumn('product_reviews', 'photos_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('guest_product_reviews', 'photos_json', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('points', 'manager_id', 'INTEGER REFERENCES managers(id)');
ensureColumn('points', 'is_hub', 'INTEGER NOT NULL DEFAULT 0');
// One-time, non-destructive repair. Preserve all linked orders, stock,
// accounts and historical payments. Never infer a demo from a point's name.
runStartupBackfillOnce('archive_legacy_demo_points_v1', () => {
  const result = require('./legacy-demo-points').archiveLegacyDemoPoints(db);
  if (result.total > 0) console.log('[legacy-demo-points] archived=' + result.archived + ' retained=' + result.total);
});
ensureColumn('partners', 'point_id', 'TEXT REFERENCES points(id)');
// Referral-only partners are independent network advocates: no point,
// equipment, stock, sale commission or groomer loyalty privileges.
ensureColumn('partners', 'partner_type', "TEXT NOT NULL DEFAULT 'groomer' CHECK(partner_type IN ('groomer','referrer'))");
ensureColumn('manager_points', 'point_id', 'TEXT REFERENCES points(id)');
ensureColumn('manager_points', 'commission_rate', 'REAL NOT NULL DEFAULT 0.07');
// Раньше было два тарифа (3% без сопровождения, 5% с полным сопровождением) —
// оставляем только 5% с полным сопровождением, поднимаем старые точки на 3%.
runStartupBackfillOnce('manager_legacy_3pct_to_5pct_v1', () => {
  db.exec("UPDATE manager_points SET commission_rate = 0.05 WHERE commission_rate = 0.03");
});

// Переход на ступенчатое вознаграждение менеджеров: первые 5 привлечённых
// точек каждого менеджера — 10% навсегда, точки начиная с 6-й — 7%.
// Пересчитываем ОДИН раз задним числом все уже существующие точки (порядок
// определяем по id — он совпадает с порядком добавления). Флаг в
// site_settings не даёт запускать это повторно при каждом рестарте —
// иначе это затирало бы ручные корректировки ставки, если админ когда-то
// поменяет её для конкретной точки вручную.
if (!db.prepare("SELECT value FROM site_settings WHERE key = 'manager_tiered_commission_migrated'").get()) {
  const managerIds = db.prepare('SELECT DISTINCT manager_id FROM manager_points').all().map((r) => r.manager_id);
  const setRate = db.prepare('UPDATE manager_points SET commission_rate = ? WHERE id = ?');
  for (const managerId of managerIds) {
    const points = db.prepare('SELECT id FROM manager_points WHERE manager_id = ? ORDER BY id ASC').all(managerId);
    points.forEach((p, idx) => {
      setRate.run(idx < 5 ? 0.10 : 0.07, p.id);
    });
  }
  db.prepare(`
    INSERT INTO site_settings (key, value, updated_at) VALUES ('manager_tiered_commission_migrated', '1', datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run();
}

// Отменили ступенчатую систему — вознаграждение менеджера теперь ВСЕГДА 7%,
// независимо от числа привлечённых точек. Проставляем это задним числом всем
// уже существующим точкам ОДИН раз (флаг в site_settings не даёт запускать
// повторно при каждом рестарте).
if (!db.prepare("SELECT value FROM site_settings WHERE key = 'manager_flat_7pct_migrated'").get()) {
  db.exec('UPDATE manager_points SET commission_rate = 0.07');
  db.prepare(`
    INSERT INTO site_settings (key, value, updated_at) VALUES ('manager_flat_7pct_migrated', '1', datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run();
}

// Скидку на «Товар дня» решили снизить с 20% до 10%. Настройки скидок
// хранятся одной JSON-строкой (site_settings.key='discounts') — если админ
// уже хоть раз сохранял её через панель, там могло остаться старое 20%,
// которое новый DEFAULT в settings.js сам по себе не перекроет. Правим
// один раз, только если там ещё "родные" 20% (не трогаем, если админ уже
// вручную поставил своё значение).
{
  const row = db.prepare("SELECT value FROM site_settings WHERE key = 'discounts'").get();
  if (row) {
    try {
      const stored = JSON.parse(row.value);
      if (stored.product_of_day_percent === 20) {
        stored.product_of_day_percent = 10;
        db.prepare("UPDATE site_settings SET value = ?, updated_at = datetime('now') WHERE key = 'discounts'").run(JSON.stringify(stored));
      }
    } catch (e) { /* повреждённый JSON — не трогаем, вернутся дефолты */ }
  }
}
ensureColumn('restock_requests', 'point_id', 'TEXT REFERENCES points(id)');
ensureColumn('restock_requests', 'initiated_by', "TEXT NOT NULL DEFAULT 'manager'");

ensureColumn('restock_requests', 'fulfilled_by', 'INTEGER REFERENCES warehouse_keepers(id)');

// Разовая полная замена каталога — по просьбе владельца бизнеса, реальный
// ассортимент лакомств заменён на новый список. DELETE FROM products
// каскадно чистит product_variants (варианты веса/цены) и stock (остатки
// по точкам) — обе объявлены с ON DELETE CASCADE. order_items НЕ трогает:
// там название/цена хранятся как текстовый снимок на момент заказа, без
// связи с products, поэтому история старых заказов не пострадает. Новый
// ассортимент добавляет seed.js ниже по обычной схеме INSERT OR IGNORE.
//
// Вся миграция обёрнута в try/catch: раньше ошибка здесь (как эта самая
// FOREIGN KEY constraint failed) валила весь процесс на старте, кладя
// сайт целиком. Теперь миграция может провалиться без вреда — залогируется
// и просто не выставит флаг (значит попробует снова при следующем рестарте),
// но сервер в любом случае поднимется и сайт будет работать.
if (!db.prepare("SELECT value FROM site_settings WHERE key = 'products_catalog_reset_2026_08'").get()) {
  try {
    // Три таблицы склада тоже ссылаются на product_variants БЕЗ CASCADE
    // (приёмки от поставщика, заявки и доставки на пополнение точек) —
    // это операционные логи склада, а не история заказов клиентов (в
    // отличие от order_items, у которых название/цена — текстовый снимок
    // без связи с products). При полной замене каталога эти записи всё
    // равно больше не на что ссылаться осмысленно — чистим, чтобы миграция
    // не упёрлась в то же ограничение на следующем шаге.
    db.prepare('DELETE FROM warehouse_receipts').run();
    db.prepare('DELETE FROM restock_request_items').run();
    db.prepare('DELETE FROM restock_deliveries').run();
    const { changes } = db.prepare('DELETE FROM products').run();
    if (changes > 0) {
      console.log('Каталог товаров очищен (' + changes + ' товар(ов) удалено) — новый ассортимент добавит seed.js.');
    }
    db.prepare(`
      INSERT INTO site_settings (key, value, updated_at) VALUES ('products_catalog_reset_2026_08', '1', datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run();
  } catch (e) {
    console.error('[миграция products_catalog_reset_2026_08] Не удалось очистить каталог — сервер продолжит запуск как обычно, миграция попробует снова при следующем рестарте. Причина:', e.message);
  }
}
ensureColumn('orders', 'point_id', 'TEXT');
ensureColumn('orders', 'customer_email', 'TEXT');
ensureColumn('customers', 'email', 'TEXT');
ensureColumn('customers', 'password_hash', 'TEXT');
ensureColumn('customers', 'pet_name', 'TEXT');
ensureColumn('customers', 'pet_birthday', 'TEXT');
ensureColumn('customers', 'pet_breed', 'TEXT');
ensureColumn('customers', 'pet_size', 'TEXT');
ensureColumn('customers', 'pet_notes', 'TEXT');
// Программа "Приведи друга" — свой код клиента + кто его привёл (если был приведён).
ensureColumn('customers', 'referral_code', 'TEXT');
ensureColumn('customers', 'referred_by_customer_id', 'INTEGER');
ensureColumn('customers', 'last_order_at', 'TEXT');
ensureColumn('customers', 'telegram_chat_id', 'TEXT');
ensureColumn('customers', 'max_chat_id', 'TEXT');
ensureColumn('customers', 'winback_sent_at', 'TEXT');
ensureColumn('admins', 'full_name', 'TEXT');
ensureColumn('admins', 'role', "TEXT NOT NULL DEFAULT 'admin'");
ensureColumn('admins', 'active', 'INTEGER NOT NULL DEFAULT 1');
// Phone is assigned ONLY by an active super-admin; stored in one canonical format.
ensureColumn('admins', 'phone', 'TEXT');
// A verified personal MAX identity, never supplied by a user message.
ensureColumn('admins', 'max_chat_id', 'TEXT');
// Revokes Mini App sessions immediately on changes to this account's access.
ensureColumn('admins', 'miniapp_auth_version', 'INTEGER NOT NULL DEFAULT 0');
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_admins_phone_unique ON admins(phone) WHERE phone IS NOT NULL AND phone <> ''");
ensureColumn('admins', 'created_at', 'TEXT');
db.exec("UPDATE admins SET created_at = datetime('now') WHERE created_at IS NULL");

// Если на уже существующей базе ещё нет ни одного супер-админа (например,
// сразу после этого обновления) — назначаем супер-админом самого первого
// созданного администратора, чтобы не остаться совсем без возможности
// управлять остальными.
const hasSuperAdmin = db.prepare("SELECT id FROM admins WHERE role = 'super'").get();
if (!hasSuperAdmin) {
  const firstAdmin = db.prepare('SELECT id FROM admins ORDER BY id ASC LIMIT 1').get();
  if (firstAdmin) {
    db.prepare("UPDATE admins SET role = 'super' WHERE id = ?").run(firstAdmin.id);
    console.log('Миграция: администратор #' + firstAdmin.id + ' назначен супер-админом (первый на базе)');
  }
}
ensureColumn('product_variants', 'active', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('products', 'pet_suitability', 'TEXT');
ensureColumn('products', 'purpose', 'TEXT');
ensureColumn('products', 'restrictions', 'TEXT');
ensureColumn('points', 'lat', 'REAL');
ensureColumn('points', 'lng', 'REAL');

// Координаты двух действующих минимаркетов сверены по карточкам и маршрутам
// 2ГИС. Заполняем только пустые значения: если администратор позднее вручную
// уточнит положение входа, его координаты при следующем запуске не затрутся.
db.prepare(`
  UPDATE points SET lat = ?, lng = ?
  WHERE id = ? AND (lat IS NULL OR lng IS NULL)
`).run(56.024484, 92.819061, 'sir-barsik');
db.prepare(`
  UPDATE points SET lat = ?, lng = ?
  WHERE id = ? AND (lat IS NULL OR lng IS NULL)
`).run(55.994955, 92.931145, 'zveryuga');
ensureColumn('orders', 'refund_status', "TEXT NOT NULL DEFAULT 'none'");
ensureColumn('orders', 'refunded_amount', 'INTEGER');
ensureColumn('orders', 'refund_reason', 'TEXT');
ensureColumn('orders', 'refunded_at', 'TEXT');
ensureColumn('orders', 'yookassa_refund_id', 'TEXT');
ensureColumn('orders', 'partner_id', 'INTEGER');
ensureColumn('orders', 'partner_name', 'TEXT');
// Для уже существующих заказов сохраняем текущее имя связанного грумера.
// В дальнейшем заказ использует снимок имени и не зависит от изменений профиля.
runStartupBackfillOnce('orders_legacy_partner_name_v1', () => {
  db.exec(`
    UPDATE orders
    SET partner_name = (SELECT full_name FROM partners WHERE partners.id = orders.partner_id)
    WHERE partner_name IS NULL AND partner_id IS NOT NULL
  `);
});
ensureColumn('orders', 'fulfillment_type', "TEXT NOT NULL DEFAULT 'pickup'");
ensureColumn('order_items', 'variant_id', 'INTEGER REFERENCES product_variants(id)');
// Physically confirmed missing units are not available for resale before payment.
ensureColumn('order_items', 'physical_stock_added_qty', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'delivery_address', 'TEXT');
ensureColumn('orders', 'delivery_fee', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'referral_code', 'TEXT');
// Для каждого нового грумера — собственный код на первую покупку (HV20-G-001).
// Старые выданные коды (HVOST20-001 и т.д.) и коды салонов сохраняем.
// Код грумера отличается от реферального GR-001 и от кода салона HV20-001.
// Ранее зарегистрированным грумерам без кода заполним его безопасной миграцией.
ensureColumn('partners', 'first_purchase_promo_code', 'TEXT');
ensureColumn('points', 'first_purchase_promo_code', 'TEXT');
// The previous boot path unconditionally DROP/CREATEd both promo triggers.
// That performs schema writes on the slow persistent /data volume on EVERY
// process restart. Repair older trigger definitions only when necessary.
const partnerPromoTriggerSql=db.prepare(
  "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_partner_first_purchase_promo_insert'"
).get()?.sql||'';
if(partnerPromoTriggerSql &&
   !partnerPromoTriggerSql.includes("NEW.partner_type = 'groomer'")) {
  db.exec('DROP TRIGGER IF EXISTS trg_partner_first_purchase_promo_insert');
}
const pointPromoTriggerSql=db.prepare(
  "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_point_first_purchase_promo_insert'"
).get()?.sql||'';
if(pointPromoTriggerSql &&
   !pointPromoTriggerSql.includes('first_purchase_point_promo_numbers')) {
  db.exec('DROP TRIGGER IF EXISTS trg_point_first_purchase_promo_insert');
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_partners_first_purchase_promo
    ON partners(first_purchase_promo_code);

  -- Промокод появляется в той же транзакции, что и новая запись грумера:
  -- включая регистрацию из кабинета менеджера и прямые служебные INSERT.
  -- Генерация от первичного ключа гарантирует разные коды даже при
  -- одновременной регистрации нескольких грумеров на одной точке.
  CREATE TRIGGER IF NOT EXISTS trg_partner_first_purchase_promo_insert
  AFTER INSERT ON partners
  WHEN NEW.partner_type = 'groomer' AND
       (NEW.first_purchase_promo_code IS NULL OR TRIM(NEW.first_purchase_promo_code) = '')
  BEGIN
    UPDATE partners
    SET first_purchase_promo_code = printf('HV20-G-%03d', NEW.id)
    WHERE id = NEW.id;
  END;

  -- Идемпотентная миграция: не меняем уже выданные индивидуальные коды.
  UPDATE partners
  SET first_purchase_promo_code = printf('HV20-G-%03d', id)
  WHERE partner_type = 'groomer' AND
    (first_purchase_promo_code IS NULL OR TRIM(first_purchase_promo_code) = '');

  CREATE TABLE IF NOT EXISTS first_purchase_point_promo_numbers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    point_id TEXT NOT NULL UNIQUE REFERENCES points(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS first_purchase_point_promo_aliases (
    promo_code TEXT PRIMARY KEY COLLATE NOCASE,
    point_id TEXT NOT NULL REFERENCES points(id) ON DELETE CASCADE
  );

  -- Keep the original salon order stable even if a point is renamed.
  INSERT OR IGNORE INTO first_purchase_point_promo_numbers (point_id)
    SELECT id FROM points ORDER BY rowid;

  -- Preserve already distributed long codes from the previous release.
  INSERT OR IGNORE INTO first_purchase_point_promo_aliases(promo_code, point_id)
    SELECT first_purchase_promo_code, id FROM points
    WHERE UPPER(first_purchase_promo_code) LIKE 'HVOST20-S-%';

  UPDATE points
  SET first_purchase_promo_code = (
    SELECT printf('HV20-%03d', n.id)
    FROM first_purchase_point_promo_numbers n WHERE n.point_id=points.id
  )
  WHERE first_purchase_promo_code IS NULL
    OR TRIM(first_purchase_promo_code) = ''
    OR UPPER(first_purchase_promo_code) LIKE 'HVOST20-S-%';

  CREATE UNIQUE INDEX IF NOT EXISTS idx_points_first_purchase_promo
    ON points(first_purchase_promo_code);

  -- Replace the previous random-string generator for future salons.
  CREATE TRIGGER IF NOT EXISTS trg_point_first_purchase_promo_insert
  AFTER INSERT ON points
  BEGIN
    INSERT OR IGNORE INTO first_purchase_point_promo_numbers(point_id) VALUES (NEW.id);
    UPDATE points
    SET first_purchase_promo_code = (
      SELECT printf('HV20-%03d', n.id)
      FROM first_purchase_point_promo_numbers n WHERE n.point_id=NEW.id
    )
    WHERE id=NEW.id AND (first_purchase_promo_code IS NULL OR TRIM(first_purchase_promo_code)='');
  END;

  CREATE TABLE IF NOT EXISTS first_purchase_promo_claims (
    phone       TEXT PRIMARY KEY,
    partner_id  INTEGER NOT NULL REFERENCES partners(id),
    promo_code  TEXT NOT NULL,
    order_id    INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS first_purchase_point_promo_claims (
    phone       TEXT PRIMARY KEY,
    point_id    TEXT NOT NULL REFERENCES points(id),
    promo_code  TEXT NOT NULL,
    order_id    INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
ensureColumn('partners', 'tier_confirmed_month', 'TEXT');
ensureColumn('partners', 'telegram_chat_id', 'TEXT');
ensureColumn('partners', 'max_chat_id', 'TEXT');
ensureColumn('managers', 'max_chat_id', 'TEXT');
// An optional normalized mobile number exclusively for MAX. Existing profiles
// keep their main phone and their original Telegram/financial identity.
ensureColumn('managers', 'max_phone', "TEXT CHECK(max_phone IS NULL OR (length(max_phone)=11 AND substr(max_phone,1,2)='79' AND max_phone NOT GLOB '*[^0-9]*'))");
ensureColumn('managers', 'max_manager_auth_version', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('managers', 'manager_auth_version', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('managers', 'archived_at', 'TEXT');
ensureColumn('managers', 'telegram_chat_id', 'TEXT');
ensureColumn('salon_owners', 'telegram_chat_id', 'TEXT');
ensureColumn('salon_owners', 'max_chat_id', 'TEXT');
ensureColumn('admins', 'telegram_chat_id', 'TEXT');
// Формат размещения на точке — раньше был только один вариант (полноценная
// стойка), поэтому у уже существующих партнёров по умолчанию включаем именно
// её, а два новых формата (постер, корзинка) — выключены, пока партнёр или
// админ не включит их явно.
ensureColumn('partners', 'display_stand', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('partners', 'display_poster', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('partners', 'display_basket', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('telegram_login_tokens', 'role', "TEXT NOT NULL DEFAULT 'customer'");
ensureColumn('telegram_login_tokens', 'account_id', 'INTEGER');
ensureColumn('max_login_tokens', 'role', "TEXT NOT NULL DEFAULT 'customer'");
ensureColumn('max_login_tokens', 'account_id', 'INTEGER');
// Короткий числовой код — запасной способ входа, если фронтенд не подхватил
// подтверждение автоматически (опрос /telegram/check). Бот присылает его в
// сообщении вместе с обычным подтверждением; пользователь может ввести его
// на сайте вручную, не имея больше доступа к исходному длинному token.
ensureColumn('telegram_login_tokens', 'code', 'TEXT');
// Manual Telegram codes and MAX contact confirmation select the latest
// eligible token. Partial indexes preserve that ordering without indexing
// tokens that cannot satisfy these lookups.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_telegram_login_verified_phone_code_role
    ON telegram_login_tokens(phone,code,role,id DESC) WHERE verified=1;
  CREATE INDEX IF NOT EXISTS idx_telegram_login_verified_account_chat
    ON telegram_login_tokens(role,account_id,id DESC)
    WHERE verified=1 AND TRIM(COALESCE(chat_id,''))<>'';
  CREATE INDEX IF NOT EXISTS idx_max_login_pending_chat
    ON max_login_tokens(chat_id,id DESC) WHERE verified=0 AND chat_id IS NOT NULL;
`);

// Historical catalog normalization. New products and edits are validated
// by the current catalog API. Never reclassify a manual edit on every boot.
runStartupBackfillOnce('legacy_product_categories_v1', () => {
  const accessoryWords = /миска|поилк|пакет|диспенсер|ошейн|повод|шле|щ[её]тк|расч[её]с|когтерез|одежд|дождевик|аксессуар/i;
  const rows = db.prepare('SELECT id, name, category FROM products').all();
  const update = db.prepare('UPDATE products SET category = ? WHERE id = ?');
  let changed = 0;
  for (const product of rows) {
    let category = product.category;
    if (category === 'chews') category = 'treats';
    if (category === 'walk') category = 'accessories';
    if (accessoryWords.test(product.name || '')) category = 'accessories';
    if (category !== product.category) {
      update.run(category, product.id);
      changed++;
    }
  }
  if (changed) console.log('Миграция каталога: товары распределены по 4 категориям (' + changed + ' изм.)');
});

// В старых версиях chat_id партнёра и менеджера сохранялся только в
// telegram_login_tokens. Переносим последнюю подтверждённую связь в профиль,
// чтобы уведомления о новых продажах не зависели от срока жизни токена входа.
function backfillTelegramChatIds(table, role) {
  const eligibility=role==='manager'?' AND active=1 AND archived_at IS NULL AND manager_auth_version=0':'';
  const accounts = db.prepare(`SELECT id, phone FROM ${table} WHERE telegram_chat_id IS NULL`+eligibility).all();
  const tokens = db.prepare(`
    SELECT phone, chat_id FROM telegram_login_tokens
    WHERE role = ? AND verified = 1 AND chat_id IS NOT NULL
    ORDER BY id DESC
  `).all(role);
  const last10 = (value) => String(value || '').replace(/\D/g, '').slice(-10);
  const update = db.prepare(`UPDATE ${table} SET telegram_chat_id = ? WHERE id = ?`);
  for (const account of accounts) {
    const phone = last10(account.phone);
    if (!phone) continue;
    const token = tokens.find((row) => last10(row.phone) === phone);
    if (token) update.run(String(token.chat_id), account.id);
  }
}
backfillTelegramChatIds('partners', 'partner');
backfillTelegramChatIds('managers', 'manager');

ensureColumn('points', 'active', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('partners', 'referred_by_partner_id', 'INTEGER REFERENCES partners(id)');
// Забыли при переименовании амбассадор→менеджер: manager_code уже был в
// CREATE TABLE IF NOT EXISTS (для новых баз), но CREATE TABLE IF NOT EXISTS
// не добавляет колонки в уже существующую таблицу — на прод-базах, созданных
// раньше, колонки не было вообще, из-за чего регистрация партнёра падала с
// ошибкой «table partners has no column named manager_code».
ensureColumn('partners', 'manager_code', 'TEXT');
// Поля salon_* ниже остаются на partners для истории (не удаляем и не
// используем дальше в новом коде) — сама страница салона переехала на
// points, см. блок ниже. Так страница доступна и для точек без назначенного
// партнёра (в том числе будущих), и её могут редактировать не только
// грумеры, но и администратор, менеджер, владелец салона.
ensureColumn('partners', 'salon_tagline', 'TEXT');
ensureColumn('partners', 'salon_description', 'TEXT');
ensureColumn('partners', 'salon_photo_url', 'TEXT');
ensureColumn('partners', 'salon_instagram', 'TEXT');
ensureColumn('partners', 'salon_vk', 'TEXT');
ensureColumn('partners', 'salon_website', 'TEXT');
ensureColumn('partners', 'salon_page_published', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('manager_points', 'bonus_manager_amount', 'INTEGER');
ensureColumn('manager_points', 'referral_bonus_accrued_at', 'TEXT');

// ── СТРАНИЦА ТОЧКИ (салона) — теперь у самой точки, не у партнёра ──────
// Раньше эти же поля жили на partners — значит, у точки без назначенного
// партнёра страницы просто не могло быть, и редактировать её мог только
// сам грумер. Теперь она принадлежит точке напрямую: есть у любой точки,
// даже будущей, и редактировать её может администратор, менеджер (только
// свои точки) и владелец салона (только свою точку) — не только партнёр.
ensureColumn('points', 'salon_tagline', 'TEXT');
ensureColumn('points', 'salon_description', 'TEXT');
ensureColumn('points', 'salon_photo_url', 'TEXT');
ensureColumn('points', 'salon_photo_urls', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('points', 'salon_instagram', 'TEXT');
ensureColumn('points', 'salon_vk', 'TEXT');
ensureColumn('points', 'salon_website', 'TEXT');
ensureColumn('points', 'salon_page_published', 'INTEGER NOT NULL DEFAULT 0');
// Время последнего изменения нужно страховочной копии страниц салонов:
// после нового деплоя она восстанавливает только более свежие данные и не
// перезаписывает правки, уже сделанные в текущей базе.
ensureColumn('points', 'salon_page_updated_at', 'TEXT');

// One historical transaction: backfill old galleries, migrate unedited
// partner pages to their point, and mark the original legacy timestamp.
// A current page edit (including an explicitly cleared page) always wins.
// The independent salon-pages-backup.json restore path is unchanged.
runStartupBackfillOnce('legacy_salon_pages_gallery_v1', () => {
  const rows = db.prepare(
    "SELECT id, salon_photo_url, salon_photo_urls FROM points "+
    "WHERE salon_photo_url IS NOT NULL AND TRIM(salon_photo_url) != '' "+
    "AND (salon_page_updated_at IS NULL OR salon_page_updated_at='1970-01-01T00:00:00.000Z')"
  ).all();
  const updateGallery = db.prepare('UPDATE points SET salon_photo_urls = ? WHERE id = ?');
  for (const row of rows) {
    let photos = [];
    try { photos = JSON.parse(row.salon_photo_urls || '[]'); } catch (_) {}
    if (!Array.isArray(photos) || !photos.length)
      updateGallery.run(JSON.stringify([row.salon_photo_url]), row.id);
  }

  const withPartnerSalon = db.prepare(
    "SELECT point_id, salon_tagline, salon_description, salon_photo_url, "+
    "salon_instagram, salon_vk, salon_website, salon_page_published FROM partners "+
    "WHERE point_id IS NOT NULL AND (salon_tagline IS NOT NULL OR salon_description IS NOT NULL "+
    "OR salon_photo_url IS NOT NULL OR salon_page_published = 1) ORDER BY id"
  ).all();
  const findPoint = db.prepare(
    'SELECT salon_tagline, salon_description, salon_photo_url, salon_photo_urls, '+
    'salon_instagram, salon_vk, salon_website, salon_page_published, salon_page_updated_at FROM points WHERE id = ?'
  );
  const updatePage = db.prepare(
    'UPDATE points SET salon_tagline=?, salon_description=?, salon_photo_url=?, '+
    'salon_photo_urls=?, salon_instagram=?, salon_vk=?, salon_website=?, salon_page_published=? WHERE id=?'
  );
  for (const row of withPartnerSalon) {
    const point = findPoint.get(row.point_id);
    if (!point || point.salon_page_updated_at) continue;
    const alreadyFilled = point.salon_tagline || point.salon_description || point.salon_photo_url ||
      (point.salon_photo_urls && point.salon_photo_urls !== '[]') ||
      point.salon_instagram || point.salon_vk || point.salon_website || point.salon_page_published;
    if (alreadyFilled) continue;
    updatePage.run(
      row.salon_tagline, row.salon_description, row.salon_photo_url,
      JSON.stringify(row.salon_photo_url ? [row.salon_photo_url] : []),
      row.salon_instagram, row.salon_vk, row.salon_website, row.salon_page_published, row.point_id
    );
  }
  db.prepare(
    "UPDATE points SET salon_page_updated_at = '1970-01-01T00:00:00.000Z' "+
    "WHERE salon_page_updated_at IS NULL AND (salon_tagline IS NOT NULL OR salon_description IS NOT NULL OR "+
    "salon_photo_url IS NOT NULL OR (salon_photo_urls IS NOT NULL AND salon_photo_urls != '[]') OR "+
    "salon_instagram IS NOT NULL OR salon_vk IS NOT NULL OR salon_website IS NOT NULL OR salon_page_published = 1)"
  ).run();
});

ensureColumn('manager_points', 'referred_groomer_id', 'INTEGER REFERENCES partners(id)');
ensureColumn('manager_points', 'referred_groomer_amount', 'INTEGER');
ensureColumn('product_variants', 'cost_price', 'REAL');
// Юридический статус менеджера (самозанятый/ИП/ООО) — для договора оказания
// услуг и снижения риска переквалификации в трудовые отношения, по тому же
// принципу, что уже применяется к партнёрам (см. partners.legal_form).
ensureColumn('managers', 'legal_form', 'TEXT');
ensureColumn('managers', 'inn', 'TEXT');
ensureColumn('managers', 'bank_details', 'TEXT');
ensureColumn('managers', 'email', 'TEXT');
// Внутренняя валюта «Тайги» — 1 косточка = 1 ₽ при оплате (см. server/bones.js).
ensureColumn('customers', 'bones_balance', 'INTEGER NOT NULL DEFAULT 0');
// Не даём начислить бонус за анкету питомца дважды одному клиенту (при
// повторном сохранении профиля) — см. PUT /api/customer/me в routes-customers.js.
ensureColumn('customers', 'profile_bones_awarded', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'bones_used', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('orders', 'commission_rate', 'REAL');
ensureColumn('orders', 'is_partner_self_order', 'INTEGER NOT NULL DEFAULT 0');
 // Never rewrite legacy order_code: it is referenced by existing bank
 // metadata, returns and account claims. A nullable public display number
 // starts with newly created rows only; old orders keep their original label.
ensureColumn('orders', 'display_number', 'TEXT');
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_display_number " +
  "ON orders(display_number) WHERE display_number IS NOT NULL");
// Резерв товара и косточек на время оплаты. Старые заказы получают 'none' и
// не затрагиваются; новые pending-заказы держат резерв до оплаты/отмены.
ensureColumn('orders', 'reservation_status', "TEXT NOT NULL DEFAULT 'none'");
ensureColumn('orders', 'reservation_expires_at', 'TEXT');
ensureColumn('orders', 'inventory_source_type', 'TEXT');
ensureColumn('orders', 'inventory_source_id', 'TEXT');
ensureColumn('orders', 'payment_return_url', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_active_reservations ON orders(reservation_status, reservation_expires_at)');
// Browser status polling and verified provider webhooks both resolve an
// order by payment ID. Keep this index non-unique for legacy databases;
// do not change payment validation, metadata fallback or stored orders.
db.exec("CREATE INDEX IF NOT EXISTS idx_orders_yookassa_payment_lookup "+
  "ON orders(yookassa_payment_id) WHERE yookassa_payment_id IS NOT NULL");
// The minute-long expired-payment sweeper scans at most one small ID-ordered
// batch. This partial index avoids sorting historical paid orders.
db.exec("CREATE INDEX IF NOT EXISTS idx_orders_pending_reservation_cleanup " +
  "ON orders(id) WHERE status='pending' AND reservation_status='active'");
// Polled every 15 seconds: index only relevant pending reservations, not
// historical paid orders. Keeps the scan small as network sales grow.
db.exec("CREATE INDEX IF NOT EXISTS idx_orders_pending_notification_scan " +
  "ON orders(created_at,id) WHERE status='pending' AND reservation_status='active'");
// Weekly comparison loads bounded date ranges from both payment and product history.
// This index also helps existing time-window reporting as the order table grows.
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_created_at_weekly ON orders(created_at,id)');

// Target the common per-point reporting / paid-order scans and point inventory.
// Foreign-key columns are not indexed automatically by SQLite.
db.exec(
  "CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status,created_at,id);" +
  "CREATE INDEX IF NOT EXISTS idx_orders_point_status_created ON orders(point_id,status,created_at);" +
  "CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);" +
  "CREATE INDEX IF NOT EXISTS idx_stock_point_variant ON stock(point_id,variant_id);"
);

// Historical first-purchase lookup now targets only phone keys visible in
// the selected week. Creating the partial index once avoids rescanning all
// earlier buyers whenever a business dashboard opens.
db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_paid_phone_key_created
  ON orders(${PAID_PHONE_KEY_SQL}, created_at)
  WHERE status='paid'`);
// All order statuses are visible in the customer history. An expression
// index matches its legacy phone normalization and latest-first sorting;
// this avoids scanning every historic sale on each customer dashboard load.
db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_history_phone_key_id
  ON orders(${ORDER_HISTORY_PHONE_KEY_SQL}, id DESC)`);

// Игра «Поймай косточку» заменена викториной о собаках — старые таблицы
// на уже развёрнутых серверах больше не используются нигде в коде, чистим их.
db.exec('DROP TABLE IF EXISTS game_prizes');
db.exec('DROP TABLE IF EXISTS game_scores');

// ── БЭКАФИЛЛ last_order_at (для win-back) ──────────────────────────────────
// Колонка новая — у уже существующих клиентов она пуста. Без бэкафилла
// клиенты, которые ничего не закажут ПОСЛЕ этого обновления, никогда не
// попали бы под win-back-рассылку (last_order_at так и остался бы NULL
// навсегда, ведь заполняется он только при новом заказе). Восстанавливаем
// дату последнего заказа из уже накопленной истории — один раз, безопасно
// повторять при каждом старте (обрабатывает только пустые значения).
// ВАЖНО: ALTER TABLE ADD COLUMN с DEFAULT (datetime('now')) падает в SQLite —
// допустимы только константные дефолты, поэтому здесь NULL, а не функция.
ensureColumn('orders', 'created_at', 'TEXT');
runStartupBackfillOnce('orders_customers_last_order_legacy_v1', () => {
  // Only legacy rows can have missing created_at; new orders default to now.
  db.exec("UPDATE orders SET created_at = datetime('now') WHERE created_at IS NULL");
  const missing = db.prepare('SELECT 1 FROM customers WHERE last_order_at IS NULL LIMIT 1').get();
  if (!missing) return;
  const orders = db.prepare("SELECT customer_phone, created_at FROM orders WHERE status != 'pending'").all();
  const lastByPhone = new Map();
  for (const order of orders) {
    const digits = String(order.customer_phone || '').replace(/\D/g, '');
    if (!digits) continue;
    const previous = lastByPhone.get(digits);
    if (!previous || order.created_at > previous) lastByPhone.set(digits,order.created_at);
  }
  const customers = db.prepare('SELECT id,phone FROM customers WHERE last_order_at IS NULL').all();
  const update = db.prepare('UPDATE customers SET last_order_at=? WHERE id=?');
  let updated=0;
  for (const customer of customers) {
    const digits=String(customer.phone||'').replace(/\D/g,'');
    const last=lastByPhone.get(digits);
    if(last) {update.run(last,customer.id);updated++;}
  }
  if(updated) console.log('[startup] Legacy customer dates restored: '+updated);
});

// Владелец салона получает фиксированную комиссию 5% с выручки своей точки —
// отдельная, дополнительная выплата поверх комиссий грумера и менеджера
// (их доли не уменьшаются). DEFAULT 0.05 автоматически применится и к уже
// существующим владельцам, и к новым — ничего вручную донастраивать не нужно.
ensureColumn('salon_owners', 'commission_rate', 'REAL NOT NULL DEFAULT 0.05');
 // The salon owner may also have a partner (groomer) account.
 // Explicit link is optional: exact, unique telephone match is a safe fallback.
 ensureColumn('salon_owners', 'groomer_partner_id', 'INTEGER REFERENCES partners(id)');

// Администратор исправляет анкетные данные, не затрагивая историю продаж.
// Реквизиты доступны владельцам салонов по той же схеме, что и грумерам.
ensureColumn('salon_owners', 'legal_form', 'TEXT');
ensureColumn('salon_owners', 'inn', 'TEXT');
ensureColumn('salon_owners', 'bank_details', 'TEXT');
// Non-destructive migration: earlier users choose a method in their profile.
ensureColumn('partners', 'payout_method', 'TEXT');
ensureColumn('salon_owners', 'payout_method', 'TEXT');

// Только для супер-админа: неизменяемый журнал исправлений анкет.
// Значения банковских реквизитов в журнал НЕ сохраняем.
db.exec(`
CREATE TABLE IF NOT EXISTS account_profile_change_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id     INTEGER,
  admin_login  TEXT,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('partner', 'owner')),
  subject_id   INTEGER NOT NULL,
  subject_name TEXT,
  changes_json TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_account_profile_change_log_created
  ON account_profile_change_log(created_at DESC, id DESC);
`);


// ── ЭКОНОМИКА ПРОЕКТА ────────────────────────────────────────────────
// Затраты на закуп товара админ вносит вручную (реальные суммы по факту
// покупки — точнее, чем расчёт от cost_price за штуку, который не учитывает
// оптовые скидки, доставку, порчу и т.п.). Остальные статьи (комиссии
// партнёру/менеджеру/владельцу, налог, эквайринг) считаются автоматически
// из уже имеющихся в системе данных — см. server/routes-economics.js.
db.exec(`
CREATE TABLE IF NOT EXISTS expenses (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  expense_date  TEXT NOT NULL,                        -- дата самого расхода (может отличаться от даты внесения)
  category      TEXT NOT NULL DEFAULT 'Закуп товара',
  amount        INTEGER NOT NULL,
  investor_name TEXT,                                 -- кто фактически оплатил расход
  note          TEXT,
  created_by    TEXT,                                 -- логин администратора, кто внёс запись
  source        TEXT NOT NULL DEFAULT 'admin',         -- admin | telegram
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- История изменений плановых допущений юнит-экономики. Сама актуальная
-- модель хранится одной JSON-записью в site_settings, журнал нужен для
-- управленческого контроля изменений супер-администратора.
CREATE TABLE IF NOT EXISTS unit_economics_settings_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id         INTEGER,
  admin_login      TEXT,
  assumptions_json TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Архив управленческих отчётов для еженедельной планёрки ГД. На каждую
-- календарную неделю хранится одна актуальная версия; повторное формирование
-- обновляет файлы и статус доставки, не засоряя список дублями.
CREATE TABLE IF NOT EXISTS weekly_reports (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  week_start               TEXT NOT NULL UNIQUE,
  week_end                 TEXT NOT NULL,
  excel_file               TEXT NOT NULL,
  pdf_file                 TEXT NOT NULL,
  generated_by_admin_id    INTEGER,
  generated_by_admin_login TEXT,
  summary_json             TEXT NOT NULL DEFAULT '{}',
  telegram_status          TEXT NOT NULL DEFAULT 'not_configured',
  telegram_error           TEXT,
  generated_at             TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Сбалансированная система показателей (Kaplan–Norton). Фактические значения
-- рассчитываются из рабочих таблиц, здесь хранятся только управленческие цели,
-- веса направлений и планы улучшения.
CREATE TABLE IF NOT EXISTS bsc_kpi_settings (
  kpi_key          TEXT PRIMARY KEY,
  target_value     REAL NOT NULL,
  updated_by       TEXT,
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bsc_perspective_settings (
  perspective_key TEXT PRIMARY KEY,
  weight          REAL NOT NULL,
  updated_by      TEXT,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bsc_settings_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id        INTEGER,
  admin_login     TEXT,
  changes_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bsc_initiatives (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  perspective_key TEXT NOT NULL,
  kpi_key         TEXT,
  title           TEXT NOT NULL,
  problem         TEXT,
  action          TEXT NOT NULL,
  responsible     TEXT NOT NULL,
  due_date        TEXT NOT NULL,
  expected_result TEXT,
  status          TEXT NOT NULL DEFAULT 'planned',
  result_comment  TEXT,
  created_by      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Поручения планёрок: отдельный реестр исполнителей не привязан жёстко к
-- типу аккаунта. Это позволяет включить в работу собственников, менеджера и
-- внешних участников (например, поставщика), сохранив единый канал напоминаний.
CREATE TABLE IF NOT EXISTS task_assignees (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  code             TEXT UNIQUE NOT NULL,
  full_name        TEXT NOT NULL,
  responsibility   TEXT,
  phone            TEXT,
  telegram_chat_id TEXT,
  max_chat_id      TEXT,
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS meeting_tasks (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key          TEXT UNIQUE,
  meeting_date        TEXT,
  title               TEXT NOT NULL,
  description         TEXT,
  assignee_id         INTEGER REFERENCES task_assignees(id) ON DELETE SET NULL,
  due_date            TEXT,
  priority            TEXT NOT NULL DEFAULT 'normal', -- low | normal | high | critical
  status              TEXT NOT NULL DEFAULT 'new',    -- new | in_progress | blocked | done | cancelled
  reminder_enabled    INTEGER NOT NULL DEFAULT 1,
  recurrence_rule     TEXT, -- weekly:monday | monthly:10,25
  created_by          TEXT,
  completed_at        TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS meeting_task_history (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL REFERENCES meeting_tasks(id) ON DELETE CASCADE,
  action       TEXT NOT NULL,
  old_value    TEXT,
  new_value    TEXT,
  actor        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS task_reminder_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      INTEGER NOT NULL REFERENCES meeting_tasks(id) ON DELETE CASCADE,
  assignee_id  INTEGER REFERENCES task_assignees(id) ON DELETE SET NULL,
  reminder_key TEXT NOT NULL,
  channel      TEXT NOT NULL, -- telegram | max
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed
  error        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at      TEXT,
  UNIQUE(task_id, reminder_key, channel)
);

-- Ежедневная сводка задач: не более одного утреннего PDF в Telegram
-- и одного сводного сообщения в MAX на ответственного и локальную дату.
-- Статус unknown/pending после неопределённого сетевого исхода не
-- ретраим автоматически, чтобы случайно не отправить PDF дважды.
CREATE TABLE IF NOT EXISTS task_daily_digest_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  assignee_id  INTEGER NOT NULL REFERENCES task_assignees(id) ON DELETE CASCADE,
  local_date   TEXT NOT NULL,
  channel      TEXT NOT NULL CHECK(channel IN ('telegram','max')),
  status       TEXT NOT NULL DEFAULT 'pending',
  error        TEXT,
  message_id   TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at      TEXT,
  UNIQUE(assignee_id, local_date, channel)
);
CREATE INDEX IF NOT EXISTS idx_task_daily_digest_date
  ON task_daily_digest_log(local_date, status);

-- После кнопки «Сообщить статус» следующее текстовое сообщение сотрудника
-- относится к конкретному поручению. Одна активная форма на чат исключает
-- неоднозначность и автоматически истекает через сутки.
CREATE TABLE IF NOT EXISTS task_bot_pending_inputs (
  channel      TEXT NOT NULL,
  chat_id      TEXT NOT NULL,
  task_id      INTEGER NOT NULL REFERENCES meeting_tasks(id) ON DELETE CASCADE,
  expected_due TEXT,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(channel, chat_id)
);

-- Ввод новой даты поручения из Telegram: одна короткая сессия на чат,
-- привязанная к исходному сроку. Не используем таблицу статусов поручений,
-- чтобы введённая дата не стала ошибочно текстом отчёта о выполнении.
CREATE TABLE IF NOT EXISTS task_bot_due_drafts (
  channel      TEXT NOT NULL CHECK(channel IN ('telegram', 'max')),
  chat_id      TEXT NOT NULL,
  task_id      INTEGER NOT NULL REFERENCES meeting_tasks(id) ON DELETE CASCADE,
  expected_due TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(channel, chat_id)
);

-- Черновик пошагового создания поручения из Telegram. Храним его в базе,
-- а не в памяти процесса: перезапуск или деплой между шагами не потеряет
-- уже введённое название и выбранного ответственного.
CREATE TABLE IF NOT EXISTS task_bot_create_drafts (
  channel             TEXT NOT NULL,
  chat_id             TEXT NOT NULL,
  creator_assignee_id INTEGER NOT NULL REFERENCES task_assignees(id) ON DELETE CASCADE,
  step                TEXT NOT NULL, -- title | assignee | due_date
  title               TEXT,
  assignee_id         INTEGER REFERENCES task_assignees(id) ON DELETE SET NULL,
  expires_at          TEXT NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(channel, chat_id)
);

-- Черновик пошагового внесения траты из Telegram. Отдельная таблица не даёт
-- смешать финансовый диалог с созданием поручения или отчётом по задаче.
CREATE TABLE IF NOT EXISTS expense_bot_drafts (
  channel          TEXT NOT NULL,
  chat_id          TEXT NOT NULL,
  creator_role     TEXT NOT NULL,
  creator_id       INTEGER NOT NULL,
  creator_name     TEXT NOT NULL,
  step             TEXT NOT NULL, -- date | investor | amount | purpose | confirm
  expense_date     TEXT,
  investor_name    TEXT,
  amount           INTEGER,
  purpose          TEXT,
  city_id          TEXT NOT NULL DEFAULT 'krsk',
  expires_at       TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(channel, chat_id)
);

CREATE TABLE IF NOT EXISTS task_seed_versions (
  version      TEXT PRIMARY KEY,
  applied_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_meeting_tasks_status_due ON meeting_tasks(status, due_date);
CREATE INDEX IF NOT EXISTS idx_task_reminders_task ON task_reminder_log(task_id, created_at DESC);
`);

// ── ЧЕК-ЛИСТ ОТКРЫТИЯ КАЖДОЙ ТОЧКИ ─────────────────────────────────
// Автоматические пункты (менеджер, грумер, остатки и т.п.) вычисляются из
// источников истины и сюда не записываются. Таблица хранит только ручные
// подтверждения администратора — их нельзя потерять при новом деплое.
db.exec(`
CREATE TABLE IF NOT EXISTS point_launch_checklist (
  point_id      TEXT NOT NULL REFERENCES points(id) ON DELETE CASCADE,
  item_key      TEXT NOT NULL,
  completed     INTEGER NOT NULL DEFAULT 0,
  note          TEXT,
  completed_by  TEXT,
  completed_at  TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (point_id, item_key)
);

CREATE INDEX IF NOT EXISTS idx_point_launch_checklist_point
  ON point_launch_checklist(point_id, completed);
`);

// ── МУЛЬТИГОРОДСКАЯ АРХИТЕКТУРА ──────────────────────────────────────
// Изначально вся сеть была в одном городе (Красноярск) — города нигде не
// выделялись отдельным полем. При запуске второго города (Санкт-Петербург)
// и далее — точки, склад, менеджеры и кладовщики должны быть чётко разнесены
// по городам: одна точка физически не может пополняться складом в другом
// городе за 4000+ км, и один менеджер не может физически развозить товар
// сразу в двух городах.
db.exec(`
CREATE TABLE IF NOT EXISTS cities (
  id      TEXT PRIMARY KEY,     -- 'krsk' | 'spb' | слаг для новых городов
  name    TEXT NOT NULL,
  active  INTEGER NOT NULL DEFAULT 1
);
`);
db.prepare("INSERT OR IGNORE INTO cities (id, name) VALUES ('krsk', 'Красноярск')").run();
db.prepare("INSERT OR IGNORE INTO cities (id, name) VALUES ('spb', 'Санкт-Петербург')").run();

// Существующие точки/менеджеры/кладовщики созданы до появления городов —
// DEFAULT 'krsk' автоматически относит их к Красноярску, ничего вручную
// разбирать не нужно.
ensureColumn('points', 'city_id', "TEXT NOT NULL DEFAULT 'krsk'");
ensureColumn('managers', 'city_id', "TEXT NOT NULL DEFAULT 'krsk'");
ensureColumn('warehouse_keepers', 'city_id', "TEXT NOT NULL DEFAULT 'krsk'");
ensureColumn('warehouse_receipts', 'city_id', "TEXT NOT NULL DEFAULT 'krsk'");
ensureColumn('restock_requests', 'city_id', "TEXT NOT NULL DEFAULT 'krsk'");
ensureColumn('expenses', 'city_id', "TEXT NOT NULL DEFAULT 'krsk'");
ensureColumn('expenses', 'investor_name', 'TEXT');
ensureColumn('expenses', 'source', "TEXT NOT NULL DEFAULT 'admin'");
// Week-over-week reports and finance screen filter historical expenses by payment date.
db.exec('CREATE INDEX IF NOT EXISTS idx_expenses_date_city_weekly ON expenses(expense_date,city_id)');
// Permanent, append-only correction ledger. No cascading foreign key to
// expenses: financial audit must survive an expense being deleted later.
db.exec(
  'CREATE TABLE IF NOT EXISTS expense_date_change_log (' +
  'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
  'expense_id INTEGER NOT NULL,' +
  'old_date TEXT NOT NULL,new_date TEXT NOT NULL,' +
  'reason TEXT NOT NULL,admin_id INTEGER NOT NULL,admin_login TEXT NOT NULL,' +
  "created_at TEXT NOT NULL DEFAULT (datetime('now'))" +
  ')'
);
db.exec('CREATE INDEX IF NOT EXISTS idx_expense_date_change_log_created ' +
  'ON expense_date_change_log(created_at DESC,id DESC)');

// После сохранения траты Telegram может принимать прикреплённые чеки.
ensureColumn('expense_bot_drafts', 'expense_id', 'INTEGER REFERENCES expenses(id)');
// Accept receipts sent while the user is reviewing a Telegram expense, but
// do not create financial entries until the user confirms the draft.
ensureColumn('expense_bot_drafts', 'pending_attachments', "TEXT NOT NULL DEFAULT '[]'");

// ── РЕФЕРАЛЬНЫЙ КОД ВЛАДЕЛЬЦА САЛОНА ─────────────────────────────────
// Раньше приводить новых партнёров (и получать за это бонус) мог только
// грумер — у владельца салона своего кода не было вообще. Теперь оба
// могут привести новую точку и получить долю бонуса за её запуск.
ensureColumn('salon_owners', 'owner_code', 'TEXT');
ensureColumn('partners', 'referred_by_owner_id', 'INTEGER REFERENCES salon_owners(id)');
ensureColumn('manager_points', 'referred_owner_id', 'INTEGER REFERENCES salon_owners(id)');
ensureColumn('manager_points', 'referred_owner_amount', 'INTEGER');
// Присваиваем код уже существующим владельцам, у которых его ещё нет —
// иначе после обновления системы у них не будет что показать в кабинете.
(function assignOwnerCodesToExisting() {
  const withoutCode = db.prepare('SELECT id FROM salon_owners WHERE owner_code IS NULL ORDER BY id').all();
  for (const row of withoutCode) {
    const code = 'OWN-' + String(row.id).padStart(3, '0');
    db.prepare('UPDATE salon_owners SET owner_code = ? WHERE id = ?').run(code, row.id);
  }
})();

// CRM list hydration and full contact history need indexed lead_id lookups.
db.exec('CREATE INDEX IF NOT EXISTS idx_partner_lead_notes_lead_latest ON partner_lead_notes(lead_id,id DESC)');

// Launch equipment is separate from in-salon display preferences and actual
// expenses. Historic points have no row until an administrator confirms it.
db.exec(`
CREATE TABLE IF NOT EXISTS point_launch_equipment (
  point_id TEXT PRIMARY KEY REFERENCES points(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('none','large_stand','small_stand','shelf')),
  cost INTEGER NOT NULL CHECK(cost BETWEEN 0 AND 1000000),
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS point_launch_equipment_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  point_id TEXT NOT NULL,
  previous_type TEXT, previous_cost INTEGER,
  new_type TEXT NOT NULL, new_cost INTEGER NOT NULL,
  admin_id INTEGER, admin_login TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_point_launch_equipment_log_point
  ON point_launch_equipment_log(point_id,id DESC);
`);

// Referral program: one immutable attribution per newly launched point.
// Historical "bonus_paid" on manager_points means accrued, not transferred.
// Reusable official 2GIS identity for CRM imports; nullable for other leads.
ensureColumn('partner_leads','dgis_firm_id','TEXT');
ensureColumn('partner_leads','dgis_url','TEXT');
ensureColumn('partner_leads','yandex_org_id','TEXT');
ensureColumn('partner_leads','yandex_url','TEXT');
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_leads_yandex_org "+
  "ON partner_leads(yandex_org_id) WHERE yandex_org_id IS NOT NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_leads_yandex_url "+
  "ON partner_leads(yandex_url) WHERE yandex_url IS NOT NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_leads_dgis_firm "+
  "ON partner_leads(dgis_firm_id) WHERE dgis_firm_id IS NOT NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_leads_dgis_url "+
  "ON partner_leads(dgis_url) WHERE dgis_url IS NOT NULL");
ensureColumn('partner_leads','referral_code','TEXT');
ensureColumn('partner_leads','referred_by_role','TEXT');
ensureColumn('partner_leads','referred_by_id','INTEGER');
ensureColumn('partner_leads','linked_point_id','TEXT');
db.exec("CREATE TABLE IF NOT EXISTS point_referrals (" +
  "point_id TEXT PRIMARY KEY REFERENCES points(id) ON DELETE CASCADE," +
  "point_name TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('none','partner','owner'))," +
  "recipient_id INTEGER, recipient_code TEXT,amount INTEGER NOT NULL DEFAULT 0," +
  "source TEXT NOT NULL,lead_id INTEGER UNIQUE," +
  "recorded_at TEXT NOT NULL DEFAULT (datetime('now'))" +
  ")");
ensureColumn('point_referrals','invited_partner_id','INTEGER REFERENCES partners(id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_point_referrals_recipient ON point_referrals(role,recipient_id)');
const referralAuditSchema=`CREATE TABLE IF NOT EXISTS point_referral_assignment_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  point_id TEXT NOT NULL,point_name TEXT NOT NULL,
  inviter_role TEXT NOT NULL DEFAULT 'partner' CHECK(inviter_role IN ('partner','owner')),
  inviter_partner_id INTEGER,inviter_owner_id INTEGER,inviter_name TEXT NOT NULL,
  invited_partner_id INTEGER,invited_name TEXT,
  admin_id INTEGER NOT NULL,admin_login TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK((inviter_role='partner' AND inviter_partner_id IS NOT NULL AND inviter_owner_id IS NULL)
    OR (inviter_role='owner' AND inviter_owner_id IS NOT NULL AND inviter_partner_id IS NULL))
)`;
db.exec(referralAuditSchema);
// One-time additive role migration, preserve every legacy audit row and ID.
if(!db.prepare('PRAGMA table_info(point_referral_assignment_log)').all().some(c=>c.name==='inviter_role')){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.exec('ALTER TABLE point_referral_assignment_log RENAME TO point_referral_assignment_log_old');
    db.exec(referralAuditSchema);
    db.exec(`INSERT INTO point_referral_assignment_log
      (id,point_id,point_name,inviter_role,inviter_partner_id,inviter_name,invited_partner_id,invited_name,admin_id,admin_login,created_at)
      SELECT id,point_id,point_name,'partner',inviter_partner_id,inviter_name,invited_partner_id,invited_name,admin_id,admin_login,created_at
      FROM point_referral_assignment_log_old`);
    db.exec('DROP TABLE point_referral_assignment_log_old');
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
}
db.exec('CREATE INDEX IF NOT EXISTS idx_partner_leads_referrer ON partner_leads(referred_by_role,referred_by_id)');
// Preserve previously accrued referral bonuses; never recreate a cash payout.
db.exec("INSERT OR IGNORE INTO point_referrals(point_id,point_name,role,recipient_id,recipient_code,amount,source) " +
  "SELECT mp.point_id,mp.point_name,'partner',mp.referred_groomer_id,g.partner_code," +
  "COALESCE(mp.referred_groomer_amount,1000),'legacy-bonus' FROM manager_points mp " +
  "JOIN partners g ON g.id=mp.referred_groomer_id WHERE mp.point_id IS NOT NULL AND mp.referred_groomer_amount>0");
db.exec("INSERT OR IGNORE INTO point_referrals(point_id,point_name,role,recipient_id,recipient_code,amount,source) " +
  "SELECT mp.point_id,mp.point_name,'owner',mp.referred_owner_id,o.owner_code," +
  "COALESCE(mp.referred_owner_amount,1000),'legacy-bonus' FROM manager_points mp " +
  "JOIN salon_owners o ON o.id=mp.referred_owner_id WHERE mp.point_id IS NOT NULL AND mp.referred_owner_amount>0");

// Bring already accrued but NOT transferred manager launch bonuses into the
// 1 000 + 1 000 split for points with a recorded inviter. Historical payouts
// and immutable report snapshots are never changed. Idempotent on restart.
db.exec(`UPDATE manager_points SET bonus_manager_amount=1000
  WHERE bonus_paid=1 AND COALESCE(bonus_manager_amount,2000)<>1000
    AND (referred_groomer_id IS NOT NULL OR referred_owner_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM point_referrals pr WHERE pr.point_id=manager_points.point_id
        AND pr.role IN ('partner','owner') AND pr.recipient_id IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM manager_launch_bonus_payouts bp
      WHERE bp.manager_point_id=manager_points.id)`);

// warehouse_stock раньше был один общий склад на всю систему (первичный
// ключ — только variant_id). SQLite не даёт поменять первичный ключ через
// ALTER TABLE, поэтому пересоздаём таблицу целиком: составной ключ
// (city_id, variant_id) — теперь у каждого города свой отдельный остаток
// по каждой позиции, а не общий на всех.
(function migrateWarehouseStockToCities() {
  const cols = db.prepare("PRAGMA table_info(warehouse_stock)").all();
  const alreadyMigrated = cols.some((c) => c.name === 'city_id');
  if (alreadyMigrated) return;

  db.exec(`
    ALTER TABLE warehouse_stock RENAME TO warehouse_stock_old;
    CREATE TABLE warehouse_stock (
      city_id     TEXT NOT NULL REFERENCES cities(id),
      variant_id  INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
      qty         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (city_id, variant_id)
    );
    INSERT INTO warehouse_stock (city_id, variant_id, qty)
      SELECT 'krsk', variant_id, qty FROM warehouse_stock_old;
    DROP TABLE warehouse_stock_old;
  `);
  console.log('Миграция: warehouse_stock переведён на раздельные склады по городам (существующие остатки отнесены к Красноярску).');
})();

// ── ДАТА РЕГИСТРАЦИИ ТОЧКИ ───────────────────────────────────────
// До этой версии points не содержала created_at. ВАЖНО: установка новой
// колонки не должна записывать дату деплоя как дату создания старой точки.
// Все новые записи фиксируются SQLite-триггером в момент INSERT (UTC).
// Для старых точек восстанавливаем дату только при наличии явного события
// «Создание точки» в журнале менеджеров; для остальных оставляем NULL.
ensureColumn('points', 'created_at', 'TEXT');
ensureColumn('points', 'created_at_source', 'TEXT');
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_points_capture_created_at
  AFTER INSERT ON points
  WHEN NEW.created_at IS NULL OR TRIM(NEW.created_at) = ''
       OR NEW.created_at_source IS NULL OR TRIM(NEW.created_at_source) = ''
  BEGIN
    UPDATE points SET
      created_at = COALESCE(NULLIF(TRIM(NEW.created_at), ''), datetime('now')),
      created_at_source = COALESCE(NULLIF(TRIM(NEW.created_at_source), ''), 'recorded')
    WHERE id = NEW.id;
  END;

  CREATE INDEX IF NOT EXISTS idx_points_created_at ON points(created_at);

  CREATE TABLE IF NOT EXISTS point_creation_date_backfills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    point_id TEXT NOT NULL,
    point_name TEXT NOT NULL,
    local_date TEXT NOT NULL,
    reason TEXT NOT NULL,
    admin_id INTEGER,
    admin_login TEXT,
    recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Дата из журнала существует только у точек, созданных менеджером. Действия
// по последующему назначению менеджера или регистрации грумера сюда не входят.
db.exec(`
  UPDATE points
  SET created_at = (
        SELECT MIN(m.created_at) FROM manager_action_log AS m
        WHERE m.action = 'Создание точки'
          AND m.target_type = 'point'
          AND m.target_id = points.id
          AND m.created_at IS NOT NULL
      ),
      created_at_source = 'manager_action_log'
  WHERE (created_at IS NULL OR TRIM(created_at) = '')
    AND EXISTS (
        SELECT 1 FROM manager_action_log AS m
        WHERE m.action = 'Создание точки'
          AND m.target_type = 'point'
          AND m.target_id = points.id
          AND m.created_at IS NOT NULL
    );
`);

// Indexed 10-digit customer lookup, preserving exact JS /\D/g semantics.
// Triggers maintain the key for all INSERT/UPDATE paths, including legacy
// numbers containing Unicode spaces, punctuation and arbitrary characters.
ensureColumn('customers', 'phone_last10', 'TEXT');
const customerPhoneLast10Sql = `(WITH RECURSIVE digits_at(pos, digits) AS (
  SELECT 1, ''
  UNION ALL
  SELECT pos+1, digits ||
    CASE WHEN substr(NEW.phone,pos,1) GLOB '[0-9]' THEN substr(NEW.phone,pos,1) ELSE '' END
  FROM digits_at WHERE pos <= length(NEW.phone)
) SELECT substr(digits,-10) FROM digits_at ORDER BY pos DESC LIMIT 1)`;
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_customers_phone_last10_insert
  AFTER INSERT ON customers
  BEGIN
    UPDATE customers SET phone_last10=${customerPhoneLast10Sql} WHERE id=NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_customers_phone_last10_update
  AFTER UPDATE OF phone ON customers
  BEGIN
    UPDATE customers SET phone_last10=${customerPhoneLast10Sql} WHERE id=NEW.id;
  END;
  CREATE INDEX IF NOT EXISTS idx_customers_phone_last10
    ON customers(phone_last10,id);
`);
// Backfill legacy clients once. Subsequent restarts use an indexed NULL scan
// and perform no writes unless an incomplete migration needs repair.
const missingCustomerPhoneKeys = db.prepare(
  'SELECT id,phone FROM customers WHERE phone_last10 IS NULL'
).all();
if (missingCustomerPhoneKeys.length) {
  const updateKey = db.prepare('UPDATE customers SET phone_last10=? WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of missingCustomerPhoneKeys) {
      const digits = String(row.phone || '').replace(/\D/g, '');
      updateKey.run(digits.slice(-10),row.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
// The partner Gold-loyalty check used to load every active partner phone
// for every checkout. A trigger-maintained key keeps legacy phone formats
// compatible without repeatedly scanning the partners table.
ensureColumn('partners', 'phone_last10', 'TEXT');
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_partners_phone_last10_insert
  AFTER INSERT ON partners
  BEGIN
    UPDATE partners SET phone_last10=${customerPhoneLast10Sql} WHERE id=NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_partners_phone_last10_update
  AFTER UPDATE OF phone ON partners
  BEGIN
    UPDATE partners SET phone_last10=${customerPhoneLast10Sql} WHERE id=NEW.id;
  END;
  CREATE INDEX IF NOT EXISTS idx_partners_phone_last10_active
    ON partners(phone_last10,active);
  CREATE INDEX IF NOT EXISTS idx_partners_point_active
    ON partners(point_id,active,id);
  -- Indexed daily referral threshold and per-partner counts, without scans.
  CREATE INDEX IF NOT EXISTS idx_partners_referred_by
    ON partners(referred_by_partner_id)
    WHERE referred_by_partner_id IS NOT NULL;
`);
const missingPartnerPhoneKeys = db.prepare(
  'SELECT id,phone FROM partners WHERE phone_last10 IS NULL'
).all();
if (missingPartnerPhoneKeys.length) {
  const updateKey = db.prepare('UPDATE partners SET phone_last10=? WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of missingPartnerPhoneKeys) {
      updateKey.run(String(row.phone || '').replace(/\D/g, '').slice(-10),row.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
// Indexed candidate lookup for staff accounts in both Mini Apps and legacy
// website login. Keep the same digit extraction as the existing customer and
// partner keys; this key alone never proves identity or grants a role.
for(const table of ['managers','salon_owners']){
  ensureColumn(table,'phone_last10','TEXT');
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_${table}_phone_last10_insert
    AFTER INSERT ON ${table}
    BEGIN
      UPDATE ${table} SET phone_last10=${customerPhoneLast10Sql} WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_${table}_phone_last10_update
    AFTER UPDATE OF phone ON ${table}
    WHEN NEW.phone IS NOT OLD.phone
    BEGIN
      UPDATE ${table} SET phone_last10=${customerPhoneLast10Sql} WHERE id=NEW.id;
    END;
    CREATE INDEX IF NOT EXISTS idx_${table}_phone_last10_active
      ON ${table}(phone_last10,active);
  `);
  const missing=db.prepare('SELECT id,phone FROM '+table+' WHERE phone_last10 IS NULL').all();
  if(missing.length){
    const update=db.prepare('UPDATE '+table+' SET phone_last10=? WHERE id=?');
    db.exec('BEGIN IMMEDIATE');
    try{
      for(const row of missing)update.run(String(row.phone||'').replace(/\D/g,'').slice(-10),row.id);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
}
// Normalize the effective MAX number with the same full digit extraction as
// the staff candidate lookup. Comparing canonical numbers avoids revoking a
// link merely because its formatting changed. The trigger covers every
// writer, including restored/admin data and the manager's own profile.
const managerPhoneSql = (row,max=true) => {const expr=max?`COALESCE(${row}.max_phone,${row}.phone)`:`${row}.phone`;return `(WITH RECURSIVE d(pos,digits) AS (
  SELECT 1,''
  UNION ALL SELECT pos+1,digits || CASE
    WHEN substr(${expr},pos,1) GLOB '[0-9]'
    THEN substr(${expr},pos,1) ELSE '' END
  FROM d WHERE pos<=length(${expr})
) SELECT CASE
    WHEN length(digits)=10 AND substr(digits,1,1)='9' THEN '7'||digits
    WHEN length(digits)=11 AND substr(digits,1,2) IN ('79','89') THEN '7'||substr(digits,2)
    ELSE NULL END FROM d ORDER BY pos DESC LIMIT 1)`;};
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_managers_max_phone_active ON managers(max_phone,active);
  CREATE TRIGGER IF NOT EXISTS trg_managers_max_phone_revoke
  AFTER UPDATE OF phone,max_phone,active,archived_at ON managers
  WHEN ${managerPhoneSql('NEW')} IS NOT ${managerPhoneSql('OLD')}
       OR (OLD.active=1 AND NEW.active<>1)
       OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
  BEGIN
    UPDATE managers SET max_chat_id=NULL,max_manager_auth_version=OLD.max_manager_auth_version+1
    WHERE id=NEW.id;
    DELETE FROM max_login_tokens WHERE role='manager' AND account_id=NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_managers_telegram_phone_revoke
  AFTER UPDATE OF phone,active,archived_at ON managers
  WHEN COALESCE(${managerPhoneSql('NEW',false)},NEW.phone) IS NOT COALESCE(${managerPhoneSql('OLD',false)},OLD.phone)
       OR (OLD.active=1 AND NEW.active<>1)
       OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
  BEGIN
    UPDATE managers SET telegram_chat_id=NULL,manager_auth_version=OLD.manager_auth_version+1
    WHERE id=NEW.id;
    DELETE FROM telegram_login_tokens WHERE role='manager' AND
      (account_id=NEW.id OR (account_id IS NULL AND substr(phone,-10)=substr(${managerPhoneSql('OLD',false)},-10)));
  END;
`);
// Payout reports use these paths by recipient or payout, not all paid orders.
// Create only once via SQLite's idempotent DDL; no maintenance timers or data rewrites.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_orders_partner_status_created
    ON orders(partner_id,status,created_at,id);
  CREATE INDEX IF NOT EXISTS idx_points_manager
    ON points(manager_id,id);
  CREATE INDEX IF NOT EXISTS idx_manager_points_rate_lookup
    ON manager_points(point_id,manager_id,active DESC,id DESC);
  CREATE INDEX IF NOT EXISTS idx_partner_payout_items_payout
    ON partner_payout_items(payout_id);
  CREATE INDEX IF NOT EXISTS idx_owner_payout_items_payout
    ON owner_payout_items(payout_id);
  CREATE INDEX IF NOT EXISTS idx_manager_commission_payout_items_payout
    ON manager_commission_payout_items(payout_id);
`);
require('./payout-reports').initializeReports(db);
// Historical threshold repair runs once; live payment/referral handlers
// remain responsible for subsequent accruals. Mark completion atomically.
runStartupBackfillOnce('owner_referral_threshold_backfill_v1',()=>{
  const count=require('./referral-policy').backfillOwnerReferrals(db,{withinTransaction:true});
  if(count)console.info('[referrals] Owner bonuses accrued at unified threshold:',count);
});
// Migration-only schema metadata must not remain resident during checkout.
startupColumnCache.clear();
// Observe SQLite's configured cache target, not actual allocated bytes.
// Read once after migration. Keep cache_size, mmap, temp_store and journal
// mode unchanged until production measurements justify a separate tuning.
function readMemoryPragma(name){
  try{const value=db.prepare('PRAGMA '+name).get()?.[name];return Number.isSafeInteger(value)?value:null;}
  catch(_){return null;}
}
const cacheSize=readMemoryPragma('cache_size'),pageSize=readMemoryPragma('page_size');
const SQLITE_MEMORY_CONFIG=Object.freeze({
  cache_size_pragma:cacheSize,page_size_bytes:pageSize,
  cache_target_kib:cacheSize===null?null:cacheSize<0?-cacheSize:pageSize===null?null:cacheSize*pageSize/1024,
  mmap_size_bytes:readMemoryPragma('mmap_size'),temp_store:readMemoryPragma('temp_store'),
});
module.exports = db;
module.exports.SQLITE_MEMORY_CONFIG=SQLITE_MEMORY_CONFIG;
module.exports.DB_PATH = DB_PATH;
module.exports.JOURNAL_MODE = JOURNAL_MODE;
