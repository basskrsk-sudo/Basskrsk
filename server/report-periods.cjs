'use strict';
const KRASNOYARSK_OFFSET_MS=7*60*60*1000;
const DAY_MS=24*60*60*1000;
function pad(value) { return String(value).padStart(2, '0'); }

function localDateKeyFromMs(localMs) {
  const date = new Date(localMs);
  return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
}

function previousCompletedWeek(now = new Date()) {
  const localNow = new Date(now.getTime() + KRASNOYARSK_OFFSET_MS);
  const dayFromMonday = (localNow.getUTCDay() + 6) % 7;
  const currentMondayLocal = Date.UTC(
    localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate() - dayFromMonday
  );
  const startLocal = currentMondayLocal - 7 * DAY_MS;
  const endLocalExclusive = currentMondayLocal;
  return {
    start_local: localDateKeyFromMs(startLocal),
    end_local: localDateKeyFromMs(endLocalExclusive - DAY_MS),
    previous_start_local: localDateKeyFromMs(startLocal - 7 * DAY_MS),
    previous_end_local: localDateKeyFromMs(startLocal - DAY_MS),
    start_utc: new Date(startLocal - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
    end_utc_exclusive: new Date(endLocalExclusive - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
    previous_start_utc: new Date(startLocal - 7 * DAY_MS - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
    previous_end_utc_exclusive: new Date(startLocal - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
  };
}

// Произвольный период по локальным (красноярским) датам ГГГГ-ММ-ДД, обе
// включительно. Проверяет формат и границы, бросает Error с понятным текстом —
// маршрут отдаёт его администратору как есть. «Предыдущий» период для сравнения
// — окно той же длины непосредственно перед выбранным.
const MAX_PERIOD_DAYS = 31;

function customPeriod(startLocal, endLocal) {
  const format = /^\d{4}-\d{2}-\d{2}$/;
  if (!format.test(startLocal) || !format.test(endLocal)) {
    throw new Error('Укажите даты периода в формате ГГГГ-ММ-ДД');
  }
  const startMs = Date.parse(startLocal + 'T00:00:00Z');
  const endMs = Date.parse(endLocal + 'T00:00:00Z');
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) throw new Error('Некорректные даты периода');
  if (endMs < startMs) throw new Error('Дата окончания периода раньше даты начала');
  const days = Math.round((endMs - startMs) / DAY_MS) + 1;
  if (days > MAX_PERIOD_DAYS) {
    throw new Error('Период не может быть длиннее ' + MAX_PERIOD_DAYS + ' дня — для более длинных интервалов формируйте отчёт по частям');
  }
  const todayLocalMs = Date.parse(localDateKeyFromMs(Date.now() + KRASNOYARSK_OFFSET_MS) + 'T00:00:00Z');
  if (endMs > todayLocalMs) throw new Error('Период не может выходить за пределы сегодняшнего дня');
  const endExclusiveMs = endMs + DAY_MS;
  return {
    start_local: startLocal,
    end_local: endLocal,
    previous_start_local: localDateKeyFromMs(startMs - days * DAY_MS),
    previous_end_local: localDateKeyFromMs(startMs - DAY_MS),
    start_utc: new Date(startMs - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
    end_utc_exclusive: new Date(endExclusiveMs - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
    previous_start_utc: new Date(startMs - days * DAY_MS - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
    previous_end_utc_exclusive: new Date(startMs - KRASNOYARSK_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' '),
  };
}

module.exports={previousCompletedWeek,customPeriod};
