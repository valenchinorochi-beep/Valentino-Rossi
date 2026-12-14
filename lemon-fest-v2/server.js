const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const db = require('./db');

// ---------- Configuración ----------
// Funciona tanto con carpetas (src/, public/) como con todos los archivos sueltos en la raíz.
const ROOT = fs.existsSync(path.join(__dirname, 'evento.json')) ? __dirname : path.join(__dirname, '..');
const PUBLIC_DIR = fs.existsSync(path.join(ROOT, 'public')) ? path.join(ROOT, 'public') : ROOT;
const EVENTO = JSON.parse(fs.readFileSync(path.join(ROOT, 'evento.json'), 'utf8'));
const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const STAFF_PIN = process.env.STAFF_PIN || '1234';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const MP_ON = EVENTO.mercadopago?.habilitado && !!MP_TOKEN;
const TRANSF_ON = !!EVENTO.transferencia?.habilitada;
const RESERVA_MP_MS = 30 * 60 * 1000; // una orden MP sin pagar reserva lugar 30 min
const RESERVA_TRANSF_MS = 3 * 60 * 60 * 1000; // transferencia sin comprobante: 3 h

if (!process.env.ADMIN_PASSWORD || !process.env.STAFF_PIN) {
  console.warn('⚠️  Usando ADMIN_PASSWORD / STAFF_PIN por defecto. Configuralos antes de publicar.');
}
if (EVENTO.mercadopago?.habilitado && !MP_TOKEN) {
  console.warn('⚠️  Mercado Pago está habilitado en evento.json pero falta MP_ACCESS_TOKEN: queda desactivado.');
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false }));

// Servir la librería del escáner desde node_modules
app.get('/vendor/html5-qrcode.min.js', (req, res) =>
  res.sendFile(require.resolve('html5-qrcode/html5-qrcode.min.js'))
);
// Solo se sirven estos archivos públicos (nunca el código del servidor ni la configuración)
const PUBLICOS = { '/': 'index.html', '/orden': 'orden.html', '/scanner': 'scanner.html', '/admin': 'admin.html', '/styles.css': 'styles.css', '/limon.svg': 'limon.svg' };
for (const [ruta, archivo] of Object.entries(PUBLICOS)) {
  const enviar = (req, res) => res.sendFile(path.join(PUBLIC_DIR, archivo));
  app.get(ruta, enviar);
  if (archivo.endsWith('.html') && ruta !== '/') app.get(`/${archivo}`, enviar);
}

// ---------- Utilidades ----------
// FECHA_SIMULADA solo sirve para probar las tandas (ej: 2026-11-28T12:00:00-03:00). No usar en producción.
const OFFSET_SIM = process.env.FECHA_SIMULADA ? Date.parse(process.env.FECHA_SIMULADA) - Date.now() : 0;
const now = () => Date.now() + OFFSET_SIM;
const nuevoId = () => crypto.randomBytes(12).toString('base64url');
const nuevoCodigo = () => 'TK-' + crypto.randomBytes(16).toString('base64url');
const limpio = (s, max = 120) => String(s ?? '').trim().slice(0, max);

// Tandas: cada una vale desde las 00:00 de "desde" hasta "hasta" a las 23:59 (o a "hastaHora"), hora Argentina.
// Además, cada tanda tiene un cupo: si se agota antes de su fecha, se abre la siguiente en el momento.
const TZ = EVENTO.zonaHoraria || '-03:00';
const TANDAS = EVENTO.tandas.map((t) => ({
  ...t,
  inicio: Date.parse(`${t.desde}T${t.desdeHora || '00:00'}:00${TZ}`),
  fin: t.hastaHora ? Date.parse(`${t.hasta}T${t.hastaHora}:00${TZ}`) - 1 : Date.parse(`${t.hasta}T23:59:59.999${TZ}`),
}));
// Promos por tanda: "promos": [{ tanda, cantidad, precio, maximo }] (maximo vacío = sin tope, solo el cupo)
const PROMOS = [].concat(EVENTO.promos || [], EVENTO.promo ? [EVENTO.promo] : [])
  .filter((p) => p && p.tanda && p.cantidad > 1 && p.precio > 0)
  .map((p) => ({ ...p, maximo: Number.isFinite(Number(p.maximo)) && p.maximo !== null && p.maximo !== '' ? Number(p.maximo) : Infinity }));
const promosDe = (tandaId) => PROMOS.filter((p) => p.tanda === tandaId);
// Regalo por entrada (ej. trago): solo si la tanda tiene una única promo y esa promo trae regalo.
// Las primeras (packs × cantidad) entradas de la orden son las de la promo.
// Cada pack de promo puede traer tragos: "tragosPorPack" (si no está, uno por persona).
// Las entradas de la orden se reparten en orden: primero los packs, después las sueltas.
function regaloDeEntrada(order, n) {
  const ps = promosDe(order.tipo);
  const packs = Number(order.promo || 0);
  if (!packs || !ps.some((p) => p.regaloEntrada)) return null;
  let detalle = null;
  try { detalle = order.promo_detalle ? JSON.parse(order.promo_detalle) : null; } catch {}
  if (!detalle) {
    // órdenes viejas (sin detalle): se asume la promo con regalo más grande que entra en la compra
    const p = ps.filter((x) => x.regaloEntrada && x.cantidad * packs <= (order.cantidad || Infinity)).sort((a, b) => b.cantidad - a.cantidad)[0];
    if (!p) return null;
    detalle = [{ cantidad: p.cantidad, veces: packs }];
  }
  let pos = 0;
  for (const d of detalle) {
    const p = ps.find((x) => x.cantidad === d.cantidad);
    for (let k = 0; k < d.veces; k++) {
      if (n > pos && n <= pos + d.cantidad) {
        if (!p || !p.regaloEntrada) return null;
        const tragos = p.tragosPorPack != null ? Number(p.tragosPorPack) : d.cantidad;
        return n - pos <= tragos ? p.regaloEntrada : null;
      }
      pos += d.cantidad;
    }
  }
  return null;
}
// Mejor combinación de promos + entradas sueltas para n entradas (la más barata para el comprador).
// promos: [{ cantidad, precio }], quedan: cuántos packs de promo quedan en total para esa tanda
function totalCompra(n, tanda, promos = [], quedan = Infinity) {
  let mejor = { total: n * tanda.precio, packs: 0, detalle: [], sueltas: n };
  const buscar = (i, resto, packs, total, detalle) => {
    if (packs > quedan) return;
    if (i === promos.length) {
      const t = total + resto * tanda.precio;
      if (t < mejor.total || (t === mejor.total && packs > mejor.packs)) mejor = { total: t, packs, detalle: detalle.filter((d) => d.veces), sueltas: resto };
      return;
    }
    const p = promos[i];
    for (let k = 0; k * p.cantidad <= resto; k++) {
      buscar(i + 1, resto - k * p.cantidad, packs + k, total + k * p.precio, [...detalle, { cantidad: p.cantidad, precio: p.precio, veces: k }]);
    }
  };
  buscar(0, n, 0, 0, []);
  return mejor;
}
const INVITACION = { id: 'invitacion', nombre: 'Invitación', precio: 0 };
const tipoPorId = (id) => (id === INVITACION.id ? INVITACION : TANDAS.find((t) => t.id === id));
const ddmm = (iso) => iso.split('-').reverse().slice(0, 2).join('/');

