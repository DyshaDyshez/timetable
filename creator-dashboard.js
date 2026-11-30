import { firebaseConfig } from './config.js';
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { 
    getFirestore, collection, doc, getDocs, setDoc, updateDoc, query, where
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { 
    getAuth, onAuthStateChanged, signOut, createUserWithEmailAndPassword 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);

let allCompanies = [];
let allAdmins = [];

// Проверка на Создателя
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.href = 'index.html'; return; }
    
    const pSnap = await getDocs(query(collection(db, 'adminUsers'), where('email', '==', user.email)));
    if (pSnap.empty || pSnap.docs[0].data().role !== 'creator') {
        alert('⛔ Доступ только для Создателя');
        window.location.href = 'admin-dashboard.html';
        return;
    }
    loadData();
});

async function loadData() {
    // Загружаем компании
    const compSnap = await getDocs(collection(db, 'companies'));
    allCompanies = [];
    compSnap.forEach(d => allCompanies.push({ id: d.id, ...d.data() }));

    // Загружаем всех админов
    const admSnap = await getDocs(collection(db, 'adminUsers'));
    allAdmins = [];
    admSnap.forEach(d => allAdmins.push({ id: d.id, ...d.data() }));

    renderCompanies();
}

function renderCompanies() {
    const grid = document.getElementById('companiesGrid');
    if (allCompanies.length === 0) {
        grid.innerHTML = '<div style="grid-column: 1 / -1; text-align: center; color: var(--mut);">Нет компаний. Создайте первую!</div>';
        return;
    }

    grid.innerHTML = allCompanies.map(c => {
        const adminsCount = allAdmins.filter(a => a.companyId === c.id).length;
        
        return `
            <div class="company-card">
                <div>
                    <h3>${c.name}</h3>
                    <div class="comp-id">ID: ${c.id}</div>
                </div>
                <div class="comp-stats">
                    <span>👤 Админов: <b>${adminsCount}</b></span>
                    <span>⚙️ Тип: ${c.settings?.payType === 'hourly' ? 'Почасовка' : 'По дням'}</span>
                </div>
                <div class="card-actions">
                    <button class="btn-settings" onclick="window.openSettings('${c.id}')">⚙️ Настройки</button>
                    <button class="btn-add-admin" onclick="window.openAdminModal('${c.id}', '${c.name.replace(/'/g, "\\'")}')">👤 + Админ</button>
                </div>
            </div>
        `;
    }).join('');
}

// Создание компании
document.getElementById('createCompanyBtn').onclick = async () => {
    const name = document.getElementById('newCompanyName').value.trim();
    if (!name) return alert('Введите название');

    const docRef = doc(collection(db, 'companies'));
    await setDoc(docRef, { 
        name, 
        createdAt: new Date().toISOString(),
        settings: {
            payType: 'daily', hourlyRate: 500, minHours: 1, hpd: 8,
            rDay: 3000, rExtra: 3500, rOt1: 400, rOt2: 800, otLimit: 5,
            deductRate: 0, sundayBonusEnabled: false, sundayBonusAmount: 1000
        }
    });
    document.getElementById('newCompanyName').value = '';
    loadData();
};

// Открытие модалки настроек
window.openSettings = (companyId) => {
    const c = allCompanies.find(x => x.id === companyId);
    if (!c) return;

    document.getElementById('modalCompanyName').textContent = 'Настройки: ' + c.name;
    document.getElementById('editCompanyId').value = c.id;

    const s = c.settings || {};
    document.getElementById('set_payType').value = s.payType || 'daily';
    document.getElementById('set_hourlyRate').value = s.hourlyRate || 500;
    document.getElementById('set_minHours').value = s.minHours || 1;
    document.getElementById('set_hpd').value = s.hpd || 8;
    document.getElementById('set_rDay').value = s.rDay || 3000;
    document.getElementById('set_rExtra').value = s.rExtra || 3500;
    document.getElementById('set_rOt1').value = s.rOt1 || 400;
    document.getElementById('set_rOt2').value = s.rOt2 || 800;
    document.getElementById('set_otLimit').value = s.otLimit || 5;
    document.getElementById('set_deductRate').value = (s.deductRate || 0) * 100;
    document.getElementById('set_sundayBonusEnabled').value = s.sundayBonusEnabled ? 'true' : 'false';
    document.getElementById('set_sundayBonusAmount').value = s.sundayBonusAmount || 1000;

    document.getElementById('settingsModal').classList.add('active');
};

// Сохранение настроек
document.getElementById('saveSettingsBtn').onclick = async () => {
    const companyId = document.getElementById('editCompanyId').value;
    const val = (id) => parseFloat(document.getElementById(id).value) || 0;

    const newSettings = {
        payType: document.getElementById('set_payType').value,
        hourlyRate: val('set_hourlyRate'),
        minHours: val('set_minHours'),
        hpd: val('set_hpd'),
        rDay: val('set_rDay'),
        rExtra: val('set_rExtra'),
        rOt1: val('set_rOt1'),
        rOt2: val('set_rOt2'),
        otLimit: val('set_otLimit'),
        deductRate: val('set_deductRate') / 100, // Переводим % обратно в дробь
        sundayBonusEnabled: document.getElementById('set_sundayBonusEnabled').value === 'true',
        sundayBonusAmount: val('set_sundayBonusAmount')
    };

    try {
        await updateDoc(doc(db, 'companies', companyId), { settings: newSettings });
        alert('✅ Настройки сохранены');
        document.getElementById('settingsModal').classList.remove('active');
        loadData();
    } catch (e) { alert('Ошибка: ' + e.message); }
};

