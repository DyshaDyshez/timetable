// modules/adjustments.js
// Дополнительные начисления и удержания администратора за конкретную неделю.
// Хранятся в salaryAdjustments/<employeeId>_<weekKey>.
//
// Структура документа:
// {
//   employeeId, employeeName, weekKey,
//   deductions: [{ id, label, amount }],  // ручные вычеты
//   bonuses:    [{ id, label, amount }],  // надбавки / премии
//   retouch:    { enabled, rate, count }   // ретушь: ставка за макет × кол-во
// }

export const RETOUCH_DEFAULT_RATE = 100;

export const DEDUCTION_TEMPLATES = [
    'Удержано за прогул',
    'Удержано за опоздание',
    'Удержано за порчу',
    'Штраф'
];

export const BONUS_TEMPLATES = [
    'Премия',
    'Надбавка за качество',
    'Надбавка за наставничество',
    'Бонус'
];

function makeId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return 'adj_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

function normalizeLine(line, index) {
    const amount = Number(line?.amount);
    return {
        id: line?.id || `line_${index}`,
        label: String(line?.label || '').trim(),
        amount: Number.isFinite(amount) ? Math.max(0, amount) : 0
    };
}

/** Приводит настройки к единому виду и убирает пустые строки */
export function normalizeAdjustments(data = {}) {
    const deductions = (Array.isArray(data?.deductions) ? data.deductions : [])
        .map(normalizeLine)
        .filter(line => line.amount > 0 || line.label);

    const bonuses = (Array.isArray(data?.bonuses) ? data.bonuses : [])
        .map(normalizeLine)
        .filter(line => line.amount > 0 || line.label);

    const retouchData = data?.retouch || {};
    const retouchCount = Number(retouchData.count);
    const retouchRate = Number(retouchData.rate);

    return {
        deductions,
        bonuses,
        retouch: {
            enabled: retouchData.enabled === true || (Number.isFinite(retouchCount) && retouchCount > 0),
            rate: Number.isFinite(retouchRate) ? Math.max(0, retouchRate) : RETOUCH_DEFAULT_RATE,
            count: Number.isFinite(retouchCount) ? Math.max(0, retouchCount) : 0
        }
    };
}

/** Итоги по дополнительным начислениям/удержаниям */
export function getAdjustmentTotals(data = {}) {
    const adjustments = normalizeAdjustments(data);
    const bonusesTotal = adjustments.bonuses.reduce((sum, line) => sum + line.amount, 0);
    const deductionsTotal = adjustments.deductions.reduce((sum, line) => sum + line.amount, 0);
    const retouchAmount = adjustments.retouch.enabled
        ? adjustments.retouch.rate * adjustments.retouch.count
        : 0;
    const additionsTotal = bonusesTotal + retouchAmount;

    return {
        ...adjustments,
        bonusesTotal,
        deductionsTotal,
        retouchAmount,
        additionsTotal,
        hasAny: additionsTotal > 0 || deductionsTotal > 0
    };
}

/** Создаёт новую пустую строку для редактора */
export function createAdjustmentLine(label = '') {
    return { id: makeId(), label, amount: 0 };
}

/** Готовит данные для сохранения в Firestore (только строки с суммой) */
export function toFirestoreAdjustments(data = {}) {
    const adjustments = normalizeAdjustments(data);
    return {
        deductions: adjustments.deductions.filter(line => line.amount > 0),
        bonuses: adjustments.bonuses.filter(line => line.amount > 0),
        retouch: {
            enabled: adjustments.retouch.enabled && adjustments.retouch.count > 0,
            rate: adjustments.retouch.rate,
            count: adjustments.retouch.count
        }
    };
}