// Condición SQL de órdenes que ocupan lugar: pagadas, o pendientes recientes (reserva temporal)
const OCUPA = `(estado = 'pagado'
  OR (estado = 'pendiente' AND metodo = 'mp' AND created_at > $1)
  OR (estado = 'pendiente' AND metodo = 'transfer' AND (comprobante IS NOT NULL OR created_at > $2)))`;
const paramsOcupa = () => [now() - RESERVA_MP_MS, now() - RESERVA_TRANSF_MS];

async function ocupadasPorTanda() {
  const rows = await db.all(`SELECT tipo, COALESCE(SUM(cantidad),0) AS n FROM orders WHERE ${OCUPA} GROUP BY tipo`, paramsOcupa());
  const m = {};
  for (const r of rows) m[r.tipo] = Number(r.n);
  return m;
}
async function promosUsadas(tandaId) {
  const rows = await db.all(`SELECT COALESCE(SUM(promo),0) AS n FROM orders WHERE promo > 0 AND tipo = $3 AND ${OCUPA}`, [...paramsOcupa(), tandaId]);
  return Number(rows[0].n);
}

// Calcula qué se está vendiendo ahora mismo
async function estadoVenta() {
  const ocupadas = await ocupadasPorTanda();
  const t = now();
  for (let i = 0; i < TANDAS.length; i++) {
    const tanda = TANDAS[i];
    const restantes = Math.max(0, tanda.cupo - (ocupadas[tanda.id] || 0));
    const terminada = t > tanda.fin || restantes <= 0;
    if (terminada) continue;
    // La 1ra tanda abre en su fecha. Las demás abren en su fecha o antes, si la anterior se agotó.
    if (t < tanda.inicio && i === 0) return { estado: 'proxima', abre: tanda.inicio };
    const res = { estado: 'abierta', tanda, indice: i, restantes, siguiente: TANDAS[i + 1] || null };
    const prs = promosDe(tanda.id).filter((p) => restantes >= p.cantidad);
    if (prs.length) {
      const maximo = Math.min(...prs.map((p) => p.maximo));
      const quedan = maximo === Infinity ? Infinity : maximo - (await promosUsadas(tanda.id));
      if (quedan > 0) {
        res.promos = prs.map((p) => ({ cantidad: p.cantidad, precio: p.precio, regalo: p.regalo || null })).sort((a, b) => a.cantidad - b.cantidad);
        res.promosQuedan = quedan;
        res.promo = { ...res.promos[res.promos.length - 1], quedan };
      }
    }
    return res;
  }
  // No queda ninguna tanda: o se vendió todo, o pasó la fecha
  return { estado: t > TANDAS[TANDAS.length - 1].fin ? 'cerrada' : 'agotada' };
}

function textoHasta(tanda) {
  return tanda.hastaHora ? `${ddmm(tanda.hasta)} a las ${parseInt(tanda.hastaHora, 10)}${tanda.hastaHora.endsWith(':00') ? '' : tanda.hastaHora.slice(2)} hs` : ddmm(tanda.hasta);
}

// Marca la orden como pagada (una sola vez) y genera las entradas.
async function marcarPagada(orderId, extra = {}) {
  const rows = await db.all(
    `UPDATE orders SET estado = 'pagado', paid_at = $2, mp_payment_id = COALESCE($3, mp_payment_id)
     WHERE id = $1 AND estado <> 'pagado' RETURNING *`,
    [orderId, now(), extra.mpPaymentId || null]
  );
  if (!rows.length) return false; // ya estaba pagada
  const o = rows[0];
  let asistentes = [];
  try { asistentes = JSON.parse(o.asistentes || '[]'); } catch {}
  for (let i = 1; i <= o.cantidad; i++) {
    // Cada entrada queda a nombre de su persona (si no hay datos, a nombre del comprador)
    const a = asistentes[i - 1];
    const nombre = a ? `${a.nombre} ${a.apellido}` : o.nombre;
    const dni = a ? a.dni : o.dni;
    await db.all(
      `INSERT INTO tickets (code, order_id, tipo, nombre, dni, n) VALUES ($1,$2,$3,$4,$5,$6)`,
      [nuevoCodigo(), o.id, o.tipo, nombre, dni, i]
    );
  }
  console.log(`✅ Orden ${o.id} pagada (${o.cantidad} x ${o.tipo}) - ${o.nombre}`);
  // Manda los QR por mail sin frenar la respuesta
  enviarEntradasPorMail(o.id).catch((e) => console.error('📧 Error enviando mail:', e.message));
  return true;
}