// Открытие модалки добавления админа
window.openAdminModal = (companyId, companyName) => {
    document.getElementById('adminCompanyId').value = companyId;
    document.getElementById('adminModalCompName').textContent = 'Компания: ' + companyName;
    document.getElementById('newAdminEmail').value = '';
    document.getElementById('newAdminPassword').value = '';

    // Отрисовываем список текущих админов этой компании
    const compAdmins = allAdmins.filter(a => a.companyId === companyId);
    const listEl = document.getElementById('companyAdminsList');
    if (compAdmins.length === 0) {
        listEl.innerHTML = '<div style="color:var(--mut); font-size:0.8rem;">Пока нет админов</div>';
    } else {
        listEl.innerHTML = compAdmins.map(a => `
            <div class="admin-item">
                <span>👤 ${a.email}</span>
                <span class="badge">${a.role || 'admin'}</span>
            </div>
        `).join('');
    }

    window.switchAdminTab('new'); // Сбрасываем вкладку
    document.getElementById('adminModal').classList.add('active');
};

// Создание админа
document.getElementById('createAdminBtn').onclick = async () => {
    const email = document.getElementById('newAdminEmail').value.trim();
    const password = document.getElementById('newAdminPassword').value;
    const companyId = document.getElementById('adminCompanyId').value;

    if (!email || password.length < 6) {
        return alert('Заполните email и пароль (от 6 символов)');
    }

    const btn = document.getElementById('createAdminBtn');
    btn.disabled = true; btn.textContent = '⏳ Создание...';

    try {
        // Создаем вторичное приложение, чтобы не разлогинить Создателя
        const secondaryApp = initializeApp(firebaseConfig, "Secondary" + Date.now());
        const secondaryAuth = getAuth(secondaryApp);

        // Создаем пользователя в Auth
        const userCredential = await createUserWithEmailAndPassword(secondaryAuth, email, password);
        const newUid = userCredential.user.uid;

        // Записываем профиль в базу
        await setDoc(doc(db, 'adminUsers', newUid), {
            email: email,
            companyId: companyId,
            role: 'admin',
            createdAt: new Date().toISOString()
        });

        await deleteApp(secondaryApp); // Удаляем временное приложение

        alert(`✅ Админ ${email} создан!`);
        document.getElementById('adminModal').classList.remove('active');
        loadData();
    } catch (error) {
        if (error.code === 'auth/email-already-in-use') {
            alert('⚠️ Этот email уже зарегистрирован в системе!\n\nПереключаю на вкладку "Существующий". Вам нужно ввести UID этого пользователя из Firebase Console.');
            window.switchAdminTab('link');
            document.getElementById('existingAdminEmail').value = email;
        } else {
            alert('Ошибка: ' + error.message);
        }
    } finally {
        btn.disabled = false; btn.textContent = '👤 Создать админа';
    }
};

window.switchAdminTab = (tab) => {
    const btnNew = document.getElementById('tabNewAdmin');
    const btnLink = document.getElementById('tabLinkAdmin');
    const blockNew = document.getElementById('adminCreateBlock');
    const blockLink = document.getElementById('adminLinkBlock');

    if (tab === 'new') {
        btnNew.style.background = 'var(--teal)'; btnNew.style.color = '#000'; btnNew.style.borderColor = 'var(--teal)';
        btnLink.style.background = 'transparent'; btnLink.style.color = 'var(--txt)'; btnLink.style.borderColor = 'var(--line)';
        blockNew.style.display = 'block';
        blockLink.style.display = 'none';
    } else {
        btnNew.style.background = 'transparent'; btnNew.style.color = 'var(--txt)'; btnNew.style.borderColor = 'var(--line)';
        btnLink.style.background = 'var(--teal)'; btnLink.style.color = '#000'; btnLink.style.borderColor = 'var(--teal)';
        blockNew.style.display = 'none';
        blockLink.style.display = 'block';
    }
};

// Логика привязки существующего
document.getElementById('linkAdminBtn').onclick = async () => {
    const uid = document.getElementById('existingAdminUid').value.trim();
    const email = document.getElementById('existingAdminEmail').value.trim();
    const companyId = document.getElementById('adminCompanyId').value;

    if (!uid || !email) return alert('Заполните UID и Email');

    const btn = document.getElementById('linkAdminBtn');
    btn.disabled = true; btn.textContent = '⏳ Привязка...';

    try {
        await setDoc(doc(db, 'adminUsers', uid), {
            email: email,
            companyId: companyId,
            role: 'admin',
            createdAt: new Date().toISOString()
        }, { merge: true });

        alert(`✅ Пользователь ${email} успешно привязан к компании!`);
        document.getElementById('adminModal').classList.remove('active');
        loadData();
    } catch (e) {
        alert('Ошибка: ' + e.message);
    } finally {
        btn.disabled = false; btn.textContent = '🔗 Привязать к компании';
    }
};