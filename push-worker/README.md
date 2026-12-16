# Push-отправитель (Cloudflare Worker)

Отправляет FCM push-уведомления при появлении новых записей в Firestore-коллекции
`notifications`. Работает на бесплатном тарифе Cloudflare, без Firebase Blaze.

## Как работает

- Cron Trigger раз в минуту (`* * * * *`) проверяет `notifications` на записи без `sent: true`.
- Для каждой записи подбирает токены из `deviceTokens` по аудитории:
  - `audience: 'admin'` → токены с `role: 'admin'`;
  - `audience: 'employee'` → токены с `role: 'employee'` и совпадающим `employeeId`
    (если `employeeId` не задан — всем сотрудникам).
- Отправляет FCM HTTP v1 с высоким приоритетом, канал `timetable`, звук по умолчанию.
- Помечает запись `sent: true` / `sentAt`. Недействительные токены удаляет из `deviceTokens`.
- `POST /trigger` — необязательный мгновенный запуск (если домен воркера доступен из сети).

## Настройка

Секрет `FIREBASE_SERVICE_ACCOUNT` — JSON-ключ сервисного аккаунта Firebase
(`firebase-adminsdk-fbsvc@justlink-task.iam.gserviceaccount.com`).
В репозиторий ключ не коммитится.

```powershell
# из папки push-worker
npx wrangler login
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT < путь\к\service-account.json
npx wrangler deploy
```

Проверка: открыть `/health` или создать тестовую запись в `notifications` и подождать
до минуты.

## Ограничения

- Домен `*.workers.dev` в некоторых сетях может быть заблокирован. На cron-доставку
  это не влияет: воркер сам обращается к Firestore и FCM со стороны Cloudflare.
- Задержка доставки — до ~1 минуты (интервал cron).