// ---------- Envío de entradas por mail (Brevo, por HTTPS: funciona en el plan gratis de Render) ----------
const BREVO_KEY = process.env.BREVO_API_KEY || '';
const MAIL_DE = process.env.EMAIL_REMITENTE || '';
const MAIL_NOMBRE = process.env.EMAIL_NOMBRE || EVENTO.nombre;
const MAIL_ON = !!(BREVO_KEY && MAIL_DE);
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nombreArchivo = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function enviarEntradasPorMail(orderId) {
  if (!MAIL_ON) { console.warn('📧 Mail desactivado: faltan BREVO_API_KEY o EMAIL_REMITENTE'); return { ok: false, error: 'El envío de mails no está configurado' }; }
  const o = (await db.all(`SELECT * FROM orders WHERE id = $1`, [orderId]))[0];
  if (!o || o.estado !== 'pagado') return { ok: false, error: 'La orden no está pagada' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(o.email || '')) return { ok: false, error: 'La orden no tiene un email válido' };
  const ts = await db.all(`SELECT code, n, nombre, dni FROM tickets WHERE order_id = $1 ORDER BY n`, [o.id]);
  const link = `${BASE_URL}/orden?id=${o.id}`;
  const tanda = tipoPorId(o.tipo)?.nombre || o.tipo;

  const adjuntos = [];
  for (const t of ts) {
    const png = await QRCode.toBuffer(t.code, { width: 600, margin: 2, errorCorrectionLevel: 'M' });
    adjuntos.push({ name: `entrada-${t.n}-${nombreArchivo(t.nombre)}.png`, content: png.toString('base64') });
  }
  const filas = ts.map((t) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #f0e6bf"><b>Entrada ${t.n}</b></td>
    <td style="padding:8px 12px;border-bottom:1px solid #f0e6bf">${escHtml(t.nombre)}<br><span style="color:#6d7566">DNI ${escHtml(t.dni)}</span>${regaloDeEntrada(o, t.n) ? `<br><b style="color:#3f7d34">${escHtml(regaloDeEntrada(o, t.n))}</b>` : ''}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #f0e6bf;color:#6d7566;font-size:13px">entrada-${t.n}-${escHtml(nombreArchivo(t.nombre))}.png</td></tr>`).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#fffbea;font-family:Arial,Helvetica,sans-serif;color:#22301f">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    <div style="background:#fde98a;border-radius:16px;padding:24px">
      <div style="font-size:30px;font-weight:900">🍋 ${escHtml(EVENTO.nombre)}</div>
      <div style="font-weight:700;margin-top:4px">${escHtml(EVENTO.fecha)}</div>
      ${EVENTO.lugar ? `<div>${escHtml(EVENTO.lugar)}</div>` : ''}
    </div>
    <div style="background:#fff;border:1px solid #efe6c4;border-radius:16px;padding:20px;margin-top:14px">
      <p style="margin-top:0">¡Hola ${escHtml(o.nombre.split(' ')[0])}! Tu pago fue confirmado ✅</p>
      <p>Te mandamos <b>${ts.length === 1 ? 'tu entrada' : `tus ${ts.length} entradas`}</b> (${escHtml(tanda)}). Cada una tiene su QR <b>adjunto en este mail</b>, a nombre de cada persona:</p>
      <table style="width:100%;border-collapse:collapse;font-size:15px">${filas}</table>
      <p style="margin:20px 0;text-align:center"><a href="${link}" style="background:#f5cf2a;color:#2a2a12;text-decoration:none;font-weight:800;padding:14px 22px;border-radius:12px;display:inline-block">Ver mis entradas</a></p>
      <p style="font-size:14px;color:#6d7566">En la puerta cada persona muestra <b>su QR</b> y <b>su DNI</b>. Cada QR se puede usar una sola vez: no lo compartas.${ts.length > 1 ? ' Reenviale a cada persona su QR.' : ''}</p>
    </div>
  </div></body></html>`;

  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: MAIL_NOMBRE, email: MAIL_DE },
      to: [{ email: o.email, name: o.nombre }],
      subject: `🍋 ${ts.length === 1 ? 'Tu entrada' : 'Tus entradas'} para ${EVENTO.nombre}`,
      htmlContent: html,
      attachment: adjuntos,
    }),
  });
  if (!r.ok) {
    const txt = await r.text();
    console.error(`📧 Brevo respondió ${r.status}: ${txt.slice(0, 300)}`);
    return { ok: false, error: `Brevo: ${r.status}` };
  }
  await db.all(`UPDATE orders SET email_enviado = $2 WHERE id = $1`, [o.id, now()]);
  console.log(`📧 Entradas enviadas a ${o.email} (orden ${o.id})`);
  return { ok: true };
}

// ---------- Sesiones (cookie firmada) ----------
function firmar(valor) {
  return crypto.createHmac('sha256', SECRET).update(valor).digest('base64url');
}
function crearSesion(res, rol) {
  const exp = now() + 24 * 60 * 60 * 1000;
  const v = `${rol}.${exp}`;
  res.setHeader(
    'Set-Cookie',
    `sesion=${v}.${firmar(v)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${BASE_URL.startsWith('https') ? '; Secure' : ''}`
  );
}
function leerRol(req) {
  const c = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith('sesion='));
  if (!c) return null;
  const [rol, exp, sig] = c.slice(7).split('.');
  if (!rol || !exp || !sig) return null;
  const esperado = firmar(`${rol}.${exp}`);
  if (sig.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  if (Number(exp) < now()) return null;
  return rol;
}
const requiere = (...roles) => (req, res, next) => {
  const rol = leerRol(req);
  if (!rol || !roles.includes(rol)) return res.status(401).json({ error: 'No autorizado' });
  req.rol = rol;
  next();
};

const intentos = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const reg = intentos.get(ip) || { n: 0, t: now() };
  if (now() - reg.t > 10 * 60 * 1000) { reg.n = 0; reg.t = now(); }
  if (reg.n >= 10) return res.status(429).json({ error: 'Demasiados intentos, esperá unos minutos' });
  const { rol, clave } = req.body || {};
  const ok = (rol === 'admin' && clave === ADMIN_PASSWORD) || (rol === 'staff' && clave === STAFF_PIN);
  if (!ok) {
    reg.n++; intentos.set(ip, reg);
    return res.status(401).json({ error: 'Clave incorrecta' });
  }
  intentos.delete(ip);
  crearSesion(res, rol);
  res.json({ ok: true, rol });
});
app.get('/api/sesion', (req, res) => res.json({ rol: leerRol(req) }));
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sesion=; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// ---------- Público ----------
app.get('/api/evento', async (req, res) => {
  const out = {
    nombre: EVENTO.nombre, fecha: EVENTO.fecha, lugar: EVENTO.lugar, descripcion: EVENTO.descripcion,
    moneda: EVENTO.moneda, maxPorCompra: EVENTO.maxPorCompra,
    metodos: { mp: MP_ON, transfer: TRANSF_ON },
    instagram: IG_CUENTA || null,
  };
  const v = await estadoVenta();
  out.estado = v.estado;
  if (v.estado === 'proxima') out.abre = v.abre;
  if (v.estado === 'abierta') {
    // Solo se manda la tanda vigente: nunca el precio de las próximas.
    const t = v.tanda;
    out.tanda = { nombre: t.nombre, precio: t.precio, hastaTexto: textoHasta(t), haySiguiente: !!v.siguiente };
    out.maxCompra = Math.min(EVENTO.maxPorCompra || 6, v.restantes);
    if (EVENTO.mostrarVendidasEn === t.id) {
      const r = await db.all(`SELECT COUNT(*) AS n FROM tickets WHERE tipo = $1`, [t.id]);
      out.vendidas = Number(r[0].n);
    }
    if (EVENTO.mostrarQuedanEn === t.id) out.quedan = v.restantes;
    if (v.promos) {
      const q = v.promosQuedan === Infinity ? null : v.promosQuedan;
      out.promos = v.promos;
      out.promosQuedan = q;
      out.promo = { ...v.promo, quedan: q };
    }
  }
  res.json(out);
});

app.post('/api/ordenes', async (req, res) => {
  try {
    const b = req.body || {};
    const email = limpio(b.email).toLowerCase();
    const telefono = limpio(b.telefono, 30);
    const metodo = b.metodo;
    const lista = Array.isArray(b.asistentes) ? b.asistentes : [];
    const cantidad = lista.length;
    if (!(cantidad >= 1 && cantidad <= (EVENTO.maxPorCompra || 6))) return res.status(400).json({ error: 'Cantidad inválida' });

    // Datos de cada persona: una entrada = un nombre, apellido y DNI
    const asistentes = [];
    const dnis = new Set();
    for (let i = 0; i < lista.length; i++) {
      const a = lista[i] || {};
      const nombre = limpio(a.nombre, 60), apellido = limpio(a.apellido, 60), dni = limpio(a.dni, 20).replace(/\D/g, '');
      const instagram = normalizarIG(a.instagram);
      const quien = cantidad > 1 ? ` (entrada ${i + 1})` : '';
      if (nombre.length < 2) return res.status(400).json({ error: `Falta el nombre${quien}` });
      if (apellido.length < 2) return res.status(400).json({ error: `Falta el apellido${quien}` });
      if (dni.length < 7 || dni.length > 9) return res.status(400).json({ error: `DNI inválido${quien}` });
      if (!instagram) return res.status(400).json({ error: `Falta el Instagram${quien} (ej: @usuario)` });
      if (dnis.has(dni)) return res.status(400).json({ error: `El DNI ${dni} está repetido: cada entrada tiene que ser de una persona distinta` });
      dnis.add(dni);
      asistentes.push({ nombre, apellido, dni, instagram });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Email inválido' });
    if (!((metodo === 'mp' && MP_ON) || (metodo === 'transfer' && TRANSF_ON))) return res.status(400).json({ error: 'Método de pago no disponible' });

    // El precio lo decide el servidor según la tanda vigente, nunca el navegador
    const v = await estadoVenta();
    if (v.estado !== 'abierta') return res.status(400).json({ error: 'La venta no está abierta en este momento' });
    const tipo = v.tanda;
    if (cantidad > v.restantes) return res.status(409).json({ error: `Solo quedan ${v.restantes} entradas a este precio` });
    const { packs, total, detalle, sueltas } = totalCompra(cantidad, tipo, v.promos || [], v.promosQuedan ?? Infinity);
    const esPromo = packs > 0;

    const id = nuevoId();
    const comprador = asistentes[0];
    await db.all(
      `INSERT INTO orders (id, created_at, nombre, email, dni, telefono, tipo, cantidad, total, metodo, estado, asistentes, promo, promo_detalle)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pendiente',$11,$12,$13)`,
      [id, now(), `${comprador.nombre} ${comprador.apellido}`, email, comprador.dni, telefono, tipo.id, cantidad, total, metodo, JSON.stringify(asistentes), packs, packs ? JSON.stringify(detalle.map((d) => ({ cantidad: d.cantidad, veces: d.veces }))) : null]
    );
    const nombre = `${comprador.nombre} ${comprador.apellido}`;

    if (metodo === 'transfer') return res.json({ id, url: `/orden?id=${id}` });

    // Mercado Pago Checkout Pro
    const pref = {
      items: [
        ...detalle.map((d) => ({ id: 'promo' + d.cantidad, title: `${EVENTO.nombre} - Promo ${d.cantidad} entradas (${tipo.nombre})`, quantity: d.veces, unit_price: d.precio, currency_id: EVENTO.moneda || 'ARS' })),
        ...(sueltas > 0 ? [{ id: tipo.id, title: `${EVENTO.nombre} - Entrada (${tipo.nombre})`, quantity: sueltas, unit_price: tipo.precio, currency_id: EVENTO.moneda || 'ARS' }] : []),
      ],
      payer: { name: nombre, email },
      external_reference: id,
      back_urls: {
        success: `${BASE_URL}/orden?id=${id}`,
        pending: `${BASE_URL}/orden?id=${id}`,
        failure: `${BASE_URL}/orden?id=${id}`,
      },
      notification_url: `${BASE_URL}/webhook/mp`,
      statement_descriptor: 'ENTRADAS',
      expires: true,
      expiration_date_to: new Date(now() + RESERVA_MP_MS).toISOString(),
    };
    if (BASE_URL.startsWith('https')) pref.auto_return = 'approved';
    const r = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: { Authorization: `Bearer ${MP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(pref),
    });
    const data = await r.json();
    if (!r.ok) {
      console.error('Error MP:', data);
      await db.all(`UPDATE orders SET estado = 'vencido' WHERE id = $1`, [id]);
      return res.status(502).json({ error: 'No se pudo iniciar el pago con Mercado Pago' });
    }
    res.json({ id, url: data.init_point });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Error interno' });
  }
});

// Consulta a MP los pagos de una orden (por si el webhook no llegó)
const ultimaConsulta = new Map();
async function verificarMP(order, paymentId) {
  if (!MP_ON) return;
  const k = order.id;
  if (!paymentId && now() - (ultimaConsulta.get(k) || 0) < 8000) return;
  ultimaConsulta.set(k, now());
  try {
    let pagos = [];
    if (paymentId) {
      const r = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, { headers: { Authorization: `Bearer ${MP_TOKEN}` } });
      if (r.ok) pagos = [await r.json()];
    } else {
      const r = await fetch(`https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(order.id)}`, { headers: { Authorization: `Bearer ${MP_TOKEN}` } });
      if (r.ok) pagos = (await r.json()).results || [];
    }
    for (const p of pagos) await procesarPagoMP(p);
  } catch (e) {
    console.error('verificarMP', e.message);
  }
}

async function procesarPagoMP(p) {
  if (!p || p.status !== 'approved') return;
  const rows = await db.all(`SELECT * FROM orders WHERE id = $1`, [p.external_reference]);
  const o = rows[0];
  if (!o) return;
  if (Number(p.transaction_amount) + 0.01 < Number(o.total)) {
    console.warn(`Monto pagado menor al total en orden ${o.id}`);
    return;
  }
  await marcarPagada(o.id, { mpPaymentId: String(p.id) });
}

app.post('/webhook/mp', async (req, res) => {
  res.sendStatus(200); // MP necesita respuesta rápida
  try {
    const tipo = req.query.type || req.query.topic || req.body?.type || req.body?.topic;
    const id = req.query['data.id'] || req.body?.data?.id || req.query.id;
    if (tipo !== 'payment' || !id || !MP_ON) return;
    // Siempre se vuelve a consultar el pago a MP, así no se puede falsificar el aviso.
    const r = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${MP_TOKEN}` } });
    if (r.ok) await procesarPagoMP(await r.json());
  } catch (e) {
    console.error('webhook', e.message);
  }
});

