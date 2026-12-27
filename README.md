# Табель и зарплата

Веб-приложение (GitHub Pages) + мобильная оболочка Capacitor для учёта посещаемости, графика и расчёта зарплаты.

## Основные страницы

- `index.html` — список сотрудников и управление ими (админ).
- `admin-dashboard.html` — зарплата по неделям, посещаемость, расписание, настройки.
- `employee-view.html` — личная страница сотрудника: расчёт за неделю, запрос ЗП, авансы, расписание.
- `checkin.html` — отметка «Пришёл / Ушёл» (после отметки возвращает на `employee-view.html`).
- `mobile.html` — вход сотрудника (PIN) и администратора (Firebase Auth), авто-вход в приложении.

## Общие модули (`modules/`)

- `calculator.js` — базовая оплата по дням/часам, переработка, воскресенье.
- `adjustments.js` — вычеты, надбавки, ретушь, самозанятость, перенос ручных надбавок (`carryBonuses`).
- `deductions.js` — процент вычета и база для него.
- `payroll.js` — последовательный расчёт по перемещаемым строкам; порядок строк влияет на процент.
- `advances.js` — возврат аванса за 4 недели по 25%, досрочное погашение, график платежей.
- `notifications.js` / `notification-center.js` — уведомления в Firestore и центр уведомлений.
- `payslip.js` — PNG-ведомость для Битрикс24.

## Основные коллекции Firestore

- `salaryEmployees/<id>` — сотрудник (`name`, `pin`, `approved`, `role` и т.д.).
- `salarySettings/<employeeId>` — индивидуальные настройки:
  - `payType`, `hourlyRate`, `rDay`, `rExtra`, `rOt1`, `rOt2`, `otLimit`;
  - `deductRate` (в процентах), `deductionDisabled`;
  - `rowOrder` — порядок строк расчёта;
  - `advanceRepay4Weeks` — система вычета аванса 25% (по умолчанию включена);
  - `carryBonuses`, `carryBonusesSourceWeek` — ручные надбавки, переносимые на следующие недели.
- `salaryAdjustments/<employeeId>_<weekKey>` — вычеты/надбавки/ретушь за конкретную неделю.
- `salaryRequests/<id>` — запросы и выплаты ЗП (`status`, `paidAmount`, `deductAmount`, `advanceAllocations`, `earlyRepayment`, ...).
- `salaryAdvances/<id>` — выданные авансы (`amount`, `remainingAmount`, `repaymentWeeksPaid`, `repaymentWeeksTotal`, `status`).
- `salaryAdvanceRequests/<id>` — запросы на аванс.
- `attendance/<id>` — отметки прихода/ухода.
- `settings/bitrix24` — общие настройки админки (ведомость картинкой, вычет аванса в таблице, вид посещаемости, показ пункта «Переработка»).

## Тесты

```bash
node tests/payroll.test.mjs
```

Покрыты: порядок строк и влияние на процент, лимит удержания аванса, перенос ручных надбавок, 4-недельный график возврата аванса (включая копейки, несколько авансов и досрочное погашение).

## Примечание по версиям

При изменении подключаемых `.js`-файлов обновляйте query-версию в импортах и `<script>`/`modulepreload` (например `?v=20261224a`), чтобы браузеры и мобильный WebView не держали старый кэш.