// Vercel Serverless Function: interpreta texto o fotos de tickets con Claude.
// La clave ANTHROPIC_API_KEY vive solo en Vercel (nunca llega al navegador).
const SUPABASE_URL = "https://excrczznrjevdosmlhmy.supabase.co";
const SUPABASE_KEY = "sb_publishable_bg0Fgc8i4VGhQ1IZhAUtcA_2vOpoylC";
const MODEL = "claude-haiku-5-5";

const CATS_OUT = ["Súper/comida","Delivery/salidas","Transporte","Alquiler/expensas","Servicios","Celu/internet","Suscripciones","Ropa","Salud","Educación","Regalos","Insumos emprendimiento","Cuotas/préstamos","Intereses/comisiones","Ahorro/inversión","Otros"];
const CATS_IN = ["Sueldo","Emprendimiento","Changas/extras","Otros"];
const MEDIOS = ["Efectivo","Billetera virtual","Banco","Crédito"];

function normMedio(v) {
  v = String(v || "");
  if (MEDIOS.includes(v)) return v;
  if (/mercado ?pago|ual[aá]|naranja|brubank|lemon|personal ?pay|modo|billetera|cuenta dni/i.test(v)) return "Billetera virtual";
  if (/cr[eé]dito|tarjeta|visa|master|amex/i.test(v)) return "Crédito";
  if (/d[eé]bito|transf|banco|cbu/i.test(v)) return "Banco";
  return "Efectivo";
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  if (!token) return res.status(401).json({ error: "Tenés que iniciar sesión" });

  // 1) Verificar usuario y descontar 1 uso del día (límite en la base de datos)
  const rpc = await fetch(`${SUPABASE_URL}/rest/v1/rpc/usar_ia`, {
    method: "POST",
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  if (rpc.status === 401 || rpc.status === 403) return res.status(401).json({ error: "Sesión vencida, volvé a entrar" });
  const usados = await rpc.json().catch(() => null);
  if (!rpc.ok) {
    const msg = JSON.stringify(usados || "");
    if (msg.includes("limite")) return res.status(429).json({ error: "Llegaste al límite de 20 lecturas por hoy. Mañana se renueva." });
    return res.status(500).json({ error: "No se pudo verificar el uso" });
  }

  // 2) Armar el pedido
  const { texto = "", imagenes = [], documentos = [], hoy } = req.body || {};
  const docs = (Array.isArray(documentos) ? documentos : []).slice(0, 2)
    .filter(d => d && d.media_type === "application/pdf" && typeof d.data === "string" && d.data.length < 3_600_000);
  const imgs = (Array.isArray(imagenes) ? imagenes : []).slice(0, 4)
    .filter(i => i && /^image\/(jpeg|png|webp)$/.test(i.media_type) && typeof i.data === "string" && i.data.length < 3_000_000);
  const t = String(texto).slice(0, 1500);
  if (!t.trim() && !imgs.length && !docs.length) return res.status(400).json({ error: "Mandá un texto, una foto o un PDF" });
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(hoy || "") ? hoy : new Date().toISOString().slice(0, 10);

  const prompt = `Convertí esto en movimientos de plata de una persona en Argentina. Hoy es ${fecha}.
Texto del usuario: """${t || "(ver archivos adjuntos)"}"""
${imgs.length || docs.length ? `Hay ${imgs.length} imagen(es) y ${docs.length} PDF adjunto(s).
- Si es un TICKET o factura: un solo gasto por el TOTAL.
- Si es un RESUMEN DE TARJETA DE CRÉDITO: cada consumo del período es un gasto con medio "Crédito". Usá como fecha la FECHA DE VENCIMIENTO del resumen (así cuenta en el mes en que se paga) y poné la fecha del consumo al principio de desc (ej: "12/10 Shell"). En cuotas, el monto es SOLO la cuota de este resumen y agregá "(cuota 3/6)" en desc. IGNORÁ el pago del resumen anterior, saldos anteriores, créditos por devolución de percepciones y el "pago mínimo". Impuestos, IVA, sellos, percepciones e intereses del período: un solo gasto "Intereses/comisiones" con la suma. CONSUMOS EN DÓLARES (los que tienen importe en la columna DÓLARES/U$S o dicen "USD" en la descripción): SIEMPRE incluilos en movs con "usd": <importe en dólares> y "monto": 0. Nunca los omitas ni pongas los dólares como si fueran pesos. BONIFICACIONES o devoluciones del período (ej. "BONIF. PROMO CUOTA SOCIAL"): devolvé cada una como tipo "in", cat "Otros", medio "Crédito", desc "Bonificación ..." con el importe en positivo. En "resumen", total_pesos es el SALDO ACTUAL en pesos a pagar y total_usd es el SALDO ACTUAL en dólares a pagar (puede ser menor que la suma de consumos en dólares).
- Si es un comprobante de transferencia: un movimiento con medio "Banco" o "Billetera virtual".` : ""}
Reglas:
- "luca"/"lucas" = mil (20 lucas = 20000). Montos en pesos, número sin símbolos.
- tipo "out" si gastó/pagó/compró; "in" si cobró/vendió/le pagaron.
- cat para "out", una de: ${CATS_OUT.join(", ")}.
- cat para "in", una de: ${CATS_IN.join(", ")}.
- medio, uno de: ${MEDIOS.join(", ")}. Mercado Pago, Ualá, Naranja X, etc. = "Billetera virtual". Débito o transferencia = "Banco". Si no se sabe: "Efectivo".
- fecha AAAA-MM-DD: la del ticket si se ve, si no hoy (o "ayer" si lo dice).
- desc: comercio o detalle corto (máx 40 caracteres).
Respondé SOLO con JSON válido, sin texto extra: {"movs":[{"tipo":"out","monto":3500,"cat":"Súper/comida","medio":"Efectivo","fecha":"${fecha}","desc":"Súper"}]}. Si es un RESUMEN DE TARJETA agregá además "resumen":{"tarjeta":"Visa BBVA","vencimiento":"AAAA-MM-DD","total_pesos":123.45,"total_usd":0} con el saldo a pagar del resumen. Si no hay montos: {"movs":[]}. Si el PDF está protegido con contraseña o no se puede leer: {"movs":[],"error":"pdf_ilegible"}.`;

  const content = [...docs.map(d => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } })), ...imgs.map(i => ({ type: "image", source: { type: "base64", media_type: i.media_type, data: i.data } })), { type: "text", text: prompt }];

  // 3) Llamar a Claude
  // Toma solo la clave (sk-ant-...) aunque se haya pegado texto de más
  const raw = String(process.env.ANTHROPIC_API_KEY || "");
  const KEY = (raw.match(/sk-ant-[A-Za-z0-9_\-]+/) || [""])[0];
  if (!KEY) { console.error("ANTHROPIC_API_KEY falta o no tiene formato sk-ant-..."); return res.status(500).json({ error: "La clave de la IA no está bien configurada en Vercel" }); }
  let r;
  try {
    r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: docs.length ? 6000 : 2000, messages: [{ role: "user", content }] }),
    });
  } catch (e) { console.error("Error de red llamando a la IA:", e && e.name); return res.status(502).json({ error: "No se pudo conectar con la IA. Probá en un rato." }); }
  const out = await r.json().catch(() => null);
  if (!r.ok) {
    console.error("La IA respondió", r.status, JSON.stringify(out).slice(0, 500));
    const t = out?.error?.type || "";
    if (r.status === 429 || /rate|limit|credit|billing/i.test(JSON.stringify(out))) return res.status(503).json({ error: "La IA no está disponible ahora (límite o crédito agotado). Cargalo a mano." });
    return res.status(502).json({ error: "La IA respondió con error " + r.status + (t ? " (" + t + ")" : "") });
  }
  const txt = (out.content || []).filter(c => c.type === "text").map(c => c.text).join("");
  let data; try { data = JSON.parse((txt.match(/\{[\s\S]*\}/) || ["{}"])[0]); } catch { data = {}; }

  // 4) Limpiar y devolver
  if (data.error === "pdf_ilegible") return res.status(422).json({ error: "No pude leer el PDF (puede tener contraseña). Probá con una captura de pantalla del resumen." });
  const movs = (Array.isArray(data.movs) ? data.movs : []).slice(0, 80).map(m => {
    const tipo = m.tipo === "in" ? "in" : "out", cats = tipo === "in" ? CATS_IN : CATS_OUT;
    // Rescate de dólares: si la descripción dice USD y no vino "usd", lo sacamos de ahí
    if (!(+m.usd > 0)) {
      const mm = String(m.desc || "").match(/(?:USD|U\$S|US\$)\s*([\d]+(?:[.,]\d{1,2})?)/i);
      if (mm) { m.usd = parseFloat(mm[1].replace(",", ".")); if (+m.monto > 0 && +m.monto < 1000) m.monto = 0; }
      else if (/\b(USD|U\$S)\b/i.test(String(m.desc || "")) && +m.monto > 0 && +m.monto < 1000) { m.usd = +m.monto; m.monto = 0; }
    }
    return {
      tipo, monto: Math.abs(Math.round((+m.monto || 0) * 100) / 100),
      cat: cats.includes(m.cat) ? m.cat : "Otros",
      medio: normMedio(m.medio),
      fecha: /^\d{4}-\d{2}-\d{2}$/.test(m.fecha || "") ? m.fecha : fecha,
      desc: String(m.desc || "").slice(0, 60),
      ...(+m.usd > 0 ? { usd: Math.round(+m.usd * 100) / 100 } : {}),
    };
  }).filter(m => m.monto > 0 || m.usd > 0);
  const rs = data.resumen && typeof data.resumen === "object" ? data.resumen : null;
  const resumen = rs ? {
    tarjeta: String(rs.tarjeta || "Tarjeta").slice(0, 40),
    vencimiento: /^\d{4}-\d{2}-\d{2}$/.test(rs.vencimiento || "") ? rs.vencimiento : null,
    total_pesos: Math.max(0, +rs.total_pesos || 0),
    total_usd: Math.max(0, +rs.total_usd || 0),
  } : null;
  return res.status(200).json({ movs, resumen, usados_hoy: usados });
}

