const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;
const isVercel = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
const isHttpsDeploy = isVercel || process.env.NODE_ENV === 'production';
const HOST = process.env.HOST || (isHttpsDeploy ? '0.0.0.0' : '127.0.0.1');
// Se outras pessoas podem alcançar o sistema, ele exige segredos próprios e não aceita a senha padrão.
const isExposed = isHttpsDeploy || !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const DEFAULT_PASSWORD = '123456';
// Demonstração aberta: na Vercel, sem nenhuma das duas variáveis, qualquer pessoa entra com a senha padrão.
// Só serve para dados fictícios. Definir as duas variáveis volta a proteger o acesso.
const isOpenDemo = isVercel && !process.env.DEMO_PASSWORD && !process.env.SESSION_SECRET;
const usesDefaults = !isExposed || isOpenDemo;
const DEMO_PASSWORD = usesDefaults ? DEFAULT_PASSWORD : String(process.env.DEMO_PASSWORD || '');
// Com a senha pública, a chave fixa não abre nada que já não esteja aberto.
const SESSION_SECRET = process.env.SESSION_SECRET || (usesDefaults ? 'chave-publica-sem-valor-de-segredo' : '');

if (!usesDefaults) {
  const missing = [];
  if (SESSION_SECRET.length < 32) missing.push('SESSION_SECRET (mínimo de 32 caracteres)');
  if (DEMO_PASSWORD.length < 10) missing.push('DEMO_PASSWORD (mínimo de 10 caracteres)');
  if (missing.length) throw new Error(`Defina antes de abrir o sistema para outras pessoas: ${missing.join(' e ')}.`);
}

// Na Vercel só a pasta temporária aceita gravação, e o conteúdo dela é descartado de tempos em tempos.
const DATA_DIR = process.env.SENTINELA_DATA_DIR ? path.resolve(process.env.SENTINELA_DATA_DIR)
  : isVercel ? path.join(os.tmpdir(), 'sentinela-data') : path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

app.disable('x-powered-by');
// O proxy HTTPS informa o protocolo e o endereço de quem acessa.
if (isHttpsDeploy) app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use((req, _res, next) => {
  req.body = req.body ?? {};
  next();
});

const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: isHttpsDeploy, maxAge: 1000 * 60 * 60 * 8 };
if (isVercel) {
  // Cada instância tem memória própria, então a sessão viaja em um cookie assinado.
  app.use(require('cookie-session')({ name: 'sentinela', secret: SESSION_SECRET, ...cookieOptions }));
} else {
  app.use(session({ secret: SESSION_SECRET, resave: false, saveUninitialized: false, cookie: cookieOptions }));
}

app.use(express.static(path.join(__dirname, 'public')));

// Cada login recebe uma sessão nova, o que impede a fixação de sessão.
function startSession(req, user) {
  if (isVercel) {
    req.session = { user };
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => req.session.regenerate(error => {
    if (error) return reject(error);
    req.session.user = user;
    resolve();
  }));
}

function endSession(req) {
  if (isVercel) {
    req.session = null;
    return Promise.resolve();
  }
  return new Promise(resolve => req.session.destroy(() => resolve()));
}

// Limite de tentativas de login, contado por instância.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LIMIT_PER_ACCOUNT = 10;
const LOGIN_LIMIT_PER_ADDRESS = 50;
const loginAttempts = new Map();

function countLoginAttempt(key, limit) {
  const now = Date.now();
  if (loginAttempts.size > 5000) {
    for (const [other, entry] of loginAttempts) if (entry.resetAt <= now) loginAttempts.delete(other);
  }
  let entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) entry = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
  entry.count += 1;
  loginAttempts.set(key, entry);
  return entry.count > limit;
}

function nowIso() {
  return new Date().toISOString();
}

function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function readDb() {
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeDb(db) {
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

function sanitizeCpf(cpf = '') {
  return String(cpf).replace(/\D/g, '');
}

function sanitizeCep(cep = '') {
  return String(cep).replace(/\D/g, '');
}

function patientFields(body = {}) {
  return {
    name: String(body.name || '').trim().slice(0, 150),
    cpf: sanitizeCpf(body.cpf),
    email: String(body.email || '').trim().toLowerCase().slice(0, 180),
    birthDate: String(body.birthDate || '').trim(),
    gender: ['masculino', 'feminino', 'nao_informado'].includes(body.gender) ? body.gender : 'nao_informado',
    phone: String(body.phone || '').trim().slice(0, 30),
    address: {
      cep: sanitizeCep(body.cep),
      street: String(body.street || '').trim().slice(0, 160),
      number: String(body.number || '').trim().slice(0, 30),
      neighborhood: String(body.neighborhood || '').trim().slice(0, 100),
      city: String(body.city || '').trim().slice(0, 100),
      state: String(body.state || '').trim().toUpperCase().slice(0, 2),
      complement: String(body.complement || '').trim().slice(0, 160)
    }
  };
}

// `current` é o cadastro antes da alteração: dados antigos inválidos só são cobrados se forem trocados.
function patientValidationError(db, patient, current = null) {
  if (!patient.name || patient.cpf.length !== 11) return 'Informe nome completo e CPF com 11 dígitos.';
  if (patient.cpf !== current?.cpf && !isValidCpf(patient.cpf)) return 'CPF inválido. Confira os números digitados.';
  if (patient.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(patient.email)) return 'E-mail inválido.';
  if (patient.birthDate && patient.birthDate !== current?.birthDate && !isBirthDate(patient.birthDate)) return 'Data de nascimento inválida.';
  if (patient.address.cep && patient.address.cep.length !== 8) return 'CEP deve ter 8 dígitos.';
  if (db.patients.some(p => p.id !== current?.id && p.cpf === patient.cpf)) return 'Este CPF já está cadastrado.';
  if (patient.email && db.patients.some(p => p.id !== current?.id && p.email === patient.email)) return 'Este e-mail já está cadastrado.';
  return null;
}

function publicPatient(patient) {
  if (!patient) return null;
  const { passwordHash, ...safe } = patient;
  return safe;
}

function publicProfessional(prof) {
  if (!prof) return null;
  const { passwordHash, ...safe } = prof;
  return safe;
}

function requireAuth(req, res, next) {
  if (req.session.user?.type !== 'professional') return res.status(401).json({ error: 'Não autenticado.' });
  const professional = readDb().professionals.find(p => p.id === req.session.user.id && p.active !== false);
  if (!professional) return res.status(401).json({ error: 'Conta profissional indisponível.' });
  req.session.user.role = professional.role;
  req.session.user.doctorId = professional.doctorId || null;
  next();
}

function allowRoles(...roles) {
  return (req, res, next) => requireAuth(req, res, () => {
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'Acesso não autorizado para este perfil.' });
    }
    next();
  });
}

// Quem pode ver listagens com dados de pacientes e quem pode ver conteúdo clínico.
const CARE_ROLES = ['medico', 'triagem', 'atendimento', 'admin'];
const CLINICAL_ROLES = ['medico', 'admin'];

const SURGERY_STATUSES = ['aguardando_avaliacao', 'exames_pre_operatorios', 'autorizada', 'agendamento_hospitalar', 'agendada', 'concluida', 'cancelada'];

const REQUEST_TRANSITIONS = {
  pendente: ['em_analise', 'aprovada', 'recusada'],
  em_analise: ['aprovada', 'recusada'],
  aprovada: ['entregue', 'recusada'],
  entregue: [],
  recusada: []
};

// Devolve o número inteiro (>= min) ou null. Texto vazio, booleanos e listas não contam como número.
function wholeNumber(value, min) {
  const isNumeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  const number = isNumeric ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= min ? number : null;
}

