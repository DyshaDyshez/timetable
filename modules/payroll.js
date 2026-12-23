// modules/payroll.js
// Единый расчёт зарплаты по перемещаемым строкам.
//
// Каждая строка — операция над текущей суммой, поэтому порядок строк влияет
// на итог. По умолчанию:
//   Основная ЗП → Вычет % → Вычеты → Надбавки → −Аванс → +6% Самозанятость
// Если надбавки/аванс перенести ВЫШЕ строки «Вычет %», процент будет считаться
// уже с их учётом. Если вычеты перенести выше процента — процент считается
// с суммы после вычетов.

export const PAYROLL_ROW_KEYS = ['base', 'percent', 'deductions', 'bonuses', 'advance', 'selfEmployment'];

export const DEFAULT_PAYROLL_ROW_ORDER = ['base', 'percent', 'deductions', 'bonuses', 'advance', 'selfEmployment'];

export const PAYROLL_ROW_LABELS = {
    base: 'Основная ЗП',
    percent: 'Вычет %',
    deductions: 'Вычеты',
    bonuses: 'Надбавки',
    advance: 'Возврат аванса',
    selfEmployment: '6% САМОЗАНЯТОСТЬ'
};

const ROW_ALIASES = {
    base: 'base',
    salary: 'base',
    percent: 'percent',
    tax: 'percent',
    deductpercent: 'percent',
    deductions: 'deductions',
    deduction: 'deductions',
    bonuses: 'bonuses',
    bonus: 'bonuses',
    advance: 'advance',
    selfemployment: 'selfEmployment',
    self_employment: 'selfEmployment',
    self: 'selfEmployment'
};

export function normalizePayrollRowOrder(order) {
    const source = Array.isArray(order) ? order : [];
    const result = [];
    for (const raw of source) {
        const key = ROW_ALIASES[String(raw || '').toLowerCase()];
        if (!key || !PAYROLL_ROW_KEYS.includes(key) || result.includes(key)) continue;
        result.push(key);
    }
    // «Основная ЗП» всегда первая — она задаёт базу расчёта.
    const baseIndex = result.indexOf('base');
    if (baseIndex > 0) result.splice(baseIndex, 1);
    if (!result.includes('base')) result.unshift('base');
    for (const key of DEFAULT_PAYROLL_ROW_ORDER) {
        if (!result.includes(key)) result.push(key);
    }
    // base должен быть строго первым
    return ['base', ...result.filter(key => key !== 'base')];
}

function roundMoney(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.round((n + Number.EPSILON) * 100) / 100;
}

function clampRate(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n)) return 0;
    return Math.min(Math.max(n, 0), 1);
}

/**
 * Последовательный расчёт по строкам.
 * Если удержание аванса не помещается в сумму к выплате, фактически
 * удерживается только доступная часть (бинарный поиск), чтобы итог не ушёл
 * в минус, а долг не списался больше выплаченного.
 */
export function calculateOrderedPayroll({
    baseAmount = 0,
    bonusesAmount = 0,
    deductionsTotal = 0,
    selfEmploymentAmount = 0,
    advanceDeduction = 0,
    percentRate = 0,
    rowOrder = DEFAULT_PAYROLL_ROW_ORDER
} = {}) {
    const order = normalizePayrollRowOrder(rowOrder);
    const base = Math.max(0, Number(baseAmount) || 0);
    const bonuses = Math.max(0, Number(bonusesAmount) || 0);
    const deductions = Math.max(0, Number(deductionsTotal) || 0);
    const selfEmployment = Math.max(0, Number(selfEmploymentAmount) || 0);
    const requestedAdvance = Math.max(0, Number(advanceDeduction) || 0);
    const rate = clampRate(percentRate);

    const run = (advanceToApply) => {
        let running = 0;
        let percentDeduction = 0;
        let percentBase = 0;
        let actualAdvance = 0;
        const steps = [];

        for (const key of order) {
            const before = running;
            let amount = 0; // положительное = начисление, отрицательное = удержание

            switch (key) {
                case 'base':
                    amount = base;
                    running += base;
                    break;
                case 'percent':
                    percentBase = Math.max(0, running);
                    percentDeduction = roundMoney(percentBase * rate);
                    amount = -percentDeduction;
                    running -= percentDeduction;
                    break;
                case 'deductions':
                    amount = -deductions;
                    running -= deductions;
                    break;
                case 'bonuses':
                    amount = bonuses;
                    running += bonuses;
                    break;
                case 'advance':
                    actualAdvance = roundMoney(Math.max(0, advanceToApply));
                    amount = -actualAdvance;
                    running -= actualAdvance;
                    break;
                case 'selfEmployment':
                    amount = selfEmployment;
                    running += selfEmployment;
                    break;
                default:
                    break;
            }

            steps.push({
                key,
                before: roundMoney(before),
                after: roundMoney(running),
                amount: roundMoney(amount)
            });
        }

        const rawNet = roundMoney(running);
        return {
            rawNet,
            netValue: Math.max(0, rawNet),
            percentDeduction: roundMoney(percentDeduction),
            percentBase: roundMoney(percentBase),
            advanceApplied: roundMoney(actualAdvance),
            steps
        };
    };

    let result = run(requestedAdvance);

    // Аванс не может увести выплату в минус: подбираем максимально возможную
    // сумму удержания аванса, при которой итог остаётся >= 0.
    if (result.rawNet < -0.005 && requestedAdvance > 0) {
        let lo = 0;
        let hi = requestedAdvance;
        for (let i = 0; i < 28; i++) {
            const mid = (lo + hi) / 2;
            const test = run(mid);
            if (test.rawNet >= -0.005) lo = mid;
            else hi = mid;
        }
        const safeAdvance = Math.max(0, Math.floor(lo * 100) / 100);
        result = run(safeAdvance);
    }

    const grossTotal = roundMoney(base + bonuses + selfEmployment);

    return {
        rowOrder: order,
        baseAmount: roundMoney(base),
        grossTotal,
        netValue: result.netValue,
        rawNet: result.rawNet,
        percentRate: rate,
        percentRatePercent: Math.round(rate * 10000) / 100,
        percentDeduction: result.percentDeduction,
        percentBase: result.percentBase,
        deductionsTotal: roundMoney(deductions),
        bonusesAmount: roundMoney(bonuses),
        bonusesTotal: roundMoney(bonuses + selfEmployment),
        selfEmploymentAmount: roundMoney(selfEmployment),
        advanceRequested: roundMoney(requestedAdvance),
        advanceDeduction: result.advanceApplied,
        steps: result.steps
    };
}
