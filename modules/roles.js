// modules/roles.js
// Роли сотрудников.
// Хранятся в salarySettings/<employeeId>.role как ключ (printer, retoucher, ...).
//
// canReportLayouts — может ли сотрудник сам указывать количество сделанных макетов
// в своей ведомости (employee-view).

export const EMPLOYEE_ROLES = [
    { key: 'printer',   label: 'Печатник',   icon: '🖨️', canReportLayouts: true  },
    { key: 'retoucher', label: 'Ретушёр',    icon: '🖌️', canReportLayouts: false },
    { key: 'workshop',  label: 'Мастерская', icon: '🔧', canReportLayouts: false },
    { key: 'manager',   label: 'Менеджер',   icon: '💼', canReportLayouts: false },
    { key: 'sysadmin',  label: 'Сис-админ',  icon: '🛠️', canReportLayouts: false }
];

export function getRoleByKey(key) {
    return EMPLOYEE_ROLES.find(role => role.key === key) || null;
}

export function getRoleLabel(key) {
    return getRoleByKey(key)?.label || '';
}

export function canReportLayouts(roleKey) {
    return getRoleByKey(roleKey)?.canReportLayouts === true;
}

export function isSysadminRole(roleKey) {
    return roleKey === 'sysadmin';
}
