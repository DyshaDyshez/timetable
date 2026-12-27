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
    withCarryBonuses,
    toCarryBonuses,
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

test('нормализация порядка: база всегда первая, дубли/неизвестные ключи убираются', () => {
    const order = normalizePayrollRowOrder(['selfEmployment', 'percent', 'percent', 'unknown', 'bonuses']);
    assert.equal(order[0], 'base');
    assert.deepEqual(order.slice(1), ['selfEmployment', 'percent', 'bonuses', 'deductions', 'advance']);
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