async function ordenPublica(o) {
  const out = {
    id: o.id, nombre: o.nombre, email: o.email, tipo: tipoPorId(o.tipo)?.nombre || o.tipo,
    cantidad: o.cantidad, total: o.total, metodo: o.metodo, estado: o.estado, promo: Number(o.promo) > 0,
    tieneComprobante: !!o.comprobante, mailEnviado: !!o.email_enviado, mailActivo: MAIL_ON, evento: { nombre: EVENTO.nombre, fecha: EVENTO.fecha, lugar: EVENTO.lugar },
    moneda: EVENTO.moneda,
  };
  if (o.metodo === 'transfer' && o.estado === 'pendiente') out.transferencia = EVENTO.transferencia;
  if (o.estado === 'pagado') {
    const ts = await db.all(`SELECT code, n, used_at, nombre, dni FROM tickets WHERE order_id = $1 ORDER BY n`, [o.id]);
    out.tickets = [];
    for (const t of ts) {
      out.tickets.push({ n: t.n, code: t.code, nombre: t.nombre, dni: t.dni, usado: !!t.used_at, regalo: regaloDeEntrada(o, t.n), qr: await QRCode.toDataURL(t.code, { width: 480, margin: 2, errorCorrectionLevel: 'M' }) });
    }
  }
  return out;
}

