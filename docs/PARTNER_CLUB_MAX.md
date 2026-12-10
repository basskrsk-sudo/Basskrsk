# Клуб партнёров: MAX + Telegram

## Подключение
1. Действующий бот MAX должен состоять в группе партнёров и иметь право публиковать сообщения.
2. Получите ID группы командой /chatid.
3. В личном Telegram назначенного модератора отправьте /clubmax ID. Если его личный MAX уже привязан к кабинету супер-администратора, команда доступна также в личном MAX.
4. Сервер проверяет активную группу без тестовой публикации. Настройки сохраняются только после проверки. Реальная доставка подтверждается первой согласованной публикацией.
5. Для согласования из MAX подключите личный MAX того же супер-администратора через штатный вход с подтверждением номера телефона. Не используйте ID группы как ID модератора.

## Согласование
- Один черновик для обоих мессенджеров; автоматически созданные текстовые черновики направляются модератору в личные чаты, когда MAX подключён.
- /clubpost ТЕКСТ — создать ручной текстовый черновик в MAX; в Telegram сохранён прежний диалог с возможностью добавления фото.
- /club или /club ID — показать последние пять ожидающих черновиков либо конкретный черновик; в MAX показываются только текстовые сообщения.
- Кнопки: другое поздравление (для обычной продажи), скорректировать, отклонить, опубликовать.
- В MAX после выбора корректировки отправьте /clubtext ID ТЕКСТ; /clubcancel — отменить редактирование.
- После изменения текста или получателя старая кнопка недействительна. Для ранее созданных карточек откройте /club.
- Публикация подтверждается один раз. После подтверждения сохраняются отдельные задания для Telegram и MAX, затем отправки выполняются независимо. Успех одного канала не зависит от другого.
- /clubtg, /clubmax — состояние отправок; /clubtg retry ID и /clubmax retry ID — повтор только ожидающей или явно отклонённой отправки. Неизвестный результат и активная отправка не повторяются вслепую. Проверяйте соответствующую группу.
- /clubmax off — отключить MAX.
- Фотографии пока публикуются и согласуются только через Telegram. Новых постоянных таймеров нет.
- При недоступности основного сервера Amvera данный сценарий недоступен. Автономное согласование резервных продаж в Яндекс Облаке — отдельный этап. Не подключайте группу партнёров как технический RESERVE_MAX_CHAT_ID.

## Safety
Both messengers share a persistent moderation record. Versioned approvals bind the text and destinations. Independent, durable provider claims prevent blind retries after ambiguous network results. MAX commands require the linked moderator in a private dialog. No retroactive group publication and no test post during group binding.

## Резервный контур: подготовка привязки

После установки версии с командой `/reserveclubid` отправьте её в личном MAX
назначенного модератора. Ответ содержит JSON с идентификаторами модератора,
бота и двух групп, без токенов. Скопируйте только JSON в секрет GitHub Actions
`RESERVE_CLUB_BINDING`. Уже существующий `RESERVE_MAX_BOT_TOKEN` используется
для отдельной закрытой проверки; не подменяйте технический
`RESERVE_MAX_CHAT_ID` группой партнёров.

Запустите Reserve notification private acceptance на main. В журнале
Reserve club readiness означает: binding_pending — бот и текущая подписка
проверены, привязка ещё отсутствует; binding_verified — проверены также
личный диалог, группа и заявленные права. Это не подтверждает реальную
публикацию, доставку двух webhook-подписок или работоспособность Telegram.
Старые технические проверки сохраняются отдельно и могут не пройти.
Никакие подписки, права, секреты оплаты или публикации этот сценарий не меняет.


## Резервный секрет восстановления подписки

Если старый MAX_WEBHOOK_SECRET скрыт в Amvera, не удаляйте его и не
пытайтесь извлечь. Создайте новый случайный секрет (не менее 32 символов,
только A-Z, a-z, 0-9, underscore или hyphen) в менеджере паролей. Одно и то
же значение добавьте как RESERVE_MAIN_MAX_WEBHOOK_SECRET в Amvera и GitHub
Actions Secrets. Не публикуйте значение в чатах, логах или исходниках.

После обновления Amvera основной webhook принимает прежний ключ и
дополнительный ключ восстановления. Исходная подписка при этом не
перерегистрируется. Сценарий preflight проверяет дополнительный ключ
без обработки пользовательских событий. GitHub предпочитает явно заданный
ключ восстановления. Только после успешного preflight допустим отдельный
ручной trial второй подписки.

Если при откате MAX переведён на ключ восстановления, не удаляйте его из
Amvera до подтверждённого перехода подписки на другой действующий ключ.
Не меняйте MAX_BOT_TOKEN, MAX_WEBHOOK_SECRET или существующий URL.

## Delivery diagnostics for automatic shared previews

New automatically generated shared previews have an independent, persistent
Telegram delivery state. A definite refusal is retried at most twice, with a
minimum 30-second delay (and provider retry_after when supplied, up to 10
minutes). MAX is not resent. Ambiguous results are not retried automatically;
the moderator can reopen the same draft with /club ID. /clubtg status reports
unconfirmed new previews separately from approved group publications. Historical
drafts are not replayed; no publication is made without moderator approval.
The worker is event-driven and parks when there is no due work. Service sale
HTML now escapes untrusted fields and long messages use an order/total summary.
Paid-order notices start independently of bonus/tier network calls.