const PRIORITIES = ['vermelho', 'amarelo', 'verde', 'azul'];
const AWAITING_TRIAGE = ['aguardando_triagem', 'em_triagem'];
const QUEUE_ENTRY_STAGES = ['aguardando_triagem', 'aguardando_medico'];
const QUEUE_STAGES = ['aguardando_triagem', 'em_triagem', 'aguardando_medico', 'chamado', 'em_consulta', 'finalizado'];
const APPOINTMENT_STATUSES = ['confirmada', 'aguardando_autorizacao', 'em_consulta', 'concluida', 'cancelada'];

// Data "AAAA-MM-DD" no fuso do hospital.
function hospitalDate(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(date);
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function isBookingDate(value) {
  return isCalendarDate(value) && value >= hospitalDate();
}

function isBirthDate(value) {
  const today = hospitalDate();
  return isCalendarDate(value) && value <= today && value >= `${Number(today.slice(0, 4)) - 130}${today.slice(4)}`;
}

function isValidCpf(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  return [9, 10].every(size => {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Number(cpf[i]) * (size + 1 - i);
    return (sum * 10) % 11 % 10 === Number(cpf[size]);
  });
}

function destinationText(value) {
  return typeof value === 'string' ? value.trim().slice(0, 60) : '';
}

// Faixas largas de propósito: barram erro de digitação sem impedir o registro de uma emergência.
const VITAL_RANGES = {
  heartRate: ['Frequência cardíaca', 0, 350],
  respiratoryRate: ['Frequência respiratória', 0, 120],
  temperature: ['Temperatura (°C)', 20, 46],
  saturation: ['Saturação (%)', 0, 100],
  weight: ['Peso (kg)', 0.2, 500],
  height: ['Altura (cm)', 20, 260]
};

// Aceita vírgula decimal e a unidade digitada junto do número. Campo vazio é permitido.
function vitalSignsError(vitals) {
  for (const [key, [label, min, max]] of Object.entries(VITAL_RANGES)) {
    if (!vitals[key]) continue;
    const match = /^(\d+(?:[.,]\d+)?)\s*(?:%|°?\s*c|bpm|irpm|kg|cm)?$/i.exec(vitals[key]);
    const number = match ? Number(match[1].replace(',', '.')) : NaN;
    if (!(number >= min && number <= max)) return `${label}: informe um número entre ${min} e ${max}.`;
  }
  if (vitals.bloodPressure) {
    const match = /^(\d{1,3})\s*[/x]\s*(\d{1,3})(?:\s*mmhg)?$/i.exec(vitals.bloodPressure);
    const [systolic, diastolic] = match ? [Number(match[1]), Number(match[2])] : [NaN, NaN];
    // Sistólica entre 1 e 29 costuma ser a forma abreviada ("12x8"), que seria lida errado.
    if (!((systolic === 0 || systolic >= 30) && systolic <= 350 && diastolic <= systolic)) {
      return 'Pressão arterial: use o formato em mmHg, por exemplo 120/80.';
    }
  }
  return null;
}

function billingError(body = {}) {
  if (body.attendanceType === 'convenio') return null;
  const amount = Number(body.amount || 0);
  return Number.isFinite(amount) && amount >= 0 ? null : 'Informe um valor válido, sem números negativos.';
}

// Os lotes acompanham o saldo: toda baixa consome primeiro o que vence antes.
function consumeBatches(db, item, amount) {
  const batches = db.inventoryBatches
    .filter(b => b.itemId === item.id && Number(b.quantity || 0) > 0)
    .sort((a, b) => (a.expiresAt || '9999-12-31').localeCompare(b.expiresAt || '9999-12-31'));
  // Baixa também o excesso que lotes antigos ainda tenham em relação ao saldo.
  const lotTotal = batches.reduce((sum, b) => sum + Number(b.quantity), 0);
  let remaining = Math.max(amount, lotTotal - item.quantity);
  for (const batch of batches) {
    if (remaining <= 0) break;
    const take = Math.min(Number(batch.quantity), remaining);
    batch.quantity = Number(batch.quantity) - take;
    remaining -= take;
  }
}

// A TV fica em sala de espera: só o necessário para a pessoa se reconhecer.
function shortName(name) {
  const parts = String(name || '').trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts.at(-1)[0]}.` : parts[0];
}

function audit(db, req, action, relatedId = null, details = null) {
  db.auditLogs.push({
    id: uid('log'),
    userId: req.session.user?.id || null,
    role: req.session.user?.role || 'public',
    action,
    relatedId,
    details,
    createdAt: nowIso()
  });
}

function makeAttendanceCode(db) {
  let code;
  do {
    const letter = String.fromCharCode(65 + Math.floor(Math.random() * 26));
    const number = Math.floor(100 + Math.random() * 900);
    code = `HMV-${letter}${number}`;
  } while (db.queue.some(q => q.code === code) || db.calls.some(c => c.code === code));
  return code;
}

function makeInventoryCode(db) {
  const nums = db.inventoryItems
    .map(x => String(x.code || '').match(/^HMV-ALM-(\d+)$/))
    .filter(Boolean)
    .map(m => Number(m[1]));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `HMV-ALM-${String(next).padStart(4, '0')}`;
}

function normalizeBilling(body = {}) {
  const type = body.attendanceType === 'convenio' ? 'convenio' : 'particular';
  if (type === 'convenio') {
    return {
      type,
      provider: String(body.insuranceProvider || ''),
      planName: String(body.planName || ''),
      cardNumber: String(body.cardNumber || ''),
      holderName: String(body.holderName || ''),
      authorizationNumber: String(body.authorizationNumber || ''),
      authorizationStatus: String(body.authorizationStatus || 'aguardando_autorizacao')
    };
  }
  return {
    type,
    amount: Number(body.amount || 0),
    paymentMethod: String(body.paymentMethod || ''),
    paymentStatus: String(body.paymentStatus || 'aguardando_pagamento')
  };
}

function slotSet() {
  return ['08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','14:00','14:30','15:00','15:30','16:00','16:30'];
}

function initializeDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    writeDb({
      professionals: [],
      patients: [],
      doctors: [],
      appointments: [],
      exams: [],
      examBookings: [],
      surgeryRequests: [],
      bloodDonations: [],
      triageRecords: [],
      queue: [],
      calls: [],
      prescriptions: [],
      medicalRecords: [],
      results: [],
      notifications: [],
      auditLogs: []
    });
  }

  const db = readDb();
  const requiredArrays = ['professionals','patients','doctors','appointments','exams','examBookings','surgeryRequests','bloodDonations','triageRecords','queue','calls','prescriptions','medicalRecords','results','notifications','auditLogs','inventoryItems','inventoryBatches','inventoryMovements','inventoryRequests','suppliers','hospitalSectors','insuranceProviders','patientInsurances','billingRecords'];
  for (const key of requiredArrays) if (!Array.isArray(db[key])) db[key] = [];

  const demoUsers = [
    { username: 'MEDICO', role: 'medico', displayName: 'Médico HMV' },
    { username: 'ATENDIMENTO', role: 'atendimento', displayName: 'Atendimento HMV' },
    { username: 'TRIAGEM', role: 'triagem', displayName: 'Triagem HMV' },
    { username: 'ALMOXARIFADO', role: 'almoxarifado', displayName: 'Almoxarifado HMV' },
    { username: 'ADMIN', role: 'admin', displayName: 'Administrador HMV' }
  ];
  for (const u of demoUsers) {
    const existing = db.professionals.find(p => p.username === u.username);
    if (existing && !usesDefaults && bcrypt.compareSync(DEFAULT_PASSWORD, existing.passwordHash)) {
      existing.passwordHash = bcrypt.hashSync(DEMO_PASSWORD, 10);
    }
    if (!existing) {
      db.professionals.push({
        // Identificador fixo para a sessão valer em qualquer instância da demonstração.
        id: `prof-demo-${u.username.toLowerCase()}`,
        username: u.username,
        passwordHash: bcrypt.hashSync(DEMO_PASSWORD, 10),
        role: u.role,
        displayName: u.displayName,
        active: true,
        createdAt: nowIso()
      });
    }
  }

  const doctors = [
    ['doc-carlos','Dr. Carlos Eduardo Menezes','Clínico Geral','CRM/DEMO 000001','DEMO','consulta'],
    ['doc-mariana','Dra. Mariana Souza Ramos','Pediatria','CRM/DEMO 000002','DEMO','consulta'],
    ['doc-roberto','Dr. Roberto Alves Telles','Geriatria','CRM/DEMO 000003','DEMO','consulta'],
    ['doc-ricardo','Dr. Ricardo Augusto Vieira','Cardiologia','CRM/DEMO 000004','DEMO','consulta'],
    ['doc-juliana','Dra. Juliana Mendes Castro','Neurologia','CRM/DEMO 000005','DEMO','consulta'],
    ['doc-fernando','Dr. Fernando Alencar Silva','Psiquiatria','CRM/DEMO 000006','DEMO','consulta'],
    ['doc-amanda','Dra. Amanda Borges Lima','Dermatologia','CRM/DEMO 000007','DEMO','consulta'],
    ['doc-bruno','Dr. Bruno Fagundes Costa','Endocrinologia e Metabologia','CRM/DEMO 000008','DEMO','consulta'],
    ['doc-vanessa','Dra. Vanessa Rocha Pires','Gastroenterologia','CRM/DEMO 000009','DEMO','consulta'],
    ['doc-tiago','Dr. Tiago Antunes Neves','Pneumologia','CRM/DEMO 000010','DEMO','consulta'],
    ['doc-andre','Dr. André Luiz Carvalho','Cirurgia Geral','CRM/DEMO 000011','DEMO','cirurgia'],
    ['doc-paula','Dra. Paula Albuquerque Melo','Cirurgia do Aparelho Digestivo','CRM/DEMO 000012','DEMO','cirurgia'],
    ['doc-marcos','Dr. Marcos Vinícius Toledo','Neurocirurgia','CRM/DEMO 000013','DEMO','cirurgia'],
    ['doc-sofia','Dra. Sofia Martins Guerra','Cirurgia Cardiovascular','CRM/DEMO 000014','DEMO','cirurgia'],
    ['doc-rodrigo','Dr. Rodrigo Sanches Peres','Cirurgia Oncológica','CRM/DEMO 000015','DEMO','cirurgia'],
    ['doc-beatriz','Dra. Beatriz Pinheiro Dias','Ortopedia e Traumatologia','CRM/DEMO 000016','DEMO','cirurgia'],
    ['doc-marcelo','Dr. Marcelo Fontes Xavier','Urologia','CRM/DEMO 000017','DEMO','cirurgia'],
    ['doc-helena','Dra. Helena Silveira Campos','Cirurgia Plástica','CRM/DEMO 000018','DEMO','cirurgia'],
    ['doc-renato','Dr. Renato Custódio Lima','Cirurgia Pediátrica','CRM/DEMO 000019','DEMO','cirurgia'],
    ['doc-leticia','Dra. Letícia Malta Freire','Cirurgia de Cabeça e Pescoço','CRM/DEMO 000020','DEMO','cirurgia'],
    ['doc-camila','Dra. Camila Fontes Rocha','Ginecologia e Obstetrícia','CRM/DEMO 000021','DEMO','consulta']
  ];
  for (const [id,name,specialty,crm,rqe,type] of doctors) {
    const existing = db.doctors.find(d => d.id === id);
    if (existing) Object.assign(existing, { crm, rqe });
    else db.doctors.push({ id,name,specialty,crm,rqe,type,active:true });
  }

  const exams = [
    ['exam-eco','Ecocardiograma Transtorácico','Imagem e gráficos',['doc-ricardo'],true],
    ['exam-rm','Ressonância Magnética do Encéfalo','Imagem e gráficos',['doc-juliana'],true],
    ['exam-endo','Endoscopia Digestiva Alta','Imagem e gráficos',['doc-paula','doc-vanessa'],true],
    ['exam-raiox','Radiografia (Raio-X) de Tórax / Membros','Imagem e gráficos',['doc-beatriz','doc-tiago'],true],
    ['exam-uspelv','Ultrassonografia Pélvica / Transvaginal','Imagem e gráficos',['doc-camila'],true],
    ['exam-hemo','Hemograma Completo e Bioquímica (Sangue)','Ambulatoriais e rotina',['doc-carlos','doc-mariana'],false],
    ['exam-eeg','Eletroencefalograma (EEG)','Ambulatoriais e rotina',['doc-juliana'],true],
    ['exam-nevos','Mapeamento de Nevos','Ambulatoriais e rotina',['doc-amanda'],true],
    ['exam-espiro','Espirometria','Ambulatoriais e rotina',['doc-tiago'],true],
    ['exam-polis','Polissonografia','Ambulatoriais e rotina',['doc-fernando','doc-juliana'],true]
  ];
  for (const [id,name,category,doctorIds,requiresMedicalOrder] of exams) {
    if (!db.exams.some(e => e.id === id)) db.exams.push({ id,name,category,doctorIds,requiresMedicalOrder,active:true });
  }

  const sectors = ['Atendimento','Triagem','Consultório 01','Consultório 02','Consultório 03','Pediatria','Centro Cirúrgico','Laboratório','Administração','Limpeza','Almoxarifado','Recepção'];
  for (const name of sectors) {
    if (!db.hospitalSectors.some(x => x.name === name)) db.hospitalSectors.push({ id: uid('sector'), name, active: true });
  }

  const seedSuppliers = [
    ['sup-demo-1','MedSuprimentos Demo','00.000.000/0001-00','(61) 0000-0000','contato@exemplo.com'],
    ['sup-demo-2','Hospitalar Goiás Demo','11.111.111/0001-11','(62) 0000-0000','vendas@exemplo.com']
  ];
  for (const [id,name,cnpj,phone,email] of seedSuppliers) {
    if (!db.suppliers.some(x => x.id === id)) db.suppliers.push({ id,name,cnpj,phone,email,address:'',notes:'Dados demonstrativos',active:true,createdAt:nowIso() });
  }

  const seedItems = [
    ['inv-demo-1','HMV-ALM-0001','Luva de procedimento','Material hospitalar','caixa',15,20,100,'Prateleira A-03','sup-demo-1'],
    ['inv-demo-2','HMV-ALM-0002','Gaze estéril','Material hospitalar','pacote',0,15,80,'Prateleira A-04','sup-demo-1'],
    ['inv-demo-3','HMV-ALM-0003','Máscara cirúrgica','EPIs','caixa',42,20,120,'Prateleira B-01','sup-demo-2'],
    ['inv-demo-4','HMV-ALM-0004','Papel A4','Material administrativo','resma',30,10,60,'Prateleira C-02','sup-demo-2']
  ];
  for (const [id,code,name,category,unit,quantity,minStock,maxStock,location,supplierId] of seedItems) {
    if (!db.inventoryItems.some(x => x.id === id)) db.inventoryItems.push({ id,code,name,category,unit,quantity,minStock,maxStock,location,supplierId,active:true,createdAt:nowIso(),updatedAt:nowIso() });
  }

  const insuranceSeed = [
    ['ins-demo-1','Convênio Demonstração A'],
    ['ins-demo-2','Convênio Demonstração B']
  ];
  for (const [id,name] of insuranceSeed) {
    if (!db.insuranceProviders.some(x => x.id === id)) db.insuranceProviders.push({ id,name,active:true,phone:'',email:'',notes:'Convênio demonstrativo' });
  }

  writeDb(db);
}

initializeDb();

app.post('/api/auth/professional-login', async (req, res) => {
  const username = String(req.body.username || '').trim().toUpperCase();
  const password = String(req.body.password || '');
  const accountKey = `${req.ip}|${username.slice(0, 64)}`;
  const blocked = [countLoginAttempt(req.ip, LOGIN_LIMIT_PER_ADDRESS), countLoginAttempt(accountKey, LOGIN_LIMIT_PER_ACCOUNT)].some(Boolean);
  if (blocked) {
    return res.status(429).set('Retry-After', String(LOGIN_WINDOW_MS / 1000)).json({ error: 'Muitas tentativas. Aguarde 15 minutos e tente novamente.' });
  }
  const candidate = readDb().professionals.find(p => p.username === username && p.active !== false);
  const passwordOk = candidate && await bcrypt.compare(password, candidate.passwordHash);
  if (!passwordOk) return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
  // Logins corretos não consomem o limite.
  loginAttempts.delete(accountKey);
  const address = loginAttempts.get(req.ip);
  if (address) address.count -= 1;
  await startSession(req, { id: candidate.id, role: candidate.role, type: 'professional' });
  // O banco só é lido para gravação depois dos awaits; uma cópia anterior apagaria gravações feitas nesse intervalo.
  const db = readDb();
  const prof = db.professionals.find(p => p.id === candidate.id && p.active !== false);
  if (!prof) return res.status(401).json({ error: 'Usuário ou senha inválidos.' });
  audit(db, req, 'login_profissional', prof.id);
  writeDb(db);
  res.json({ user: publicProfessional(prof) });
});

// Atalho exclusivo do protótipo local. Nunca habilitar em uma implantação pública.
app.post('/api/auth/demo-admin-shortcut', async (req, res) => {
  if (process.env.DEMO_ADMIN_SHORTCUT !== '1' || isExposed) {
    return res.status(404).json({ error: 'Atalho de demonstração indisponível.' });
  }
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const host = String(req.get('host') || '');
  const validHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const origin = req.get('origin');
  const sameOrigin = !origin || origin === `http://${host}`;
  const fetchSite = req.get('sec-fetch-site');
  if (!loopback || !validHost || !sameOrigin || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
    return res.status(403).json({ error: 'Atalho permitido apenas no navegador local.' });
  }

  const isDemoAdmin = p => p.username === 'ADMIN' && p.role === 'admin' && p.active !== false;
  const found = readDb().professionals.find(isDemoAdmin);
  if (!found) return res.status(404).json({ error: 'Administrador de demonstração indisponível.' });
  await startSession(req, { id: found.id, role: 'admin', type: 'professional' });
  const db = readDb();
  const admin = db.professionals.find(isDemoAdmin) || found;
  audit(db, req, 'login_demo_admin_atalho', admin.id);
  writeDb(db);
  res.json({ user: publicProfessional(admin), demo: true });
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  const db = readDb();
  audit(db, req, 'logout', req.session.user.id);
  writeDb(db);
  await endSession(req);
  res.json({ ok: true });
});

