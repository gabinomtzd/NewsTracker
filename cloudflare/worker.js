/**
 * Monitor de noticias del gobierno de EE.UU. — Cloudflare Worker (plan gratis)
 *
 * Corre cada minuto (Cron Trigger). Lee las fuentes de fuentes.json (desde tu
 * repo de GitHub), detecta publicaciones nuevas y manda un mensaje a Telegram.
 *
 * Configuración en el dashboard de Cloudflare (Settings del Worker):
 *   KV binding:   ESTADO              -> un namespace KV
 *   Secrets:      TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, RUN_KEY (una clave cualquiera)
 *   Variables:    FUENTES_URL         -> https://raw.githubusercontent.com/<usuario>/<repo>/main/fuentes.json
 *                 GITHUB_ESTADO_URL   -> https://raw.githubusercontent.com/<usuario>/<repo>/main/estado.json
 *   Trigger:      Cron  "* * * * *"
 *   Opcional (despertador de GitHub):
 *     Secret GITHUB_TOKEN  -> token fine-grained con permiso Actions: Read and write
 *     Text   GITHUB_REPO   -> gabinomtzd/NewsTracker
 *     Si hay fuentes que Cloudflare no puede leer, cada 5 min le ordena a
 *     GitHub correr el workflow (GitHub por sí solo corre cada varias horas).
 *
 * Endpoints:
 *   GET  /estado                       -> estado en JSON (lo lee GitHub Actions)
 *   GET  /run?key=RUN_KEY              -> fuerza una revisión y muestra el log
 *   GET  /telegram/activar?key=RUN_KEY -> conecta los comandos del bot (una vez)
 *   GET  /telegram/desactivar?key=...  -> los desconecta
 *   POST /telegram                     -> Telegram entrega aquí los mensajes al bot
 *
 * Comandos del bot: /ultimas /ultima /hoy /buscar /fuente /revisar /alertas
 *                   /alerta /quitar /estado /ayuda  + resumen diario automático
 *
 * Palabras clave: palabras_clave.json del repo (se lee junto a fuentes.json).
 * Las notas cuyo título las contenga llegan marcadas con 🚨.
 *
 * Presupuesto del plan gratis: 1,440 invocaciones/día (límite 100,000), de las
 * cuales ~680 revisan; las demás solo despiertan y se duermen. ~300 escrituras
 * KV/día (límite 1,000): un "latido" cada 5 min y el estado solo si cambia.
 */

// Horario de trabajo (hora de CDMX): [desde, hasta, cada cuántos minutos]; 0 = no corre.
// Debe coincidir con HORARIO de monitor.py.
const HORARIO = [            // lunes a viernes
  [0, 6, 60],    // 00:00–05:59  cada hora
  [6, 10, 30],   // 06:00–09:59  cada 30 minutos
  [10, 21, 1],   // 10:00–20:59  cada minuto
  [21, 24, 60],  // 21:00–23:59  cada hora
];
const HORARIO_FINDE = [       // sábado y domingo
  [0, 24, 60],   // todo el día cada hora
];
// Resumen diario automático (hora CDMX). null para desactivarlo.
const RESUMEN = { hora: 20, min: 30 };
// GitHub (Casa Blanca, Treasury) se despierta como máximo cada 5 minutos.
const GITHUB_CADA_MIN = 5;

const MAX_RECORDADOS = 200;
const MAX_MENSAJES_POR_CORRIDA = 25;   // límite de subrequests del plan gratis: 50
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, event.scheduledTime || Date.now()));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const clave = env.RUN_KEY && url.searchParams.get("key") === env.RUN_KEY;
    const texto = (t, status = 200) => new Response(t, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

    if (url.pathname === "/estado") {
      const [est, latido] = await Promise.all([env.ESTADO.get("estado", "json"), env.ESTADO.get("latido")]);
      const out = est || {};
      out._cf = { ...(out._cf || {}), latido: Number(latido) || out._cf?.latido || 0 };
      return Response.json(out, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/run") {
      if (!clave) return texto("clave incorrecta", 403);
      const log = await revisar(env, Number(await env.ESTADO.get("latido")) || 0);
      return texto(log.join("\n"));
    }
    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await secretoWebhook(env)) return texto("no", 403);
      const update = await request.json().catch(() => ({}));
      ctx.waitUntil(atenderComando(env, update));
      return texto("ok");
    }
    if (url.pathname === "/telegram/activar" || url.pathname === "/telegram/desactivar") {
      if (!clave) return texto("clave incorrecta", 403);
      return texto(await configurarBot(env, url, url.pathname.endsWith("activar") && !url.pathname.endsWith("desactivar")));
    }
    return texto("Monitor de noticias: OK");
  },
};

// Cada minuto: latido cada 5 min (para que GitHub sepa que el Worker vive)
// y revisión solo si el horario lo indica.
async function tick(env, t) {
  const p = partesCDMX(t);
  const toca = tocaCorrer(p);
  const previo = toca ? Number(await env.ESTADO.get("latido")) || 0 : 0;
  if (p.min % 5 === 0) await env.ESTADO.put("latido", String(t));
  if (toca) await revisar(env, previo, tocaGithub(p));
  if (RESUMEN && p.hora === RESUMEN.hora && p.min === RESUMEN.min) {
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) await enviarLargo(env, env.TELEGRAM_CHAT_ID, await respuestaHoy(env, true));
  }
}

