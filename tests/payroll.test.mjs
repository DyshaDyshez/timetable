// Юнит-тесты расчётов зарплаты, надбавок и возврата авансов.
// Запуск: node tests/payroll.test.mjs

import assert from 'node:assert/strict';
import {
    calculateOrderedPayroll,
    normalizePayrollRowOrder,
    DEFAULT_PAYROLL_ROW_ORDER
} from '../modules/payroll.js';
import {
    getAdjustmentTotals,
    withComputedSelfEmployment,
    withCarryBonuses,
    toCarryBonuses,
    toFirestoreAdjustments,
    normalizeCarryBonuses,
    SELF_EMPLOYMENT_LABEL,
    SYSADMIN_BONUS_KEY
} from '../modules/adjustments.js';
import {
    ADVANCE_REPAY_WEEKS,
    getScheduledAdvanceDeduction,
    getAdvanceScheduleInfo,
    buildAdvanceRepayment
} from '../modules/advances.js';

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓', name);
    } catch (error) {
        console.error('  ✗', name);
        throw error;
    }
}

function near(actual, expected, eps = 0.01, message = '') {
    assert.ok(Math.abs(Number(actual) - expected) <= eps, `${message} expected ${expected}, got ${actual}`);
}

console.log('\n1. Порядок строк и расчёт ЗП');
const baseInput = {
    baseAmount: 15000,
    bonusesAmount: 2000,
    deductionsTotal: 1000,
    selfEmploymentAmount: 900,
    advanceDeduction: 5000,
    percentRate: 0.2
};

test('порядок по умолчанию: база → % → вычеты → надбавки → аванс → самозанятость', () => {
    assert.deepEqual(DEFAULT_PAYROLL_ROW_ORDER, ['base', 'percent', 'deductions', 'bonuses', 'advance', 'selfEmployment']);
    const r = calculateOrderedPayroll(baseInput);
    near(r.percentDeduction, 3000, 0.01, 'percent');
    near(r.netValue, 8900, 0.01, 'net');
});

test('надбавки выше процента — процент считается с надбавок', () => {
    const r = calculateOrderedPayroll({
        ...baseInput,
        rowOrder: ['base', 'bonuses', 'percent', 'deductions', 'advance', 'selfEmployment']
    });
    near(r.percentDeduction, 3400, 0.01, 'percent');
    near(r.netValue, 8500, 0.01, 'net');
});

test('вычеты выше процента — процент считается с суммы после вычетов', () => {
    const r = calculateOrderedPayroll({
        ...baseInput,
        rowOrder: ['base', 'deductions', 'percent', 'bonuses', 'advance', 'selfEmployment']
    });
    near(r.percentDeduction, 2800, 0.01, 'percent');
    near(r.netValue, 9100, 0.01, 'net');
});

test('выключенный процент (0%) не удерживает процент', () => {
    const r = calculateOrderedPayroll({ ...baseInput, percentRate: 0 });
    near(r.percentDeduction, 0);
    near(r.netValue, 11900);
});

test('аванс не уводит выплату в минус: удерживается только доступная часть', () => {
    const r = calculateOrderedPayroll({
        baseAmount: 1000,
        bonusesAmount: 0,
        deductionsTotal: 0,
        selfEmploymentAmount: 0,
        advanceDeduction: 5000,
        percentRate: 0.2
    });
    near(r.advanceDeduction, 800, 0.01, 'applied advance');
    near(r.netValue, 0, 0.01, 'net');
});

test('нормализация порядка: база первая, 6% самозанятость всегда последняя, дубли убираются', () => {
    const order = normalizePayrollRowOrder(['selfEmployment', 'percent', 'percent', 'unknown', 'bonuses']);
    assert.equal(order[0], 'base');
    assert.equal(order[order.length - 1], 'selfEmployment');
    assert.deepEqual(order.slice(1, -1), ['percent', 'bonuses', 'deductions', 'advance']);
});

test('6% самозанятость считается после вычета 20% и остальных надбавок/удержаний', () => {
    const r = calculateOrderedPayroll({
        baseAmount: 10000,
        bonusesAmount: 1000,
        deductionsTotal: 500,
        selfEmploymentAmount: 0,
        selfEmploymentRate: 0.06,
        advanceDeduction: 0,
        percentRate: 0.2
    });
    // 10000 − 2000 (20%) − 500 + 1000 = 8500 → 6% = 510 → к выплате 9010
    near(r.selfEmploymentAmount, 510, 0.01, '6% amount');
    near(r.netValue, 9010, 0.01, 'net');
    near(r.grossTotal, 11510, 0.01, 'gross');
});