app.get('/api/config', (_req, res) => res.json({ temporaryData: isVercel }));

app.get('/api/me', requireAuth, (req, res) => {
  const db = readDb();
  const prof = db.professionals.find(p => p.id === req.session.user.id);
  if (!prof || prof.active === false) return res.status(401).json({ error: 'Conta profissional indisponível.' });
  res.json({ user: publicProfessional(prof), role: prof?.role });
});

app.get('/api/doctors', (req, res) => {
  const db = readDb();
  res.json(db.doctors.filter(d => d.active !== false));
});

app.get('/api/medical-specialties', allowRoles('admin'), (req, res) => {
  const db = readDb();
  const byName = new Map(db.doctors.map(d => [d.specialty, { name: d.specialty, type: d.type }]));
  res.json([...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')));
});

app.get('/api/exams', (req, res) => {
  const db = readDb();
  res.json(db.exams.filter(e => e.active !== false));
});

app.get('/api/availability', (req, res) => {
  const doctorId = String(req.query.doctorId || '');
  const date = String(req.query.date || '');
  if (!doctorId || !date) return res.status(400).json({ error: 'doctorId e date são obrigatórios.' });
  const db = readDb();
  const taken = new Set(db.appointments.filter(a => a.doctorId === doctorId && a.date === date && a.status !== 'cancelada').map(a => a.time));
  const slots = slotSet().map(time => ({ time, available: !taken.has(time) }));
  res.json({ doctorId, date, slots });
});

app.post('/api/appointments', allowRoles('admin','atendimento'), (req, res) => {
  const db = readDb();
  const doctorId = String(req.body.doctorId || '');
  const date = String(req.body.date || '');
  const time = String(req.body.time || '');
  const patientId = String(req.body.patientId || '');
  if (!doctorId || !date || !time || !patientId) return res.status(400).json({ error: 'Dados incompletos.' });
  const doctor = db.doctors.find(d => d.id === doctorId);
  if (!doctor) return res.status(404).json({ error: 'Médico não encontrado.' });
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  if (doctor.active === false || doctor.type !== 'consulta') return res.status(400).json({ error: 'Selecione um médico ativo que atenda consultas.' });
  if (!isBookingDate(date)) return res.status(400).json({ error: 'Escolha uma data válida, a partir de hoje.' });
  if (!slotSet().includes(time)) return res.status(400).json({ error: 'Escolha um horário da agenda.' });
  if (billingError(req.body)) return res.status(400).json({ error: billingError(req.body) });
  if (db.appointments.some(a => a.doctorId === doctorId && a.date === date && a.time === time && a.status !== 'cancelada')) {
    return res.status(409).json({ error: 'Este horário acabou de ser reservado. Escolha outro horário.' });
  }
  const appointment = {
    id: uid('appt'),
    patientId,
    doctorId,
    date,
    time,
    reason: String(req.body.reason || ''),
    billing: normalizeBilling(req.body),
    status: req.body.attendanceType === 'convenio' && String(req.body.authorizationStatus || '') !== 'autorizado' ? 'aguardando_autorizacao' : 'confirmada',
    createdAt: nowIso()
  };
  db.appointments.push(appointment);
  db.notifications.push({ id: uid('not'), patientId, title: 'Consulta confirmada', message: `Consulta marcada para ${date} às ${time}.`, read: false, createdAt: nowIso() });
  audit(db, req, 'criar_consulta', appointment.id);
  writeDb(db);
  res.status(201).json(appointment);
});

app.get('/api/appointments', allowRoles(...CARE_ROLES), (req, res) => {
  const db = readDb();
  const items = req.session.user.role === 'medico' && req.session.user.doctorId
    ? db.appointments.filter(a => a.doctorId === req.session.user.doctorId)
    : db.appointments;
  const expanded = items.map(a => ({
    ...a,
    patient: publicPatient(db.patients.find(p => p.id === a.patientId)),
    doctor: db.doctors.find(d => d.id === a.doctorId) || null
  }));
  res.json(expanded);
});

app.patch('/api/appointments/:id/status', allowRoles('medico','admin','atendimento'), (req, res) => {
  const db = readDb();
  const item = db.appointments.find(a => a.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Consulta não encontrada.' });
  if (req.session.user.role === 'medico' && req.session.user.doctorId && item.doctorId !== req.session.user.doctorId) {
    return res.status(403).json({ error: 'Consulta de outro médico.' });
  }
  const status = String(req.body.status || '');
  if (!APPOINTMENT_STATUSES.includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  item.status = status;
  item.updatedAt = nowIso();
  audit(db, req, 'alterar_status_consulta', item.id, { status: item.status });
  writeDb(db);
  res.json(item);
});

app.post('/api/exam-bookings', allowRoles('medico','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const exam = db.exams.find(e => e.id === req.body.examId && e.active !== false);
  if (!exam) return res.status(404).json({ error: 'Exame não encontrado.' });
  const doctorId = String(req.body.doctorId || exam.doctorIds[0] || '');
  if (!exam.doctorIds.includes(doctorId) || !db.doctors.some(d => d.id === doctorId && d.active !== false)) {
    return res.status(400).json({ error: 'Selecione um profissional que realize este exame.' });
  }
  if (!isBookingDate(req.body.date)) return res.status(400).json({ error: 'Escolha uma data válida, a partir de hoje.' });
  if (!slotSet().includes(req.body.time)) return res.status(400).json({ error: 'Escolha um horário da agenda.' });
  if (billingError(req.body)) return res.status(400).json({ error: billingError(req.body) });
  const booking = {
    id: uid('exam'),
    patientId,
    examId: exam.id,
    date: req.body.date,
    time: req.body.time,
    status: 'solicitado',
    doctorId,
    billing: normalizeBilling(req.body),
    createdAt: nowIso()
  };
  db.examBookings.push(booking);
  audit(db, req, 'agendar_exame', booking.id);
  writeDb(db);
  res.status(201).json(booking);
});

app.get('/api/exam-bookings', allowRoles(...CARE_ROLES), (req, res) => {
  const db = readDb();
  res.json(db.examBookings.map(x => ({
    ...x,
    exam: db.exams.find(e => e.id === x.examId) || null,
    patient: publicPatient(db.patients.find(p => p.id === x.patientId)),
    doctor: db.doctors.find(d => d.id === x.doctorId) || null
  })));
});

app.post('/api/surgery-requests', allowRoles('medico','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const doctor = db.doctors.find(d => d.id === req.body.doctorId && d.type === 'cirurgia' && d.active !== false);
  if (!doctor) return res.status(400).json({ error: 'Selecione um cirurgião válido.' });
  if (!isBookingDate(req.body.preferredDate)) return res.status(400).json({ error: 'Informe a data preferencial, a partir de hoje.' });
  if (billingError(req.body)) return res.status(400).json({ error: billingError(req.body) });
  const item = {
    id: uid('surg'),
    patientId,
    doctorId: doctor.id,
    specialty: doctor.specialty,
    reason: String(req.body.reason || ''),
    preferredDate: req.body.preferredDate,
    billing: normalizeBilling(req.body),
    status: 'aguardando_avaliacao',
    createdAt: nowIso()
  };
  db.surgeryRequests.push(item);
  audit(db, req, 'solicitar_avaliacao_cirurgica', item.id);
  writeDb(db);
  res.status(201).json(item);
});

app.get('/api/surgery-requests', allowRoles(...CARE_ROLES), (req, res) => {
  const db = readDb();
  res.json(db.surgeryRequests.map(x => ({
    ...x,
    patient: publicPatient(db.patients.find(p => p.id === x.patientId)),
    doctor: db.doctors.find(d => d.id === x.doctorId) || null
  })));
});

app.patch('/api/surgery-requests/:id/status', allowRoles('medico','admin'), (req, res) => {
  const db = readDb();
  const item = db.surgeryRequests.find(x => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Solicitação não encontrada.' });
  const status = String(req.body.status || '');
  if (!SURGERY_STATUSES.includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  item.status = status;
  item.updatedAt = nowIso();
  audit(db, req, 'alterar_status_cirurgia', item.id, { status: item.status });
  writeDb(db);
  res.json(item);
});

app.post('/api/blood-donations', allowRoles('atendimento','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  if (!isBookingDate(req.body.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(req.body.time)) {
    return res.status(400).json({ error: 'Informe data (a partir de hoje) e horário da doação.' });
  }
  const item = {
    id: uid('don'), patientId,
    date: req.body.date,
    time: req.body.time,
    unit: req.body.unit || 'HMV',
    status: 'agendada',
    createdAt: nowIso()
  };
  db.bloodDonations.push(item);
  audit(db, req, 'agendar_doacao', item.id);
  writeDb(db);
  res.status(201).json(item);
});

app.get('/api/blood-donations', allowRoles(...CARE_ROLES), (req, res) => {
  const db = readDb();
  res.json(db.bloodDonations.map(x => ({ ...x, patient: publicPatient(db.patients.find(p => p.id === x.patientId)) })));
});


app.get('/api/professionals', allowRoles('admin'), (req, res) => {
  const db = readDb();
  res.json(db.professionals.map(publicProfessional));
});

app.post('/api/professionals', allowRoles('admin'), async (req, res) => {
  const displayName = String(req.body.displayName || '').trim();
  const username = String(req.body.username || '').trim().toUpperCase();
  const password = String(req.body.password || '');
  const role = String(req.body.role || '').trim();
  const allowedRoles = ['medico', 'atendimento', 'triagem', 'almoxarifado', 'admin'];

  if (displayName.length < 3 || displayName.length > 150) return res.status(400).json({ error: 'Informe o nome completo do profissional.' });
  if (!/^[A-Z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: 'Usuário deve ter de 3 a 32 letras, números, pontos, hífens ou sublinhados.' });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: 'A senha deve ter de 8 a 72 caracteres.' });
  if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Perfil profissional inválido.' });

  const passwordHash = await bcrypt.hash(password, 10);
  // A partir daqui não pode haver await: ler, validar e gravar precisam acontecer de uma só vez.
  const db = readDb();
  if (db.professionals.some(p => p.username === username)) return res.status(409).json({ error: 'Este usuário já existe.' });

  let specialty = '';
  let doctorType = null;
  if (role === 'medico') {
    specialty = String(req.body.specialty || '').trim();
    const reference = db.doctors.find(d => d.specialty === specialty);
    if (!reference) return res.status(400).json({ error: 'Selecione uma especialidade médica válida.' });
    doctorType = reference.type;
  }

  const professional = {
    id: uid('prof'), username, displayName,
    passwordHash,
    role, active: true, createdBy: req.session.user.id, createdAt: nowIso()
  };

  if (role === 'medico') {
    const doctor = {
      id: uid('doc'), professionalId: professional.id,
      name: displayName, specialty,
      crm: String(req.body.crm || '').trim().slice(0, 60),
      rqe: String(req.body.rqe || '').trim().slice(0, 40),
      type: doctorType, active: true, createdAt: nowIso()
    };
    professional.doctorId = doctor.id;
    professional.specialty = specialty;
    db.doctors.push(doctor);
  }

  db.professionals.push(professional);
  audit(db, req, 'criar_profissional', professional.id, { role, specialty: specialty || null });
  writeDb(db);
  res.status(201).json(publicProfessional(professional));
});

app.delete('/api/professionals/:id', allowRoles('admin'), (req, res) => {
  const db = readDb();
  const professional = db.professionals.find(p => p.id === req.params.id);
  if (!professional) return res.status(404).json({ error: 'Profissional não encontrado.' });
  if (professional.active === false) return res.status(409).json({ error: 'Profissional já está desativado.' });
  if (professional.id === req.session.user.id) return res.status(403).json({ error: 'Você não pode excluir sua própria conta.' });
  if (professional.role === 'admin' && db.professionals.filter(p => p.role === 'admin' && p.active !== false).length <= 1) {
    return res.status(409).json({ error: 'É necessário manter pelo menos um administrador ativo.' });
  }
  professional.active = false;
  professional.deletedAt = nowIso();
  professional.deletedBy = req.session.user.id;
  if (professional.doctorId) {
    const doctor = db.doctors.find(d => d.id === professional.doctorId);
    if (doctor) doctor.active = false;
  }
  audit(db, req, 'excluir_profissional', professional.id, { role: professional.role });
  writeDb(db);
  res.json({ ok: true, professional: publicProfessional(professional) });
});

app.patch('/api/professionals/:id/reactivate', allowRoles('admin'), (req, res) => {
  const db = readDb();
  const professional = db.professionals.find(p => p.id === req.params.id);
  if (!professional) return res.status(404).json({ error: 'Profissional não encontrado.' });
  if (professional.active !== false) return res.status(409).json({ error: 'Profissional já está ativo.' });
  professional.active = true;
  delete professional.deletedAt;
  delete professional.deletedBy;
  if (professional.doctorId) {
    const doctor = db.doctors.find(d => d.id === professional.doctorId);
    if (doctor) doctor.active = true;
  }
  audit(db, req, 'reativar_profissional', professional.id);
  writeDb(db);
  res.json(publicProfessional(professional));
});

app.post('/api/medical-records', allowRoles('medico','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const record = {
    id: uid('record'),
    patientId,
    appointmentId: req.body.appointmentId || null,
    complaint: req.body.complaint || '',
    history: req.body.history || '',
    physicalExam: req.body.physicalExam || '',
    hypothesis: req.body.hypothesis || '',
    diagnosis: req.body.diagnosis || '',
    conduct: req.body.conduct || '',
    recommendations: req.body.recommendations || '',
    returnPlan: req.body.returnPlan || '',
    createdBy: req.session.user.id,
    createdAt: nowIso()
  };
  db.medicalRecords.push(record);
  audit(db, req, 'registrar_consulta_medica', record.id);
  writeDb(db);
  res.status(201).json(record);
});

app.get('/api/medical-records', requireAuth, (req, res) => {
  const db = readDb();
  if (!['medico','admin'].includes(req.session.user.role)) return res.status(403).json({ error: 'Acesso não autorizado.' });
  res.json(db.medicalRecords.map(x => ({ ...x, patient: publicPatient(db.patients.find(p => p.id === x.patientId)) })));
});

app.get('/api/patients', allowRoles('medico','triagem','atendimento','admin'), (req, res) => {
  const db = readDb();
  res.json(db.patients.map(publicPatient));
});

app.post('/api/patients', allowRoles('atendimento','admin'), (req, res) => {
  const db = readDb();
  const fields = patientFields(req.body);
  const error = patientValidationError(db, fields);
  if (error) return res.status(error.includes('já está cadastrado') ? 409 : 400).json({ error });
  const patient = { id: uid('pat'), ...fields, createdBy: req.session.user.id, createdAt: nowIso(), updatedAt: nowIso() };
  db.patients.push(patient);
  audit(db, req, 'cadastro_paciente_profissional', patient.id);
  writeDb(db);
  res.status(201).json(publicPatient(patient));
});

app.patch('/api/patients/:id', allowRoles('atendimento','admin'), (req, res) => {
  const db = readDb();
  const patient = db.patients.find(p => p.id === req.params.id);
  if (!patient) return res.status(404).json({ error: 'Paciente não encontrado.' });
  // Só os campos enviados mudam; os demais são mantidos.
  const { address, ...stored } = patient;
  const fields = patientFields({ ...stored, ...address, ...req.body });
  const error = patientValidationError(db, fields, patient);
  if (error) return res.status(error.includes('já está cadastrado') ? 409 : 400).json({ error });
  Object.assign(patient, fields, { updatedAt: nowIso() });
  audit(db, req, 'atualizar_cadastro_paciente', patient.id);
  writeDb(db);
  res.json(publicPatient(patient));
});

app.post('/api/queue', allowRoles('atendimento','triagem','medico','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const priority = req.body.priority || 'verde';
  const stage = req.body.stage || 'aguardando_triagem';
  const destination = destinationText(req.body.destination || 'Triagem');
  if (!PRIORITIES.includes(priority) || !QUEUE_ENTRY_STAGES.includes(stage) || !destination) {
    return res.status(400).json({ error: 'Prioridade, etapa ou destino inválido.' });
  }
  if (db.queue.some(q => q.patientId === patientId && q.stage !== 'finalizado')) {
    return res.status(409).json({ error: 'Este paciente já está na fila.' });
  }
  if (billingError(req.body)) return res.status(400).json({ error: billingError(req.body) });
  const item = {
    id: uid('queue'),
    code: makeAttendanceCode(db),
    patientId,
    priority,
    stage,
    destination,
    billing: normalizeBilling(req.body),
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.queue.push(item);
  audit(db, req, 'criar_fila', item.id);
  writeDb(db);
  res.status(201).json(item);
});

app.get('/api/queue', allowRoles('medico','triagem','atendimento','admin'), (req, res) => {
  const db = readDb();
  res.json(db.queue.map(q => ({
    ...q,
    patient: publicPatient(db.patients.find(p => p.id === q.patientId))
  })));
});

app.patch('/api/queue/:id', allowRoles('medico','triagem','atendimento','admin'), (req, res) => {
  const db = readDb();
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Registro da fila não encontrado.' });
  if (item.stage === 'finalizado') return res.status(409).json({ error: 'Este atendimento já foi finalizado.' });
  const validators = {
    priority: value => PRIORITIES.includes(value) && value,
    stage: value => QUEUE_STAGES.includes(value) && value,
    destination: destinationText
  };
  const changes = {};
  for (const [key, validate] of Object.entries(validators)) {
    if (req.body[key] === undefined) continue;
    changes[key] = validate(req.body[key]);
    if (!changes[key]) return res.status(400).json({ error: 'Prioridade, etapa ou destino inválido.' });
  }
  Object.assign(item, changes, { updatedAt: nowIso() });
  audit(db, req, 'atualizar_fila', item.id, changes);
  writeDb(db);
  res.json(item);
});

app.post('/api/triage', allowRoles('triagem','medico','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const priority = req.body.priority;
  if (!PRIORITIES.includes(priority)) return res.status(400).json({ error: 'Escolha a classificação de risco.' });
  const limits = { bloodPressure: 20, heartRate: 20, respiratoryRate: 20, temperature: 20, saturation: 20, weight: 20, height: 20, allergies: 500, symptoms: 2000, complaint: 2000, observations: 2000 };
  const fields = Object.fromEntries(Object.entries(limits).map(([key, max]) => [key, String(req.body[key] ?? '').trim().slice(0, max)]));
  const error = vitalSignsError(fields);
  if (error) return res.status(400).json({ error });
  const record = { id: uid('triage'), patientId, ...fields, priority, createdBy: req.session.user.id, createdAt: nowIso() };
  db.triageRecords.push(record);

  const queueItem = db.queue.find(q => q.patientId === patientId && q.stage !== 'finalizado');
  if (queueItem) {
    const toTriage = /triagem/i.test(queueItem.destination);
    // Quem estava a caminho da triagem segue para o médico; quem já está adiante mantém a etapa.
    if (AWAITING_TRIAGE.includes(queueItem.stage) || (queueItem.stage === 'chamado' && toTriage)) {
      queueItem.stage = 'aguardando_medico';
      if (toTriage) queueItem.destination = 'Consultório';
    }
    queueItem.priority = priority;
    queueItem.updatedAt = nowIso();
  }
  audit(db, req, 'registrar_triagem', record.id);
  writeDb(db);
  res.status(201).json(record);
});

app.get('/api/triage', allowRoles('triagem','medico','admin'), (req, res) => {
  const db = readDb();
  res.json(db.triageRecords.map(t => ({ ...t, patient: publicPatient(db.patients.find(p => p.id === t.patientId)) })));
});

app.post('/api/calls', allowRoles('medico','atendimento','admin'), (req, res) => {
  const db = readDb();
  const patient = db.patients.find(p => p.id === req.body.patientId);
  if (!patient) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const queueItem = db.queue.find(q => q.patientId === patient.id && q.stage !== 'finalizado');
  const call = {
    id: uid('call'),
    code: queueItem?.code || makeAttendanceCode(db),
    patientId: patient.id,
    patientName: patient.name,
    destination: destinationText(req.body.destination) || queueItem?.destination || 'Consultório',
    calledAt: nowIso()
  };
  db.calls.unshift(call);
  db.calls = db.calls.slice(0, 50);
  // Uma chamada durante a consulta (para um exame, por exemplo) não tira o paciente dela.
  if (queueItem && queueItem.stage !== 'em_consulta') {
    const goingToTriage = AWAITING_TRIAGE.includes(queueItem.stage) && /triagem/i.test(call.destination);
    queueItem.stage = goingToTriage ? 'em_triagem' : 'chamado';
    queueItem.destination = call.destination;
    queueItem.updatedAt = nowIso();
  }
  audit(db, req, 'chamar_paciente_tv', call.id);
  writeDb(db);
  res.status(201).json(call);
});

app.get('/api/calls/latest', allowRoles(...CARE_ROLES), (req, res) => {
  const db = readDb();
  res.json(db.calls.slice(0, 8).map(({ id, code, patientName, destination, calledAt }) => ({ id, code, patientName: shortName(patientName), destination, calledAt })));
});

app.post('/api/prescriptions', allowRoles('medico','admin'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const received = Array.isArray(req.body.items) ? req.body.items : [];
  const items = received.map(item => Object.fromEntries(
    ['medication', 'dose', 'route', 'frequency', 'duration'].map(key => [key, String(item?.[key] ?? '').trim().slice(0, 200)])
  ));
  if (!items.length || items.length > 30 || items.some(item => !item.medication || !item.dose)) {
    return res.status(400).json({ error: 'Informe o nome e a dose de cada medicamento.' });
  }
  const alerts = items.filter(item => item.dose.length > 20).map(item => `Revise a dose informada para ${item.medication}.`);
  const prescription = {
    id: uid('rx'),
    patientId,
    items,
    notes: req.body.notes || '',
    alerts: [...new Set(alerts)],
    createdBy: req.session.user.id,
    createdAt: nowIso()
  };
  db.prescriptions.push(prescription);
  audit(db, req, 'criar_prescricao', prescription.id, { alerts: prescription.alerts });
  writeDb(db);
  res.status(201).json(prescription);
});

app.get('/api/prescriptions', allowRoles(...CLINICAL_ROLES), (req, res) => {
  const db = readDb();
  res.json(db.prescriptions.map(x => ({ ...x, patient: publicPatient(db.patients.find(p => p.id === x.patientId)) })));
});

app.get('/api/results', allowRoles(...CLINICAL_ROLES), (req, res) => {
  const db = readDb();
  res.json(db.results);
});

app.get('/api/admin/stats', allowRoles('admin','medico','atendimento','triagem','almoxarifado'), (req, res) => {
  const db = readDb();
  const today = hospitalDate();
  res.json({
    patients: db.patients.length,
    appointmentsToday: db.appointments.filter(a => a.date === today && a.status !== 'cancelada').length,
    waiting: db.queue.filter(q => !['finalizado','em_consulta'].includes(q.stage)).length,
    inTriage: db.queue.filter(q => q.stage === 'em_triagem').length,
    inConsultation: db.queue.filter(q => q.stage === 'em_consulta').length,
    exams: db.examBookings.length,
    surgeries: db.surgeryRequests.length,
    calls: db.calls.length
  });
});


// -----------------------------
// Convênio / Particular
// -----------------------------
app.get('/api/insurance/providers', requireAuth, (req, res) => {
  const db = readDb();
  res.json(db.insuranceProviders.filter(x => x.active !== false));
});

app.get('/api/patient-insurances', allowRoles('admin','atendimento'), (req, res) => {
  const db = readDb();
  const patientId = String(req.query.patientId || '');
  res.json(db.patientInsurances.filter(x => !patientId || x.patientId === patientId));
});

app.post('/api/patient-insurances', allowRoles('admin','atendimento'), (req, res) => {
  const db = readDb();
  const patientId = String(req.body.patientId || '');
  if (!db.patients.some(p => p.id === patientId)) return res.status(404).json({ error: 'Paciente não encontrado.' });
  const item = {
    id: uid('pins'),
    patientId,
    provider: String(req.body.provider || ''),
    planName: String(req.body.planName || ''),
    cardNumber: String(req.body.cardNumber || ''),
    holderName: String(req.body.holderName || ''),
    holderCpf: sanitizeCpf(req.body.holderCpf || ''),
    expiresAt: String(req.body.expiresAt || ''),
    active: true,
    createdAt: nowIso()
  };
  if (!item.provider || !item.cardNumber) return res.status(400).json({ error: 'Informe convênio e carteirinha.' });
  db.patientInsurances.push(item);
  audit(db, req, 'cadastrar_convenio_paciente', item.id);
  writeDb(db);
  res.status(201).json(item);
});

// -----------------------------
// Almoxarifado
// -----------------------------
app.get('/api/inventory/sectors', allowRoles('almoxarifado','admin','medico','triagem','atendimento'), (req, res) => {
  const db = readDb();
  res.json(db.hospitalSectors.filter(x => x.active !== false));
});

app.get('/api/inventory/suppliers', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  res.json(db.suppliers.filter(x => x.active !== false));
});

app.post('/api/inventory/suppliers', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  const item = {
    id: uid('sup'),
    name: String(req.body.name || '').trim(),
    cnpj: String(req.body.cnpj || '').trim(),
    phone: String(req.body.phone || '').trim(),
    email: String(req.body.email || '').trim(),
    address: String(req.body.address || '').trim(),
    notes: String(req.body.notes || '').trim(),
    active: true,
    createdAt: nowIso()
  };
  if (!item.name) return res.status(400).json({ error: 'Informe o nome do fornecedor.' });
  db.suppliers.push(item);
  audit(db, req, 'cadastrar_fornecedor', item.id);
  writeDb(db);
  res.status(201).json(item);
});

app.get('/api/inventory/items', allowRoles('almoxarifado','admin','medico','triagem','atendimento'), (req, res) => {
  const db = readDb();
  const items = db.inventoryItems
    .filter(x => x.active !== false)
    .map(x => ({
      ...x,
      supplier: db.suppliers.find(s => s.id === x.supplierId) || null,
      batches: db.inventoryBatches.filter(b => b.itemId === x.id && Number(b.quantity || 0) > 0)
    }));
  res.json(items);
});

app.post('/api/inventory/items', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Informe o nome do material.' });
  const [quantity, minStock, maxStock] = ['quantity', 'minStock', 'maxStock'].map(key => wholeNumber(req.body[key] || 0, 0));
  if ([quantity, minStock, maxStock].includes(null)) return res.status(400).json({ error: 'Quantidade e estoques mínimo e máximo devem ser números inteiros, sem valores negativos.' });
  const item = {
    id: uid('inv'),
    code: makeInventoryCode(db),
    name,
    category: String(req.body.category || 'Outros'),
    unit: String(req.body.unit || 'unidade'),
    quantity,
    minStock,
    maxStock,
    location: String(req.body.location || ''),
    supplierId: String(req.body.supplierId || ''),
    notes: String(req.body.notes || ''),
    active: true,
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.inventoryItems.push(item);
  if (item.quantity > 0) {
    const batch = {
      id: uid('batch'), itemId: item.id, lot: String(req.body.lot || 'INICIAL'),
      quantity: item.quantity, expiresAt: String(req.body.expiresAt || ''), createdAt: nowIso()
    };
    db.inventoryBatches.push(batch);
    db.inventoryMovements.push({
      id: uid('mov'), itemId: item.id, type: 'entrada', quantity: item.quantity,
      previousQuantity: 0, newQuantity: item.quantity, supplierId: item.supplierId || null,
      lot: batch.lot, expiresAt: batch.expiresAt, reason: 'Estoque inicial', createdBy: req.session.user.id, createdAt: nowIso()
    });
  }
  audit(db, req, 'material_criado', item.id);
  writeDb(db);
  res.status(201).json(item);
});

app.post('/api/inventory/movements', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  const item = db.inventoryItems.find(x => x.id === String(req.body.itemId || '') && x.active !== false);
  if (!item) return res.status(404).json({ error: 'Material não encontrado.' });
  const type = String(req.body.type || '');
  if (!['entrada','saida','devolucao','ajuste'].includes(type)) return res.status(400).json({ error: 'Tipo de movimentação inválido.' });
  const quantity = type === 'ajuste' ? 0 : wholeNumber(req.body.quantity, 1);
  if (quantity === null) return res.status(400).json({ error: 'Informe uma quantidade inteira maior que zero.' });

  const previousQuantity = Number(item.quantity || 0);
  let newQuantity = previousQuantity;
  if (type === 'entrada' || type === 'devolucao') newQuantity = previousQuantity + quantity;
  if (type === 'saida') {
    if (quantity > previousQuantity) return res.status(400).json({ error: 'Quantidade indisponível em estoque.' });
    newQuantity = previousQuantity - quantity;
  }
  if (type === 'ajuste') {
    newQuantity = wholeNumber(req.body.newQuantity, 0);
    if (newQuantity === null) return res.status(400).json({ error: 'Informe a quantidade contada no ajuste (número inteiro, zero ou mais).' });
  }

  item.quantity = newQuantity;
  item.updatedAt = nowIso();

  if ((type === 'entrada' || type === 'devolucao') && quantity > 0) {
    db.inventoryBatches.push({
      id: uid('batch'), itemId: item.id, lot: String(req.body.lot || 'SEM LOTE'),
      quantity, expiresAt: String(req.body.expiresAt || ''), createdAt: nowIso()
    });
  }

  if (newQuantity < previousQuantity) consumeBatches(db, item, previousQuantity - newQuantity);
  if (type === 'ajuste' && newQuantity > previousQuantity) {
    db.inventoryBatches.push({ id: uid('batch'), itemId: item.id, lot: 'AJUSTE', quantity: newQuantity - previousQuantity, expiresAt: '', createdAt: nowIso() });
  }

  const movement = {
    id: uid('mov'), itemId: item.id, type, quantity: type === 'ajuste' ? Math.abs(newQuantity - previousQuantity) : quantity,
    previousQuantity, newQuantity,
    sector: String(req.body.sector || ''),
    responsible: String(req.body.responsible || ''),
    supplierId: String(req.body.supplierId || ''),
    lot: String(req.body.lot || ''),
    expiresAt: String(req.body.expiresAt || ''),
    reason: String(req.body.reason || ''),
    notes: String(req.body.notes || ''),
    createdBy: req.session.user.id,
    createdAt: nowIso()
  };
  db.inventoryMovements.push(movement);
  audit(db, req, `estoque_${type}`, item.id, { movementId: movement.id, previousQuantity, newQuantity });
  writeDb(db);
  res.status(201).json(movement);
});