function esFinde(p) { return p.wd === 0 || p.wd === 6; }
function cadaAhora(p) {
  for (const [desde, hasta, cada] of esFinde(p) ? HORARIO_FINDE : HORARIO) {
    if (p.hora >= desde && p.hora < hasta) return cada;
  }
  return 0;
}
function tocaCorrer(p) {
  const cada = cadaAhora(p);
  return cada > 0 && (p.hora * 60 + p.min) % cada === 0;
}
function tocaGithub(p) {
  return (p.hora * 60 + p.min) % Math.max(cadaAhora(p), GITHUB_CADA_MIN) === 0;
}

// ------------------------------------------------------------------ núcleo
async function revisar(env, latidoPrevio, despertarGithub = true, forzarGithub = false) {
  const log = [];
  const est = (await env.ESTADO.get("estado", "json")) || {};
  est._cf = est._cf || {};
  let dirty = false;

  // Fuentes: desde GitHub; si falla, la última copia buena guardada en KV.
  let fuentes = est._cf.fuentes || [];
  // La configuración (fuentes y palabras clave) se relee cada 5 minutos, no en
  // cada revisión: ahorra 2 descargas y CPU por minuto.
  const releerConfig = forzarGithub || !fuentes.length || new Date().getUTCMinutes() % 5 === 0;
  if (env.FUENTES_URL && releerConfig) {
    try {
      const r = await fetch(env.FUENTES_URL, { cf: { cacheTtl: 300 } });
      if (r.ok) {
        const nuevas = await r.json();
        if (JSON.stringify(nuevas) !== JSON.stringify(fuentes)) {
          fuentes = nuevas;
          est._cf.fuentes = nuevas;
          dirty = true;
        }
      }
    } catch (e) {
      log.push(`[warn] no pude leer FUENTES_URL: ${e}`);
    }
  }

  // Palabras clave: palabras_clave.json junto a fuentes.json (+ las agregadas con /alerta).
  const urlPalabras = env.PALABRAS_URL || (env.FUENTES_URL || "").replace(/fuentes\.json$/, "palabras_clave.json");
  if (releerConfig && urlPalabras && urlPalabras !== env.FUENTES_URL) {
    try {
      const r = await fetch(urlPalabras, { cf: { cacheTtl: 300 } });
      if (r.ok) {
        const nuevas = await r.json();
        if (JSON.stringify(nuevas) !== JSON.stringify(est._cf.palabras)) { est._cf.palabras = nuevas; dirty = true; }
      }
    } catch (e) {
      log.push(`[warn] no pude leer palabras_clave.json: ${e}`);
    }
  }
  const palabras = prepararPalabras(est._cf);

  let ghEstado = null;
  let presupuesto = MAX_MENSAJES_POR_CORRIDA;
  // Si el Worker estuvo detenido (>10 min sin latido), GitHub cubrió todo:
  // hay que incorporar lo que ya notificó para no repetir mensajes.
  const estuvoDetenido = latidoPrevio > 0 && Date.now() - latidoPrevio > 10 * 60 * 1000;
  if (estuvoDetenido) log.push("[info] el Worker estuvo detenido; sincronizando con GitHub");

  for (const f of fuentes) {
    const k = await claveFuente(f.url);
    const st = (est[k] = est[k] || { nombre: f.nombre, vistos: [], fallos: 0, fallando_desde: null });
    st.nombre = f.nombre;

    // Fuentes que este Worker no puede leer (bloqueo): no gastar CPU en ellas.
    // Quedan marcadas como "no cubiertas" para que GitHub las revise.
    if (f.solo_github) {
      if (!st.fallando_desde) { st.fallando_desde = "solo_github"; dirty = true; }
      log.push(`[github] ${f.nombre}: la cubre GitHub`);
      continue;
    }

    let items;
    try {
      items = f.tipo === "html" ? await leerHtml(f) : await leerRss(f);
      if (!items.length) throw new Error("0 notas encontradas (¿cambió la página?)");
    } catch (e) {
      if (!st.fallando_desde) {
        st.fallando_desde = new Date().toISOString();
        dirty = true;
      }
      log.push(`[error] ${f.nombre}: ${e}`);
      continue;
    }

    if (st.fallando_desde || estuvoDetenido) {
      // Se recuperó: incorporar lo que GitHub haya notificado mientras tanto.
      if (st.fallando_desde) log.push(`[recuperada] ${f.nombre}`);
      st.fallando_desde = null;
      dirty = true;
      if (ghEstado === null) ghEstado = await traerJson(env.GITHUB_ESTADO_URL);
      if (ghEstado[k]?.vistos) st.vistos = union(st.vistos, ghEstado[k].vistos);
    }

    const vistos = new Set(st.vistos);
    const ids = items.map((i) => i.id);

    if (!st.vistos.length) {
      log.push(`[seed] ${f.nombre}: ${items.length} notas registradas sin notificar`);
      st.vistos = ids.slice(0, MAX_RECORDADOS);
      st.ultimas = ultimas(items, st.ultimas, null);
      st.uv = 3;
      dirty = true;
      continue;
    }

    const nuevos = items.filter((i) => !vistos.has(i.id)).reverse(); // viejo -> nuevo
    if (!nuevos.length) {
      if (st.uv !== 3) { st.ultimas = ultimas(items, st.ultimas, null); st.uv = 3; dirty = true; }  // primera vez con esta versión
      log.push(`[ok] ${f.nombre}: sin novedades (${items.length})`);
      continue;
    }

    const fallidos = new Set();
    for (const it of nuevos) {
      if (presupuesto <= 0) { fallidos.add(it.id); continue; }  // se envían en la próxima corrida
      presupuesto--;
      const ok = await enviarTelegram(env, mensaje(f, it, coincidencias(it.titulo, palabras)));
      if (!ok) fallidos.add(it.id);   // se reintenta el próximo minuto
    }
    log.push(`[nuevo] ${f.nombre}: ${nuevos.length - fallidos.size} enviadas, ${fallidos.size} pendientes`);
    st.vistos = union(ids.filter((id) => !fallidos.has(id)), st.vistos).slice(0, MAX_RECORDADOS);
    st.ultimas = ultimas(items.filter((i) => !fallidos.has(i.id)), st.ultimas,
      new Set(nuevos.filter((i) => !fallidos.has(i.id)).map((i) => i.url)));
    dirty = true;
  }

  // Despertador: GitHub cubre las fuentes que fallan aquí, pero su horario
  // automático es muy irregular. En cada revisión le pedimos que corra ya.
  const pendientes = fuentes.filter((f) => Object.values(est).some(
    (v) => v && v.nombre === f.nombre && v.fallando_desde));
  if (despertarGithub && pendientes.length && env.GITHUB_TOKEN && env.GITHUB_REPO) {
    try {
      const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/monitor.yml/dispatches`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "monitor-noticias-worker",
          "content-type": "application/json",
        },
        body: JSON.stringify({ ref: "main", inputs: { forzar: forzarGithub ? "true" : "false" } }),
      });
      log.push(`[github] despertado (${pendientes.length} fuentes pendientes): HTTP ${r.status}`);
    } catch (e) {
      log.push(`[github] no se pudo despertar: ${e}`);
    }
  }

  if (dirty) await env.ESTADO.put("estado", JSON.stringify(est));
  return log;
}

// Las 30 notas más recientes de cada fuente, con título y fecha (para /ultimas,
// /hoy, /buscar, /fuente y el resumen). "det" = cuándo la detectamos como nueva;
// sirve para fechar las que no traen fecha (USTR, Treasury). Debe coincidir con monitor.py.
const MAX_GUARDADAS = 30;
function ultimas(items, previas, nuevas) {
  const prev = previas || [];
  const det = new Map(prev.map((x) => [x.u, x.det]));
  const ahora = Date.now();
  const actuales = items.slice(0, MAX_GUARDADAS).map((i, n) => ({
    t: i.titulo.slice(0, 160), u: i.url, ts: i.ts || null,
    det: det.get(i.url) || (nuevas && nuevas.has(i.url) ? ahora - n * 1000 : null),
  }));
  const enPagina = new Set(actuales.map((x) => x.u));
  return [...actuales, ...prev.filter((x) => !enPagina.has(x.u))].slice(0, MAX_GUARDADAS);
}

// ------------------------------------------------------------------ palabras clave
// Se compara sin mayúsculas, sin acentos y sin guiones ni signos, y por palabra
// completa: "Mexico's" coincide con "Mexico", pero "important" NO con "import".
// El singular y el plural sí son palabras distintas: por eso se listan ambas.
function normTexto(s) {
  return " " + (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim() + " ";
}
function prepararPalabras(cf) {
  const extra = (cf.alertas_extra || []).map((w) => ({ tema: w, variantes: variantesDe(w) }));
  return [...(cf.palabras || []), ...extra].map((p) => ({
    tema: p.tema, vs: (p.variantes || []).map(normTexto).filter((v) => v.trim()),
  }));
}
function variantesDe(w) {   // para /alerta: agrega el singular o plural en inglés
  const b = w.trim();
  if (b.includes(" ")) return [b];                                   // frases: tal cual
  if (/ies$/i.test(b)) return [b, b.slice(0, -3) + "y"];             // duties -> duty
  if (/(ses|xes|zes|ches|shes)$/i.test(b)) return [b, b.slice(0, -2)]; // taxes -> tax
  if (/s$/i.test(b)) return [b, b.slice(0, -1)];                     // tariffs -> tariff
  if (/[^aeiou]y$/i.test(b)) return [b, b.slice(0, -1) + "ies"];     // duty -> duties
  if (/(s|x|z|ch|sh)$/i.test(b)) return [b, b + "es"];               // tax -> taxes
  return [b, b + "s"];                                               // steel -> steels
}
function coincidencias(titulo, palabras) {
  const t = normTexto(titulo);
  return palabras.filter((p) => p.vs.some((v) => t.includes(v))).map((p) => p.tema);
}

// ------------------------------------------------------------------ lectura
async function bajar(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/rss+xml;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" },
    cf: { cacheTtl: 0 },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

// Lectura optimizada para el límite de 10 ms de CPU: se recorre el texto con
// indexOf (muy barato) en lugar de expresiones regulares sobre todo el documento,
// y solo se procesan las primeras MAX_ITEMS notas.
const MAX_ITEMS = 30;

function entre(texto, abre, cierra, desde = 0) {
  const i = texto.indexOf(abre, desde);
  if (i < 0) return null;
  const j = texto.indexOf(cierra, i + abre.length);
  if (j < 0) return null;
  return { valor: texto.slice(i + abre.length, j), fin: j + cierra.length };
}

function campo(bloque, tag) {
  // <tag>valor</tag> o <tag atributo="...">valor</tag>; ignora <tag:algo>
  let desde = 0;
  while (true) {
    const i = bloque.indexOf("<" + tag, desde);
    if (i < 0) return "";
    const c = bloque[i + tag.length + 1];
    if (c === ">" || c === " " || c === "\t" || c === "\n" || c === "/") {
      const cierre = bloque.indexOf(">", i);
      if (bloque[cierre - 1] === "/") {           // <link href="..."/>  (Atom)
        const m = /href=["']([^"']+)["']/.exec(bloque.slice(i, cierre));
        return m ? m[1] : "";
      }
      const fin = bloque.indexOf("</" + tag + ">", cierre);
      return fin < 0 ? "" : bloque.slice(cierre + 1, fin);
    }
    desde = i + 1;
  }
}

async function leerRss(f) {
  const xml = await bajar(f.url);
  const etiq = xml.indexOf("<item") >= 0 ? "item" : "entry";
  const out = [];
  let pos = 0;
  while (out.length < MAX_ITEMS) {
    const b = entre(xml, "<" + etiq, "</" + etiq + ">", pos);
    if (!b) break;
    pos = b.fin;
    const link = limpiar(campo(b.valor, "link"));
    if (!link) continue;
    const fechaTxt = limpiar(campo(b.valor, "pubDate") || campo(b.valor, "pubdate") || campo(b.valor, "published") || campo(b.valor, "updated"));
    out.push({
      id: idDe(link, f),
      titulo: limpiar(campo(b.valor, "title")) || "(sin título)",
      url: link,
      ts: Date.parse(fechaTxt) || null,   // la fecha bonita se arma solo al enviar
    });
  }
  return out;
}

async function leerHtml(f) {
  const html = await bajar(f.url);
  const patron = new RegExp(f.patron_enlace || ".");
  const base = idDe(f.url, {});
  const out = [], vistos = new Set();
  let pos = 0;
  while (out.length < MAX_ITEMS) {
    const i = html.indexOf("href=", pos);
    if (i < 0) break;
    pos = i + 5;
    const q = html[pos];
    if (q !== '"' && q !== "'") continue;
    const j = html.indexOf(q, pos + 1);
    if (j < 0) break;
    const href = html.slice(pos + 1, j);
    if (!patron.test(href)) continue;              // descarta rápido los enlaces que no son notas
    const abre = html.indexOf(">", j);
    const cierra = html.indexOf("</a>", abre);
    if (abre < 0 || cierra < 0) break;
    pos = cierra;
    let url;
    try { url = new URL(limpiar(href), f.url).href; } catch { continue; }
    const etiqueta = html.slice(Math.max(0, html.lastIndexOf("<a", i)), abre);
    const titulo = tituloEnlace(limpiar(html.slice(abre + 1, cierra)), etiqueta);
    if (titulo.length < 15 || !patron.test(url)) continue;
    const id = idDe(url, f);
    if (vistos.has(id) || id === base) continue;
    vistos.add(id);
    out.push({ id, titulo, url, ts: null });
  }
  return out;
}

// Algunos sitios (gob.mx) ponen "Continuar leyendo" como texto del enlace y el
// título real en aria-label o title. Debe coincidir con titulo_enlace() de monitor.py.
const GENERICO = /^(continuar leyendo|leer mas|leer más|ver mas|ver más|read more|learn more|more|ver nota|ver comunicado)$/i;
function tituloEnlace(texto, etiqueta) {
  const m = /\b(?:aria-label|title)\s*=\s*(["'])([\s\S]*?)\1/i.exec(etiqueta || "");
  const alterno = m ? limpiar(m[2]) : "";
  if (alterno.length >= 15 && (GENERICO.test(texto) || texto.length < 15)) return alterno;
  return texto;
}

function limpiar(s) {
  return (s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}

// timestamp -> "mar 10 nov, 12:22 (CDMX)"
const DIAS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
let FORMATO = null;   // crear un Intl.DateTimeFormat es caro: se crea una sola vez
function partesCDMX(ms) {
  FORMATO ||= new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Mexico_City", year: "numeric", month: "numeric", day: "numeric",
    weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(FORMATO.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { wd: WD.indexOf(p.weekday), dia: +p.day, mes: +p.month, anio: +p.year, hora: +p.hour, min: +p.minute, hh: p.hour, mm: p.minute };
}
// Algunas fuentes (INEGI) publican solo la fecha, como medianoche GMT. Esas se
// muestran como fecha sin hora y con su día real (no "18:00 del día anterior").
const soloFecha = (ms) => ms % 86400000 === 0;
function fechaCorta(ms) {
  if (!ms) return "";
  if (soloFecha(ms)) { const d = new Date(ms); return `${DIAS[d.getUTCDay()]} ${d.getUTCDate()} ${MESES[d.getUTCMonth()]} (sin hora)`; }
  const p = partesCDMX(ms);
  return `${DIAS[p.wd]} ${p.dia} ${MESES[p.mes - 1]}, ${p.hh}:${p.mm} (CDMX)`;
}
function fechaLocal(ms) {
  if (!ms) return "";
  if (soloFecha(ms)) return fechaCorta(ms);
  const mins = Math.floor((Date.now() - ms) / 60000);
  let out = fechaCorta(ms);
  if (mins >= 0) out += mins < 120 ? ` · llegó ${mins} min después` : ` · llegó ${Math.floor(mins / 60)} h ${mins % 60} min después`;
  return out;
}

// Debe coincidir EXACTAMENTE con monitor.py para que ambos compartan estado.
function idDe(url, f) {
  if (f.id_regex) {
    const m = url.match(new RegExp(f.id_regex));
    if (m) return (m[1] ?? m[0]).toLowerCase();
  }
  const u = new URL(url.trim());
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "") || "/"}`;
}

async function claveFuente(url) {
  const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(url));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
}

// ------------------------------------------------------------------ util
function union(a, b) {
  const s = new Set(a);
  return [...a, ...b.filter((x) => !s.has(x))];
}

async function traerJson(url) {
  if (!url) return {};
  try {
    const r = await fetch(url, { cf: { cacheTtl: 0 } });
    return r.ok ? await r.json() : {};
  } catch { return {}; }
}

function esc(s) {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function mensaje(f, it, temas = []) {
  const alerta = temas.length ? `🚨 <b>ALERTA: ${esc(temas.join(" · "))}</b>\n` : "";
  return alerta + `${f.bandera || "🇺🇸"} <b>${esc(f.nombre)}</b>\n\n<b>${esc(it.titulo)}</b>\n` +
    (it.ts ? `🗓 ${esc(fechaLocal(it.ts))}\n` : "") + `🔗 ${esc(it.url)}`;
}

async function enviarTelegram(env, texto) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return true;
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: texto, parse_mode: "HTML" }),
    });
    return r.ok;
  } catch { return false; }
}