app.get('/api/ordenes/:id', async (req, res) => {
  let rows = await db.all(`SELECT * FROM orders WHERE id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Orden no encontrada' });
  if (rows[0].metodo === 'mp' && rows[0].estado !== 'pagado') {
    await verificarMP(rows[0], req.query.payment_id);
    rows = await db.all(`SELECT * FROM orders WHERE id = $1`, [req.params.id]);
  }
  res.json(await ordenPublica(rows[0]));
});

app.post('/api/ordenes/:id/comprobante', async (req, res) => {
  const { imagen, nota } = req.body || {};
  if (!imagen || !/^data:(image\/(png|jpe?g|webp)|application\/pdf);base64,/.test(imagen)) return res.status(400).json({ error: 'Subí una imagen o PDF del comprobante' });
  if (imagen.length > 7_000_000) return res.status(400).json({ error: 'El archivo es muy grande (máx. ~5 MB)' });
  const rows = await db.all(
    `UPDATE orders SET comprobante = $2, nota_pago = $3 WHERE id = $1 AND metodo = 'transfer' AND estado = 'pendiente' RETURNING id`,
    [req.params.id, imagen, limpio(nota, 200)]
  );
  if (!rows.length) return res.status(400).json({ error: 'Esta orden no acepta comprobantes' });
  res.json({ ok: true });
});

// ---------- Escáner (staff o admin) ----------
app.post('/api/scan', requiere('staff', 'admin'), async (req, res) => {
  let code = limpio(req.body?.code, 200);
  const m = code.match(/TK-[A-Za-z0-9_-]+/);
  if (m) code = m[0];
  const usados = await db.all(
    `UPDATE tickets SET used_at = $2, used_by = $3 WHERE code = $1 AND used_at IS NULL RETURNING *`,
    [code, now(), req.rol]
  );
  if (usados.length) {
    const t = usados[0];
    const o = (await db.all(`SELECT cantidad, tipo, promo, promo_detalle FROM orders WHERE id = $1`, [t.order_id]))[0];
    return res.json({ resultado: 'valido', code: t.code, nombre: t.nombre, dni: t.dni, tipo: tipoPorId(t.tipo)?.nombre || t.tipo, n: t.n, de: o?.cantidad, regalo: o ? regaloDeEntrada(o, t.n) : null, tragoEntregado: !!t.trago_entregado });
  }
  const ex = await db.all(`SELECT * FROM tickets WHERE code = $1`, [code]);
  if (ex.length) {
    const t = ex[0];
    return res.json({ resultado: 'usado', nombre: t.nombre, dni: t.dni, tipo: tipoPorId(t.tipo)?.nombre || t.tipo, usadoEn: Number(t.used_at) });
  }
  res.json({ resultado: 'invalido' });
});

app.get('/api/scan/stats', requiere('staff', 'admin'), async (req, res) => {
  const r = await db.all(`SELECT COUNT(*) AS total, COUNT(used_at) AS adentro FROM tickets`);
  res.json({ total: Number(r[0].total), adentro: Number(r[0].adentro) });
});

// ---------- Admin ----------
// ---------- Tragos incluidos (promos con regalo) ----------
const TANDAS_CON_REGALO = [...new Set(PROMOS.filter((p) => p.regaloEntrada).map((p) => p.tanda))];
async function listaTragos() {
  if (!TANDAS_CON_REGALO.length) return [];
  const ph = TANDAS_CON_REGALO.map((_, i) => '$' + (i + 1)).join(',');
  const out = [];
  // pagadas: cada entrada ya tiene su QR
  const rows = await db.all(
    `SELECT t.code, t.n, t.nombre, t.dni, t.used_at, t.trago_entregado, o.id AS orden, o.tipo, o.promo, o.promo_detalle, o.cantidad, o.asistentes, o.email
     FROM tickets t JOIN orders o ON o.id = t.order_id
     WHERE o.estado = 'pagado' AND o.promo > 0 AND o.tipo IN (${ph})
     ORDER BY t.nombre`,
    TANDAS_CON_REGALO
  );
  for (const r of rows) {
    const regalo = regaloDeEntrada({ tipo: r.tipo, promo: r.promo, promo_detalle: r.promo_detalle, cantidad: r.cantidad }, r.n);
    if (!regalo) continue;
    let ig = null;
    try { ig = (JSON.parse(r.asistentes || '[]')[r.n - 1] || {}).instagram || null; } catch {}
    out.push({ code: r.code, nombre: r.nombre, dni: r.dni, instagram: ig, regalo, orden: r.orden, grupo: Number(r.cantidad), pagado: true, ingreso: r.used_at ? Number(r.used_at) : null, entregado: r.trago_entregado ? Number(r.trago_entregado) : null });
  }
  // pendientes: el trago ya queda asignado a la persona apenas pone su nombre al comprar
  const pend = await db.all(
    `SELECT id, tipo, promo, promo_detalle, cantidad, asistentes, comprobante FROM orders
     WHERE estado = 'pendiente' AND promo > 0 AND tipo IN (${ph})`,
    TANDAS_CON_REGALO
  );
  for (const o of pend) {
    let as = [];
    try { as = JSON.parse(o.asistentes || '[]'); } catch {}
    as.forEach((a, i) => {
      const regalo = regaloDeEntrada(o, i + 1);
      if (!regalo) return;
      out.push({ code: null, nombre: [a.nombre, a.apellido].filter(Boolean).join(' '), dni: a.dni || '', instagram: a.instagram || null, regalo, orden: o.id, grupo: Number(o.cantidad), pagado: false, comprobante: !!o.comprobante, ingreso: null, entregado: null });
    });
  }
  out.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  return out;
}
app.get('/api/admin/tragos', requiere('admin'), async (req, res) => {
  const lista = await listaTragos();
  const pagos = lista.filter((x) => x.pagado);
  res.json({ lista, total: pagos.length, entregados: pagos.filter((x) => x.entregado).length, pendientesPago: lista.length - pagos.length });
});
// marcar / desmarcar (también lo puede hacer el staff desde el escáner)
app.post('/api/tragos/:code', requiere('staff', 'admin'), async (req, res) => {
  const entregar = req.body?.entregado !== false;
  const rows = await db.all(`UPDATE tickets SET trago_entregado = $2 WHERE code = $1 RETURNING code, trago_entregado`, [req.params.code, entregar ? now() : null]);
  if (!rows.length) return res.status(404).json({ error: 'Entrada no encontrada' });
  res.json({ ok: true, entregado: !!rows[0].trago_entregado });
});

app.get('/api/admin/resumen', requiere('admin'), async (req, res) => {
  const porTipo = [];
  const v = await estadoVenta();
  for (const t of [...TANDAS, INVITACION]) {
    const r = await db.all(`SELECT COUNT(*) AS vendidas, COUNT(used_at) AS ingresaron FROM tickets WHERE tipo = $1`, [t.id]);
    porTipo.push({ id: t.id, nombre: t.nombre, precio: t.precio, cupo: t.cupo || null, desde: t.desde, hasta: t.hasta, hastaTexto: t.desde ? textoHasta(t) : '', actual: v.tanda?.id === t.id, vendidas: Number(r[0].vendidas), ingresaron: Number(r[0].ingresaron) });
  }
  const promos = [];
  for (const tid of [...new Set(PROMOS.map((p) => p.tanda))]) {
    const ps = promosDe(tid);
    const r = await db.all(`SELECT COALESCE(SUM(promo),0) AS n FROM orders WHERE promo > 0 AND tipo = $1 AND estado = 'pagado'`, [tid]);
    const maximo = Math.min(...ps.map((p) => p.maximo));
    promos.push({ usadas: Number(r[0].n), maximo: maximo === Infinity ? null : maximo, detalle: ps.map((p) => ({ cantidad: p.cantidad, precio: p.precio })), cantidad: ps[0].cantidad, precio: ps[0].precio, tanda: tipoPorId(tid)?.nombre });
  }
  const promo = promos[0] || null;
  const tot = await db.all(`SELECT COUNT(*) AS vendidas, COUNT(used_at) AS ingresaron FROM tickets`);
  const rec = await db.all(`SELECT COALESCE(SUM(total),0) AS s FROM orders WHERE estado = 'pagado'`);
  const pend = await db.all(`SELECT COUNT(*) AS n FROM orders WHERE estado = 'pendiente' AND metodo = 'transfer' AND comprobante IS NOT NULL`);
  res.json({
    porTipo, promo, promos, cupoTotal: TANDAS.reduce((s, t) => s + (t.cupo || 0), 0) || null, vendidas: Number(tot[0].vendidas), ingresaron: Number(tot[0].ingresaron),
    recaudado: Number(rec[0].s), transferenciasARevisar: Number(pend[0].n), moneda: EVENTO.moneda,
  });
});

// ---------- Instagram: seguidores de la cuenta (subidos desde la exportación oficial) ----------
const IG_CUENTA = normalizarIG(process.env.INSTAGRAM_CUENTA || EVENTO.instagram || '');
function normalizarIG(v) {
  let s = String(v ?? '').trim().toLowerCase();
  const m = s.match(/instagram\.com\/(?:_u\/)?([a-z0-9._]{1,30})/);
  if (m) s = m[1];
  s = s.replace(/^@+/, '').replace(/[\/?#].*$/, '').trim();
  return /^[a-z0-9._]{1,30}$/.test(s) ? s : '';
}

// Lector mínimo de .zip (la exportación de Instagram viene en zip)
function leerZip(buf) {
  const zlib = require('zlib');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('El archivo no parece un .zip válido');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const archivos = [];
  for (let k = 0; k < total; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const metodo = buf.readUInt16LE(p + 10), comp = buf.readUInt32LE(p + 20);
    const nLen = buf.readUInt16LE(p + 28), eLen = buf.readUInt16LE(p + 30), cLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nombre = buf.slice(p + 46, p + 46 + nLen).toString('utf8');
    archivos.push({
      nombre,
      leer: () => {
        const ln = buf.readUInt16LE(local + 26), le = buf.readUInt16LE(local + 28);
        const datos = buf.slice(local + 30 + ln + le, local + 30 + ln + le + comp);
        return metodo === 0 ? datos : zlib.inflateRawSync(datos);
      },
    });
    p += 46 + nLen + eLen + cLen;
  }
  return archivos;
}

// Saca los usuarios de un archivo de seguidores (JSON o HTML de Instagram)
function usuariosDeTexto(txt) {
  const set = new Set();
  const add = (u) => { const n = normalizarIG(u); if (n) set.add(n); };
  try {
    const recorrer = (x) => {
      if (Array.isArray(x)) return x.forEach(recorrer);
      if (x && typeof x === 'object') {
        if (Array.isArray(x.string_list_data)) {
          for (const d of x.string_list_data) { if (d.value) add(d.value); else if (d.href) add(d.href); }
          if (!x.string_list_data.some((d) => d.value) && x.title) add(x.title);
          return;
        }
        Object.values(x).forEach(recorrer);
      }
    };
    recorrer(JSON.parse(txt));
    if (set.size) return set;
  } catch {}
  for (const m of txt.matchAll(/instagram\.com\/(?:_u\/)?([A-Za-z0-9._]{1,30})/g)) add(m[1]);
  ['accounts', 'explore', 'p', 'reel', 'stories', 'about', 'legal', 'direct'].forEach((x) => set.delete(x));
  return set;
}

function extraerSeguidores(buf, nombreArchivo) {
  const esZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (!esZip) return { usuarios: usuariosDeTexto(buf.toString('utf8')), archivos: [nombreArchivo || 'archivo'] };
  const todos = leerZip(buf);
  const elegidos = todos.filter((f) => /(^|\/)followers(_\d+)?\.(json|html)$/i.test(f.nombre));
  if (!elegidos.length) throw new Error('En el zip no encontré el archivo de seguidores (followers_1.json). ¿Elegiste "Seguidores y seguidos" al exportar?');
  const usuarios = new Set();
  for (const f of elegidos) for (const u of usuariosDeTexto(f.leer().toString('utf8'))) usuarios.add(u);
  return { usuarios, archivos: elegidos.map((f) => f.nombre.split('/').pop()) };
}

let cacheSeguidores = null;
async function seguidores() {
  if (cacheSeguidores) return cacheSeguidores;
  const rows = await db.all(`SELECT username FROM ig_seguidores`);
  const meta = (await db.all(`SELECT valor FROM ajustes WHERE clave = 'ig_actualizado'`))[0];
  cacheSeguidores = { set: new Set(rows.map((r) => r.username)), actualizado: meta ? Number(meta.valor) : null };
  return cacheSeguidores;
}

app.post('/api/admin/seguidores', requiere('admin'), express.raw({ type: () => true, limit: '120mb' }), async (req, res) => {
  try {
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'No llegó ningún archivo' });
    const { usuarios, archivos } = extraerSeguidores(req.body, req.query.nombre);
    if (usuarios.size === 0) return res.status(400).json({ error: 'No encontré seguidores en ese archivo. Subí el .zip de la exportación o el followers_1.json' });
    await db.all(`DELETE FROM ig_seguidores`);
    const lista = [...usuarios];
    for (let i = 0; i < lista.length; i += 400) {
      const parte = lista.slice(i, i + 400);
      await db.all(`INSERT INTO ig_seguidores (username) VALUES ${parte.map((_, j) => `($${j + 1})`).join(',')}`, parte);
    }
    await db.all(`DELETE FROM ajustes WHERE clave = 'ig_actualizado'`);
    await db.all(`INSERT INTO ajustes (clave, valor) VALUES ('ig_actualizado', $1)`, [String(now())]);
    cacheSeguidores = null;
    console.log(`📸 Lista de seguidores actualizada: ${lista.length} (${archivos.join(', ')})`);
    res.json({ ok: true, cantidad: lista.length, archivos });
  } catch (e) {
    console.error('seguidores', e.message);
    res.status(400).json({ error: e.message || 'No se pudo leer el archivo' });
  }
});

app.get('/api/admin/seguidores', requiere('admin'), async (req, res) => {
  const s = await seguidores();
  res.json({ cantidad: s.set.size, actualizado: s.actualizado, cuenta: IG_CUENTA || null });
});

app.get('/api/admin/ordenes', requiere('admin'), async (req, res) => {
  const filtro = req.query.filtro || 'revisar';
  const q = limpio(req.query.q, 60).toLowerCase();
  let where = '1=1';
  if (filtro === 'revisar') where = `estado = 'pendiente' AND metodo = 'transfer' AND comprobante IS NOT NULL`;
  else if (filtro === 'pagadas') where = `estado = 'pagado'`;
  else if (filtro === 'pendientes') where = `estado = 'pendiente'`;
  const params = [];
  if (q) {
    params.push(`%${q}%`);
    where += ` AND (LOWER(nombre) LIKE $1 OR LOWER(email) LIKE $1 OR dni LIKE $1 OR id LIKE $1 OR LOWER(COALESCE(asistentes,'')) LIKE $1)`;
  }
  const rows = await db.all(
    `SELECT id, created_at, nombre, email, dni, telefono, tipo, cantidad, total, metodo, estado, nota_pago, paid_at, asistentes, promo,
       CASE WHEN comprobante IS NULL THEN 0 ELSE 1 END AS tiene_comprobante, email_enviado
     FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT 300`,
    params
  );
  const parse = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };
  const seg = await seguidores();
  const hayLista = seg.set.size > 0;
  const marcar = (lista) => lista.map((a) => ({ ...a, sigue: !a.instagram ? null : hayLista ? seg.set.has(a.instagram) : null }));
  res.json(rows.map((r) => ({ ...r, asistentes: marcar(parse(r.asistentes)), promo: Number(r.promo) > 0, promoPacks: Number(r.promo) || 0, email_enviado: r.email_enviado ? Number(r.email_enviado) : null, created_at: Number(r.created_at), paid_at: r.paid_at ? Number(r.paid_at) : null, tipoNombre: tipoPorId(r.tipo)?.nombre || r.tipo })));
});

app.get('/api/admin/ordenes/:id/comprobante', requiere('admin'), async (req, res) => {
  const rows = await db.all(`SELECT comprobante FROM orders WHERE id = $1`, [req.params.id]);
  const c = rows[0]?.comprobante;
  if (!c) return res.sendStatus(404);
  const [meta, b64] = c.split(',');
  res.type(meta.slice(5, meta.indexOf(';'))).send(Buffer.from(b64, 'base64'));
});

app.post('/api/admin/ordenes/:id/reenviar', requiere('admin'), async (req, res) => {
  res.json(await enviarEntradasPorMail(req.params.id));
});

app.post('/api/admin/ordenes/:id/aprobar', requiere('admin'), async (req, res) => {
  const ok = await marcarPagada(req.params.id);
  res.json({ ok });
});

app.post('/api/admin/ordenes/:id/rechazar', requiere('admin'), async (req, res) => {
  const rows = await db.all(`UPDATE orders SET estado = 'rechazado' WHERE id = $1 AND estado = 'pendiente' RETURNING id`, [req.params.id]);
  res.json({ ok: rows.length > 0 });
});

// Invitaciones / cortesías: entradas sin pago
app.post('/api/admin/cortesia', requiere('admin'), async (req, res) => {
  const b = req.body || {};
  const tipo = INVITACION;
  const cantidad = parseInt(b.cantidad, 10) || 1;
  const nombre = limpio(b.nombre);
  if (nombre.length < 2 || cantidad < 1 || cantidad > 50) return res.status(400).json({ error: 'Datos inválidos' });
  const id = nuevoId();
  await db.all(
    `INSERT INTO orders (id, created_at, nombre, email, dni, telefono, tipo, cantidad, total, metodo, estado)
     VALUES ($1,$2,$3,$4,$5,'',$6,$7,0,'cortesia','pendiente')`,
    [id, now(), nombre, limpio(b.email) || '-', limpio(b.dni, 20).replace(/\D/g, '') || '-', tipo.id, cantidad]
  );
  await marcarPagada(id);
  res.json({ id, url: `/orden?id=${id}` });
});

app.get('/api/admin/export.csv', requiere('admin'), async (req, res) => {
  const rows = await db.all(
    `SELECT t.code, t.nombre, t.dni, t.tipo, t.n, t.used_at, o.email, o.telefono, o.metodo, o.id AS orden
     FROM tickets t JOIN orders o ON o.id = t.order_id ORDER BY t.nombre`
  );
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lineas = ['codigo,nombre,dni,tipo,numero,ingreso,email,telefono,metodo,orden'];
  for (const r of rows) {
    lineas.push([r.code, r.nombre, r.dni, tipoPorId(r.tipo)?.nombre || r.tipo, r.n, r.used_at ? new Date(Number(r.used_at)).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' }) : '', r.email, r.telefono, r.metodo, r.orden].map(esc).join(','));
  }
  res.setHeader('Content-Disposition', 'attachment; filename="entradas.csv"');
  res.type('text/csv; charset=utf-8').send('﻿' + lineas.join('\n'));
});

// ---------- Arranque ----------
db.init().then(() => {
  app.listen(PORT, () => {
    console.log(`🎉 ${EVENTO.nombre} corriendo en ${BASE_URL} (base de datos: ${db.kind()})`);
    console.log(`   Instagram: ${IG_CUENTA ? '@' + IG_CUENTA : '(sin INSTAGRAM_CUENTA)'}`);
    console.log(`   Mercado Pago: ${MP_ON ? 'activo' : 'inactivo'} · Transferencia: ${TRANSF_ON ? 'activa' : 'inactiva'} · Mails: ${MAIL_ON ? 'activos (' + MAIL_DE + ')' : 'inactivos'}`);
  });
});