app.get('/api/inventory/movements', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  res.json(db.inventoryMovements.slice().reverse().map(m => ({
    ...m,
    item: db.inventoryItems.find(i => i.id === m.itemId) || null,
    supplier: db.suppliers.find(s => s.id === m.supplierId) || null
  })));
});

app.get('/api/inventory/requests', allowRoles('almoxarifado','admin','medico','triagem','atendimento'), (req, res) => {
  const db = readDb();
  let items = db.inventoryRequests;
  if (!['almoxarifado','admin'].includes(req.session.user.role)) items = items.filter(x => x.requestedBy === req.session.user.id);
  res.json(items.slice().reverse().map(r => ({
    ...r,
    item: db.inventoryItems.find(i => i.id === r.itemId) || null
  })));
});

app.post('/api/inventory/requests', allowRoles('almoxarifado','admin','medico','triagem','atendimento'), (req, res) => {
  const db = readDb();
  const item = db.inventoryItems.find(x => x.id === String(req.body.itemId || '') && x.active !== false);
  if (!item) return res.status(404).json({ error: 'Material não encontrado.' });
  const quantity = wholeNumber(req.body.quantity === undefined ? 1 : req.body.quantity, 1);
  if (quantity === null) return res.status(400).json({ error: 'Informe uma quantidade inteira maior que zero.' });
  const request = {
    id: uid('ireq'), itemId: item.id, quantity,
    sector: String(req.body.sector || ''),
    reason: String(req.body.reason || ''),
    status: 'pendente',
    requestedBy: req.session.user.id,
    requestedRole: req.session.user.role,
    createdAt: nowIso(),
    updatedAt: nowIso()
  };
  db.inventoryRequests.push(request);
  audit(db, req, 'solicitar_material', request.id, { itemId: item.id, quantity });
  writeDb(db);
  res.status(201).json(request);
});