test('6% самозанятость применяется финально — после удержания аванса', () => {
    const r = calculateOrderedPayroll({
        baseAmount: 10000,
        bonusesAmount: 0,
        deductionsTotal: 0,
        selfEmploymentAmount: 0,
        selfEmploymentRate: 0.06,
        advanceDeduction: 2000,
        percentRate: 0.2
    });
    // 10000 − 2000 (20%) − 2000 (аванс) = 6000 → 6% = 360 → к выплате 6360
    near(r.selfEmploymentAmount, 360, 0.01, '6% amount');
    near(r.netValue, 6360, 0.01, 'net');
});

test('без включённой строки 6% самозанятости сумма не начисляется', () => {
    const r = calculateOrderedPayroll({
        baseAmount: 10000,
        selfEmploymentAmount: 0,
        selfEmploymentRate: 0,
        advanceDeduction: 0,
        percentRate: 0.2
    });
    near(r.selfEmploymentAmount, 0);
    near(r.netValue, 8000);
});

console.log('\n2. Надбавки и перенос на следующие недели');
test('getAdjustmentTotals отделяет 6% самозанятость от обычных надбавок', () => {
    const totals = getAdjustmentTotals({
        bonuses: [
            { label: SELF_EMPLOYMENT_LABEL, amount: 900 },
            { label: 'Премия', amount: 2000 },
            { label: '% от выручки', amount: 500, key: SYSADMIN_BONUS_KEY }
        ],
        deductions: [{ label: 'Штраф', amount: 1000 }]
    });
    near(totals.bonusesTotal, 3400);
    near(totals.selfEmploymentAmount, 900);
    near(totals.regularBonusesTotal, 2500);
    near(totals.deductionsTotal, 1000);
    assert.equal(totals.selfEmploymentActive, true);
});

test('getAdjustmentTotals: строка-маркер 6% с нулевой суммой остаётся включённой', () => {
    const totals = getAdjustmentTotals({
        bonuses: [
            { label: SELF_EMPLOYMENT_LABEL, amount: 0 },
            { label: 'Премия', amount: 2000 }
        ]
    });
    assert.equal(totals.selfEmploymentActive, true);
    near(totals.selfEmploymentAmount, 0);
    near(totals.regularBonusesTotal, 2000);
    // Маркер не теряется при сохранении в Firestore
    const saved = toFirestoreAdjustments({ bonuses: totals.bonuses });
    assert.equal(saved.bonuses.some(l => l.label === SELF_EMPLOYMENT_LABEL), true);
});

test('withComputedSelfEmployment подставляет рассчитанную сумму 6% в снимок итогов и строку', () => {
    const totals = getAdjustmentTotals({
        bonuses: [
            { id: 'se1', label: SELF_EMPLOYMENT_LABEL, amount: 0 },
            { id: 'b1', label: 'Премия', amount: 2000 }
        ]
    });
    const computed = withComputedSelfEmployment(totals, 510);
    near(computed.selfEmploymentAmount, 510);
    near(computed.bonusesTotal, 2510);
    near(computed.regularBonusesTotal, 2000);
    assert.equal(computed.bonuses.find(l => l.id === 'se1').amount, 510);
    assert.equal(computed.bonuses.find(l => l.id === 'b1').amount, 2000);
});

test('toCarryBonuses переносит только ручные надбавки', () => {
    const carry = toCarryBonuses({
        bonuses: [
            { id: 'b1', label: 'Премия', amount: 1000 },
            { label: '% от выручки', amount: 500, key: SYSADMIN_BONUS_KEY },
            { label: SELF_EMPLOYMENT_LABEL, amount: 300 },
            { label: 'Нулевая', amount: 0 }
        ]
    });
    assert.deepEqual(carry.map(l => l.label), ['Премия']);
});

test('withCarryBonuses подставляет постоянные надбавки в пустую неделю', () => {
    const carry = normalizeCarryBonuses([{ id: 'b1', label: 'Премия', amount: 1000 }]);
    const effective = withCarryBonuses(null, carry);
    assert.equal(effective.bonuses.length, 1);
    assert.equal(effective.bonuses[0].amount, 1000);
    assert.equal(withCarryBonuses(null, []), null);
});

test('withCarryBonuses сохраняет спец-строки и не перебивает собственные ручные надбавки недели', () => {
    const carry = [{ id: 'c1', label: 'Премия', amount: 1000 }];
    const withSpecial = withCarryBonuses({
        bonuses: [{ label: '% от выручки', amount: 500, key: SYSADMIN_BONUS_KEY }]
    }, carry);
    assert.deepEqual(withSpecial.bonuses.map(l => l.label), ['Премия', '% от выручки']);

    const withOwn = withCarryBonuses({
        bonuses: [{ id: 'own', label: 'Другая', amount: 700 }]
    }, carry);
    assert.deepEqual(withOwn.bonuses.map(l => l.label), ['Другая']);
});