// ------------------------------------------------------------------ bot de Telegram
async function telegram(env, metodo, cuerpo) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${metodo}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cuerpo),
  });
  return r.json().catch(() => ({ ok: false }));
}

const COMANDOS = [
  ["ultimas", "Últimas 3 notas de cada fuente y la más reciente de todas"],
  ["ultima", "Solo la publicación más reciente de todas"],
  ["hoy", "Todo lo publicado hoy, por dependencia"],
  ["buscar", "Buscar en títulos recientes. Ej: /buscar mexico"],
  ["fuente", "Últimas notas de una dependencia. Ej: /fuente usda"],
  ["revisar", "Revisar todas las fuentes ahora mismo"],
  ["alertas", "Ver tus palabras clave"],
  ["alerta", "Agregar palabra clave. Ej: /alerta steel"],
  ["quitar", "Quitar una palabra agregada. Ej: /quitar steel"],
  ["estado", "Cómo está el monitor"],
  ["ayuda", "Qué puede hacer este bot"],
];

// Telegram solo acepta letras, números, _ y - en la clave del webhook. Para que
// funcione con cualquier RUN_KEY (aunque tenga *, ., espacios…), se usa su huella SHA-256.
async function secretoWebhook(env) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("telegram:" + (env.RUN_KEY || "")));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function configurarBot(env, url, activar) {
  if (!activar) {
    const r = await telegram(env, "deleteWebhook", {});
    return `Comandos desconectados: ${JSON.stringify(r)}`;
  }
  const r1 = await telegram(env, "setWebhook", {
    url: `${url.origin}/telegram`,
    secret_token: await secretoWebhook(env), // Telegram la manda en cada mensaje: así sabemos que es él
    allowed_updates: ["message", "channel_post"],
    drop_pending_updates: true,
  });
  const r2 = await telegram(env, "setMyCommands", {
    commands: COMANDOS.map(([command, description]) => ({ command, description })),
  });
  return `Webhook: ${JSON.stringify(r1)}\nMenú de comandos: ${JSON.stringify(r2)}`;
}