app.patch('/api/inventory/requests/:id/status', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  const request = db.inventoryRequests.find(x => x.id === req.params.id);
  if (!request) return res.status(404).json({ error: 'Solicitação não encontrada.' });
  const nextStatus = String(req.body.status || '');
  if (!['em_analise','aprovada','entregue','recusada'].includes(nextStatus)) return res.status(400).json({ error: 'Status inválido.' });

  if (!REQUEST_TRANSITIONS[request.status]?.includes(nextStatus)) {
    return res.status(409).json({ error: 'Esta mudança de status não é permitida para a solicitação.' });
  }

  if (nextStatus === 'entregue') {
    const item = db.inventoryItems.find(x => x.id === request.itemId);
    if (!item) return res.status(404).json({ error: 'Material não encontrado.' });
    if (Number(item.quantity || 0) < Number(request.quantity || 0)) return res.status(400).json({ error: 'Quantidade indisponível em estoque.' });
    const previousQuantity = Number(item.quantity || 0);
    item.quantity = previousQuantity - Number(request.quantity || 0);
    item.updatedAt = nowIso();
    consumeBatches(db, item, Number(request.quantity || 0));
    db.inventoryMovements.push({
      id: uid('mov'), itemId: item.id, type: 'saida', quantity: Number(request.quantity || 0),
      previousQuantity, newQuantity: item.quantity, sector: request.sector,
      responsible: 'Solicitação aprovada', reason: request.reason || 'Solicitação de setor',
      requestId: request.id, createdBy: req.session.user.id, createdAt: nowIso()
    });
  }
  request.status = nextStatus;
  request.updatedAt = nowIso();
  request.reviewedBy = req.session.user.id;
  audit(db, req, 'atualizar_solicitacao_material', request.id, { status: nextStatus });
  writeDb(db);
  res.json(request);
});