console.log('\n3. Возврат аванса за 4 недели');
test('аванс 20 000 ₽ гасится за 4 выплаты по 5 000 ₽', () => {
    let adv = { id: 'a1', amount: 20000, remainingAmount: 20000, repaymentWeeksPaid: 0, createdAt: '2026-01-01' };
    for (let week = 1; week <= 4; week++) {
        const due = getScheduledAdvanceDeduction([adv]).totalDue;
        near(due, 5000, 0.01, `week ${week} due`);
        const rep = buildAdvanceRepayment([adv], due, { scheduled: true });
        adv = { ...adv, ...rep.updates[0] };
        assert.equal(adv.repaymentWeeksPaid, week);
    }
    assert.equal(adv.status, 'repaid');
    near(adv.remainingAmount, 0);
});

test('сумма с копейками (10 001 ₽) не оставляет хвоста после 4 недель', () => {
    let adv = { id: 'odd', amount: 10001, remainingAmount: 10001, repaymentWeeksPaid: 0, createdAt: '2026-01-01' };
    const dues = [];
    for (let week = 1; week <= 4; week++) {
        const due = getScheduledAdvanceDeduction([adv]).totalDue;
        dues.push(due);
        const rep = buildAdvanceRepayment([adv], due, { scheduled: true });
        adv = { ...adv, ...rep.updates[0] };
    }
    near(dues[0], 2500.25);
    near(dues[3], 2500.25);
    assert.equal(adv.status, 'repaid');
});

test('несколько авансов возвращаются параллельно: 25% по каждому', () => {
    const advances = [
        { id: 'm1', amount: 4000, remainingAmount: 4000, repaymentWeeksPaid: 0, createdAt: '2026-01-01' },
        { id: 'm2', amount: 8000, remainingAmount: 8000, repaymentWeeksPaid: 0, createdAt: '2026-01-02' }
    ];
    const due = getScheduledAdvanceDeduction(advances).totalDue;
    near(due, 3000);
    const rep = buildAdvanceRepayment(advances, due, { scheduled: true });
    assert.equal(rep.allocations.length, 2);
    near(rep.allocations[0].amount, 1000);
    near(rep.allocations[1].amount, 2000);
    assert.equal(rep.applied, 3000);
});

test('досрочное погашение: сумма сверх 25% распределяется на остатки', () => {
    const advances = [
        { id: 'e1', amount: 10000, remainingAmount: 10000, repaymentWeeksPaid: 0, createdAt: '2026-01-01' },
        { id: 'e2', amount: 5000, remainingAmount: 5000, repaymentWeeksPaid: 0, createdAt: '2026-01-02' }
    ];
    const due = getScheduledAdvanceDeduction(advances).totalDue; // 2500 + 1250 = 3750
    near(due, 3750);
    const rep = buildAdvanceRepayment(advances, 15000, { scheduled: true });
    near(rep.applied, 15000);
    assert.equal(rep.allocations.length, 2);
    assert.equal(rep.updates.every(u => u.status === 'repaid'), true);
    assert.equal(rep.updates.every(u => u.remainingAmount === 0), true);
    assert.equal(rep.updates[0].repaymentWeeksPaid, 1);
    assert.equal(rep.updates[1].repaymentWeeksPaid, 1);
});

test('ручной режим (система выключена) гасит остатки по порядку', () => {
    const advances = [
        { id: 'r1', amount: 5000, remainingAmount: 5000, repaymentWeeksPaid: 0, createdAt: '2026-01-01' },
        { id: 'r2', amount: 5000, remainingAmount: 5000, repaymentWeeksPaid: 0, createdAt: '2026-01-02' }
    ];
    const rep = buildAdvanceRepayment(advances, 7000, { scheduled: false });
    near(rep.allocations[0].amount, 5000);
    near(rep.allocations[1].amount, 2000);
    assert.equal(rep.allocations[0].weeksPaidAfter, 0);
});

test('getAdvanceScheduleInfo показывает взнос, остаток и число недель', () => {
    const info = getAdvanceScheduleInfo({ amount: 20000, remainingAmount: 15000, repaymentWeeksPaid: 1 });
    assert.equal(info.weeksTotal, ADVANCE_REPAY_WEEKS);
    assert.equal(info.weeksPaid, 1);
    assert.equal(info.weeksLeft, 3);
    near(info.installment, 5000);
    near(info.nextDue, 5000);
});

console.log(`\nВсе тесты пройдены: ${passed}\n`);