function sinAcentos(t) {
  return (t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
}

async function atenderComando(env, update) {
  const msg = update.message || update.channel_post;
  if (!msg?.text) return;
  const chat = String(msg.chat.id);
  const permitidos = [env.TELEGRAM_CHAT_ID, ...(env.TELEGRAM_PERMITIDOS || "").split(",")]
    .map((x) => (x || "").trim()).filter(Boolean);
  // Los canales públicos pueden estar configurados como @nombre
  if (!permitidos.includes(chat) && !(msg.chat.username && permitidos.includes("@" + msg.chat.username))) return;

  const partes = msg.text.trim().split(/\s+/);
  const cmd = sinAcentos(partes[0]).replace(/^\//, "").replace(/@.*$/, "");
  const arg = partes.slice(1).join(" ").trim();
  const responder = (texto) => enviarLargo(env, msg.chat.id, texto, { reply_to_message_id: msg.message_id });

  let r;
  switch (cmd) {
    case "ultimas": r = await respuestaUltimas(env, true); break;
    case "ultima": r = await respuestaUltimas(env, false); break;
    case "hoy": r = await respuestaHoy(env, false); break;
    case "buscar": r = await respuestaBuscar(env, arg); break;
    case "fuente": r = await respuestaFuente(env, arg); break;
    case "alertas": r = await respuestaAlertas(env); break;
    case "alerta": r = await cambiarAlerta(env, arg, true); break;
    case "quitar": r = await cambiarAlerta(env, arg, false); break;
    case "estado": r = await respuestaEstado(env); break;
    case "revisar": {
      const ultimo = Number(await env.ESTADO.get("revisar_ultimo")) || 0;
      if (Date.now() - ultimo < 2 * 60 * 1000) { r = "⏳ Ya revisé hace menos de 2 minutos. Intenta en un momento."; break; }
      await env.ESTADO.put("revisar_ultimo", String(Date.now()));
      await responder("🔎 Revisando todas las fuentes…");
      const log = await revisar(env, Number(await env.ESTADO.get("latido")) || 0, true, true);
      const nuevas = log.filter((l) => l.startsWith("[nuevo]")).length;
      const gh = log.some((l) => l.startsWith("[github] despertado"));
      r = (nuevas ? `✅ Listo: hubo novedades en ${nuevas} fuente(s); ya te las mandé.` : "✅ Listo: sin novedades en las fuentes que revisa Cloudflare.") +
        (gh ? "\nCasa Blanca y Treasury se están revisando en GitHub; si hay algo, llega en ~1 minuto." : "");
      break;
    }
    case "ayuda": case "start": case "help":
      r = "🤖 <b>Monitor de noticias EE.UU.</b>\n\n" + COMANDOS.map(([c, d]) => `/${c} — ${d}`).join("\n") +
        "\n\nTambién puedes escribirlos sin la diagonal (p. ej. «últimas»).\n\n" +
        "<b>Horario (CDMX)</b>\nLun–vie: 21:00–5:59 cada hora · 6:00–9:59 cada 30 min · 10:00–20:59 cada minuto " +
        "(Casa Blanca y Treasury cada 5 min).\nSáb–dom: cada hora.\n" +
        (RESUMEN ? `Resumen del día: ${RESUMEN.hora}:${String(RESUMEN.min).padStart(2, "0")}.` : "");
      break;
    default:
      return;   // mensajes que no son comandos: se ignoran
  }
  await responder(r);
}

// Junta lo que sabe Cloudflare (KV) con lo que sabe GitHub (estado.json del repo).
async function datosFuentes(env) {
  const [est, gh] = await Promise.all([env.ESTADO.get("estado", "json"), traerJson(env.GITHUB_ESTADO_URL)]);
  const cf = est || {};
  const fuentes = cf._cf?.fuentes || [];
  const out = [];
  for (const f of fuentes) {
    const k = await claveFuente(f.url);
    const c = cf[k] || {}, g = gh[k] || {};
    const cubreCf = !c.fallando_desde && c.vistos?.length;
    const lista = (cubreCf ? c.ultimas : g.ultimas) || c.ultimas || g.ultimas || [];
    out.push({ nombre: f.nombre, lista, cubre: cubreCf ? "Cloudflare" : "GitHub", fallosGh: g.fallos || 0 });
  }
  return { out, cf };
}

const orden = (x) => x.ts || x.det || 0;
const recortar = (r) => r;   // ya no se recorta: los mensajes largos se parten en varios (ver trozos)

// Telegram acepta máximo 4,096 caracteres por mensaje. Los textos largos se
// parten en varios mensajes, siempre entre bloques completos para no romper
// el formato (un <a> o <b> cortado a la mitad hace que Telegram rechace todo).
function trozos(texto, max = 3500) {
  const out = [];
  let actual = "";
  for (const bloque of texto.split("\n\n")) {
    const piezas = bloque.length > max ? bloque.split("\n") : [bloque];
    const sep = bloque.length > max ? "\n" : "\n\n";
    for (const pz of piezas) {
      if (actual && actual.length + pz.length + 2 > max) { out.push(actual); actual = ""; }
      actual = actual ? actual + sep + pz : pz;
    }
  }
  if (actual) out.push(actual);
  return out;
}

// Envía un texto (partido si hace falta). Si Telegram rechaza el formato,
// lo reintenta como texto simple para que nunca se quede sin respuesta.
async function enviarLargo(env, chatId, texto, extra = {}) {
  let ok = true;
  for (const [i, t] of trozos(texto).entries()) {
    const base = { chat_id: chatId, disable_web_page_preview: true, ...(i === 0 ? extra : {}) };
    let r = await telegram(env, "sendMessage", { ...base, text: t, parse_mode: "HTML" });
    if (!r.ok) {
      const plano = t.replace(/<a href="([^"]+)">([^<]*)<\/a>/g, "$2 ($1)").replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      r = await telegram(env, "sendMessage", { ...base, text: plano.slice(0, 4000) });
    }
    ok = ok && r.ok;
  }
  return ok;
}

function linea(x, palabras) {
  const cuando = x.ts ? fechaCorta(x.ts) : (x.det ? `detectada ${fechaCorta(x.det)}` : "");
  const temas = palabras ? coincidencias(x.t, palabras) : [];
  return (temas.length ? "🚨 " : "") + `<a href="${esc(x.u)}">${esc(x.t)}</a>` + (cuando ? `\n   <i>${esc(cuando)}</i>` : "");
}

async function respuestaUltimas(env, completa) {
  const { out, cf } = await datosFuentes(env);
  const pal = prepararPalabras(cf._cf || {});
  const todas = out.flatMap((f) => f.lista.map((x) => ({ ...x, fuente: f.nombre })));
  const top = todas.sort((a, b) => orden(b) - orden(a))[0];
  if (!top || !orden(top)) return "Todavía no tengo notas con fecha guardadas. Se llenan conforme el monitor revisa.";
  let r = `🆕 <b>La más reciente de todas</b>\n<b>${esc(top.fuente)}</b>\n${linea(top, pal)}`;
  if (!completa) return r;
  r = `📰 <b>Últimas publicaciones</b>\n\n` + r;
  for (const f of out) {
    r += `\n\n<b>${esc(f.nombre)}</b>\n` + (f.lista.length
      ? f.lista.slice(0, 3).map((x, i) => `${i + 1}. ${linea(x, pal)}`).join("\n") : "   (sin datos todavía)");
  }
  return recortar(r);
}

function mismoDia(ms, p) {
  if (!ms) return false;
  if (soloFecha(ms)) { const d = new Date(ms); return d.getUTCDate() === p.dia && d.getUTCMonth() + 1 === p.mes && d.getUTCFullYear() === p.anio; }
  const q = partesCDMX(ms);
  return q.dia === p.dia && q.mes === p.mes && q.anio === p.anio;
}

async function respuestaHoy(env, esResumen) {
  const { out, cf } = await datosFuentes(env);
  const pal = prepararPalabras(cf._cf || {});
  const p = partesCDMX(Date.now());
  const fecha = `${DIAS[p.wd]} ${p.dia} ${MESES[p.mes - 1]}`;
  let total = 0, alertas = 0, cuerpo = "";
  for (const f of out) {
    const hoy = f.lista.filter((x) => mismoDia(orden(x), p));
    if (!hoy.length) continue;
    total += hoy.length;
    alertas += hoy.filter((x) => coincidencias(x.t, pal).length).length;
    // Primero las que tienen palabras clave; máximo 8 por fuente para no saturar el chat.
    const ordenadas = [...hoy].sort((a, b) => coincidencias(b.t, pal).length - coincidencias(a.t, pal).length);
    cuerpo += `\n\n<b>${esc(f.nombre)}</b> (${hoy.length})\n` + ordenadas.slice(0, 8).map((x) => `• ${linea(x, pal)}`).join("\n") +
      (hoy.length > 8 ? `\n   …y ${hoy.length - 8} más (usa /fuente)` : "");
  }
  const titulo = esResumen ? `🗞 <b>Resumen del día · ${fecha}</b>` : `📅 <b>Hoy · ${fecha}</b>`;
  if (!total) return `${titulo}\n\nSin publicaciones nuevas hoy en las fuentes monitoreadas.`;
  return recortar(`${titulo}\n${total} publicaciones` + (alertas ? ` · 🚨 ${alertas} con palabras clave` : "") + cuerpo);
}

async function respuestaBuscar(env, arg) {
  if (!arg) return "Escribe qué buscar. Ej: <code>/buscar mexico</code>";
  const { out, cf } = await datosFuentes(env);
  const pal = prepararPalabras(cf._cf || {});
  const q = normTexto(arg);
  // Si lo buscado es una palabra clave (o su tema), se buscan todas sus variantes:
  // "/buscar mexico" encuentra también "Mexican".
  const tema = pal.find((p) => normTexto(p.tema) === q || p.vs.includes(q));
  const prueba = tema ? (t) => tema.vs.some((v) => t.includes(v)) : (t) => t.includes(q.trim());
  const hallados = out.flatMap((f) => f.lista.filter((x) => prueba(normTexto(x.t))).map((x) => ({ ...x, fuente: f.nombre })))
    .sort((a, b) => orden(b) - orden(a));
  if (!hallados.length) return `🔍 Nada con «${esc(arg)}» en las últimas ~30 notas de cada fuente.`;
  return recortar(`🔍 <b>${hallados.length} resultado(s) para «${esc(arg)}»</b>\n\n` +
    hallados.slice(0, 10).map((x) => `<b>${esc(x.fuente)}</b>\n${linea(x, pal)}`).join("\n\n") +
    (hallados.length > 10 ? `\n\n…y ${hallados.length - 10} más.` : ""));
}

const ALIAS = {
  "casa blanca": ["casa", "blanca", "whitehouse", "white", "wh", "presidente"],
  "presidential": ["presidential", "orden", "ordenes", "eo", "eos", "acciones"],
  "state": ["state", "estado", "departamento", "rubio", "dos"],
  "usda": ["usda", "agricultura", "agriculture"],
  "ustr": ["ustr", "comercio", "trade", "representante"],
  "treasury": ["treasury", "tesoro", "hacienda", "ofac"],
};
async function respuestaFuente(env, arg) {
  const { out, cf } = await datosFuentes(env);
  const lista = out.map((f) => `• ${esc(f.nombre)}`).join("\n");
  if (!arg) return `Elige una dependencia. Ej: <code>/fuente usda</code>\n\n${lista}`;
  const q = sinAcentos(arg);
  const candidatas = out.filter((f) => {
    const n = sinAcentos(f.nombre);
    if (n.includes(q)) return true;
    return Object.entries(ALIAS).some(([clave, alias]) => n.includes(clave) && alias.some((a) => q.split(/\s+/).includes(a)));
  });
  if (!candidatas.length) return `No encontré «${esc(arg)}». Las fuentes son:\n\n${lista}`;
  const pal = prepararPalabras(cf._cf || {});
  return recortar(candidatas.map((f) => `📂 <b>${esc(f.nombre)}</b> (cubre ${f.cubre})\n` +
    (f.lista.length ? f.lista.slice(0, 5).map((x, i) => `${i + 1}. ${linea(x, pal)}`).join("\n") : "   (sin datos todavía)")).join("\n\n"));
}

async function respuestaAlertas(env) {
  const cf = ((await env.ESTADO.get("estado", "json")) || {})._cf || {};
  const base = cf.palabras || [];
  const extra = cf.alertas_extra || [];
  let r = `🚨 <b>Palabras clave</b> (${base.length + extra.length} temas)\nSe buscan en el título, sin importar mayúsculas ni acentos.\n`;
  r += base.map((p) => `\n• <b>${esc(p.tema)}</b>: ${esc((p.variantes || []).join(", "))}`).join("");
  if (extra.length) r += `\n\n<b>Agregadas desde Telegram</b> (bórralas con /quitar):\n` + extra.map((w) => `• ${esc(w)}`).join("\n");
  r += "\n\nPara cambiar la lista principal, edita <code>palabras_clave.json</code> en GitHub.";
  return recortar(r);
}

async function cambiarAlerta(env, arg, agregar) {
  if (!arg) return agregar ? "Escribe la palabra. Ej: <code>/alerta steel</code>" : "Escribe la palabra. Ej: <code>/quitar steel</code>";
  const est = (await env.ESTADO.get("estado", "json")) || {};
  est._cf = est._cf || {};
  const extra = est._cf.alertas_extra || [];
  const q = sinAcentos(arg);
  const ya = extra.findIndex((w) => sinAcentos(w) === q);
  if (agregar) {
    if (ya >= 0) return `«${esc(arg)}» ya estaba en tus alertas.`;
    if (extra.length >= 30) return "Ya tienes 30 palabras agregadas desde Telegram. Quita alguna o agrégalas en palabras_clave.json.";
    extra.push(arg);
  } else {
    if (ya < 0) return `«${esc(arg)}» no está entre las agregadas desde Telegram. Las de la lista principal se editan en palabras_clave.json.`;
    extra.splice(ya, 1);
  }
  est._cf.alertas_extra = extra;
  await env.ESTADO.put("estado", JSON.stringify(est));
  return agregar
    ? `✅ Agregada: <b>${esc(arg)}</b> (también cuenta: ${esc(variantesDe(arg).slice(1).join(", "))}).`
    : `🗑 Quitada: <b>${esc(arg)}</b>.`;
}

async function respuestaEstado(env) {
  const { out } = await datosFuentes(env);
  const latido = Number(await env.ESTADO.get("latido")) || 0;
  const mins = latido ? Math.max(0, Math.round((Date.now() - latido) / 60000)) : null;
  let r = `🩺 <b>Estado del monitor</b>\nCloudflare: ${mins === null ? "sin latido" : mins <= 10 ? `vivo (latido hace ${mins} min)` : `⚠️ sin latido hace ${mins} min`}\n`;
  for (const f of out) {
    const alerta = f.cubre === "GitHub" && f.fallosGh > 0 ? ` ⚠️ ${f.fallosGh} fallos seguidos` : "";
    r += `\n• ${esc(f.nombre)} — ${f.cubre}${alerta}`;
  }
  const p = partesCDMX(Date.now());
  const cada = cadaAhora(p);
  r += `\n\nAhora (CDMX ${p.hh}:${p.mm}, ${esFinde(p) ? "fin de semana" : "entre semana"}): revisión ${cada === 1 ? "cada minuto" : `cada ${cada} min`}.`;
  return r;
}