app.get('/api/inventory/stats', allowRoles('almoxarifado','admin'), (req, res) => {
  const db = readDb();
  const today = hospitalDate();
  const items = db.inventoryItems.filter(x => x.active !== false);
  const expiringLimit = hospitalDate(new Date(Date.now() + 30 * 86400000));
  const expiringIds = new Set(db.inventoryBatches.filter(b => b.expiresAt && b.expiresAt >= today && b.expiresAt <= expiringLimit && Number(b.quantity || 0) > 0).map(b => b.itemId));
  res.json({
    totalItems: items.length,
    lowStock: items.filter(x => Number(x.quantity || 0) > 0 && Number(x.quantity || 0) <= Number(x.minStock || 0)).length,
    outOfStock: items.filter(x => Number(x.quantity || 0) <= 0).length,
    expiringSoon: expiringIds.size,
    entriesToday: db.inventoryMovements.filter(x => x.type === 'entrada' && hospitalDate(new Date(x.createdAt)) === today).length,
    exitsToday: db.inventoryMovements.filter(x => x.type === 'saida' && hospitalDate(new Date(x.createdAt)) === today).length,
    pendingRequests: db.inventoryRequests.filter(x => ['pendente','em_analise','aprovada'].includes(x.status)).length
  });
});

app.get('/api/admin/audit', allowRoles('admin'), (req, res) => {
  const db = readDb();
  res.json(db.auditLogs.slice(-200).reverse());
});

app.get('/tv', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tv.html')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota da API não encontrada.' }));
app.use((req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Erros inesperados não mostram caminhos nem detalhes internos para quem acessa.
app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) console.error(error);
  res.status(status).json({ error: status === 500 ? 'Erro interno. Tente novamente.' : 'Requisição inválida.' });
});

module.exports = app;

// Na Vercel quem recebe as requisições é a própria plataforma.
if (!isVercel) app.listen(PORT, HOST, () => {
  console.log(`SENTINELA HMV disponível em http://localhost:${PORT}`);
  if (!isExposed) console.log('Logins demo: MEDICO / 123456 | ATENDIMENTO / 123456 | TRIAGEM / 123456 | ALMOXARIFADO / 123456 | ADMIN / 123456');
});
