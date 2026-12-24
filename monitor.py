#!/usr/bin/env python3
"""
Monitor de noticias / press releases del gobierno de EE.UU. — lado GitHub Actions.

Papel en el sistema: RESPALDO + VIGILANTE del Worker de Cloudflare.
  - Si CF_ESTADO_URL está configurado, primero lee el estado del Worker:
      * fuentes que Cloudflare está leyendo bien -> solo sincroniza lo visto
        (no notifica, para no duplicar mensajes);
      * fuentes que Cloudflare no puede leer, o Worker caído -> las revisa y
        notifica él mismo.
  - Si el Worker deja de dar señales, avisa una vez (y otra al recuperarse).
  - Sin CF_ESTADO_URL funciona solo, como monitor principal.

Variables de entorno (en GitHub van como Secrets):
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID          -> Telegram
  SMTP_USER, SMTP_PASSWORD, EMAIL_TO            -> correo (Gmail + contraseña de aplicación)
  SMTP_HOST (default smtp.gmail.com), SMTP_PORT (default 465)
  CF_ESTADO_URL                                 -> https://<worker>.workers.dev/estado
  FUENTES_PATH (default fuentes.json), STATE_PATH (default estado.json)
  DRY_RUN=1  -> imprime en vez de enviar
"""
import hashlib
import html
import json
import os
import re
import smtplib
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from email.mime.text import MIMEText
from email.utils import parsedate_to_datetime
from zoneinfo import ZoneInfo
from urllib.parse import urljoin, urlsplit, urlunsplit

import feedparser
import requests
from bs4 import BeautifulSoup

FUENTES_PATH = os.getenv("FUENTES_PATH", "fuentes.json")
PALABRAS_PATH = os.getenv("PALABRAS_PATH", "palabras_clave.json")
STATE_PATH = os.getenv("STATE_PATH", "estado.json")
CF_ESTADO_URL = os.getenv("CF_ESTADO_URL", "").strip()
DRY_RUN = os.getenv("DRY_RUN") == "1"
MAX_RECORDADOS = 200
ZONA = ZoneInfo(os.getenv("ZONA_HORARIA", "America/Mexico_City"))
DIAS = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"]
MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"]
FALLOS_PARA_AVISAR = 6            # ~1 hora si corre cada 10 min
CF_SIN_LATIDO_MIN = 15            # minutos sin señal para considerar caído el Worker

SESSION = requests.Session()
SESSION.headers.update({
    "User-Agent": "Mozilla/5.0 (compatible; MonitorNoticias/2.0)",
    "Accept": "application/rss+xml, application/xml, text/html;q=0.9, */*;q=0.8",
})

# Encabezados de un Chrome real: algunos sitios (State, USDA) usan protección
# anti-bots que rechaza clientes que no parecen navegador.
NAVEGADOR = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,"
              "application/rss+xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

try:  # imita también la "huella" TLS de Chrome, que es lo que revisan los anti-bots
    from curl_cffi import requests as cffi_requests
except ImportError:
    cffi_requests = None


MAX_BYTES = 1_000_000   # se leen como máximo ~1 MB por página (el feed de INEGI pesa ~3 MB)
MAX_ITEMS = 30          # solo las 30 notas más recientes de cada fuente (igual que worker.js)


def bajar(url):
    """Descarga la página (hasta MAX_BYTES); si el sitio la rechaza (403/405/429),
    reintenta haciéndose pasar por Chrome."""
    r = SESSION.get(url, timeout=25, headers=NAVEGADOR, stream=True)
    if r.status_code < 400:
        datos = b""
        for trozo in r.iter_content(65536):
            datos += trozo
            if len(datos) >= MAX_BYTES:
                break
        r.close()
        r._content, r._content_consumed = datos, True
        return r
    if r.status_code in (403, 405, 429) and cffi_requests is not None:
        r2 = cffi_requests.get(url, timeout=25, impersonate="chrome", headers={
            "Accept-Language": NAVEGADOR["Accept-Language"]})
        if r2.status_code < 400:
            return r2
        print(f"[warn] {url}: {r.status_code} normal / {r2.status_code} como Chrome",
              file=sys.stderr)
    r.raise_for_status()
    return r


# ---------------------------------------------------------------- estado / ids
def cargar_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def guardar_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write("\n")
    os.replace(tmp, path)


def urls_de(fuente):
    u = fuente["url"]
    return u if isinstance(u, list) else [u]


def clave_fuente(fuente):
    return hashlib.sha1(urls_de(fuente)[0].encode()).hexdigest()[:10]


def id_de(url, fuente):
    """Debe coincidir EXACTAMENTE con idDe() de cloudflare/worker.js."""
    if fuente.get("id_regex"):
        m = re.search(fuente["id_regex"], url)
        if m:
            return (m.group(1) if m.groups() else m.group(0)).lower()
    p = urlsplit(url.strip())
    host = p.netloc.lower()
    if (p.scheme == "https" and host.endswith(":443")) or (p.scheme == "http" and host.endswith(":80")):
        host = host.rsplit(":", 1)[0]
    path = p.path.rstrip("/") or "/"
    return urlunsplit((p.scheme.lower(), host, path, "", ""))


def a_ms(texto):
    """Fecha del RSS -> milisegundos desde 1970 (o None)."""
    if not texto:
        return None
    try:
        try:
            dt = parsedate_to_datetime(texto)
        except (TypeError, ValueError):
            dt = datetime.fromisoformat(texto.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return None


# Horario de trabajo (hora de CDMX): (desde, hasta, cada N min); 0 = no corre.
# Debe coincidir con HORARIO de cloudflare/worker.js.
HORARIO = [(0, 6, 60), (6, 10, 30), (10, 21, 1), (21, 24, 60)]   # lunes a viernes
HORARIO_FINDE = [(0, 24, 60)]                                       # sábado y domingo


def en_horario(ahora=None):
    ahora = ahora or datetime.now(ZONA)
    tabla = HORARIO_FINDE if ahora.weekday() >= 5 else HORARIO
    return any(d <= ahora.hour < hh and cada > 0 for d, hh, cada in tabla)


MAX_GUARDADAS = 30


def ultimas(items, previas, nuevas):
    """Las 30 notas más recientes (para los comandos del bot). Igual que en worker.js.
    'det' = cuándo se detectó como nueva (solo para las que llegaron después de empezar)."""
    previas = previas or []
    det = {x["u"]: x.get("det") for x in previas}
    ahora = int(time.time() * 1000)
    actuales = [{"t": i["titulo"][:160], "u": i["url"], "ts": i.get("ts"),
                 "det": det.get(i["url"]) or (ahora - n * 1000 if i["url"] in nuevas else None)}
                for n, i in enumerate(items[:MAX_GUARDADAS])]
    en_pagina = {x["u"] for x in actuales}
    return (actuales + [x for x in previas if x["u"] not in en_pagina])[:MAX_GUARDADAS]


# ---------------------------------------------------------------- palabras clave
# Sin mayúsculas, sin acentos, sin guiones ni signos y por palabra completa
# ("Mexico's" -> sí; "important" no coincide con "import"). Igual que worker.js.
def norm_texto(s):
    s = unicodedata.normalize("NFD", (s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return " " + re.sub(r"[^a-z0-9]+", " ", s).strip() + " "


def variantes_de(w):
    """Igual que variantesDe() de worker.js: agrega el singular o plural en inglés."""
    b = w.strip()
    lo = b.lower()
    if " " in b:
        return [b]
    if lo.endswith("ies"):
        return [b, b[:-3] + "y"]
    if re.search(r"(ses|xes|zes|ches|shes)$", lo):
        return [b, b[:-2]]
    if lo.endswith("s"):
        return [b, b[:-1]]
    if re.search(r"[^aeiou]y$", lo):
        return [b, b[:-1] + "ies"]
    if re.search(r"(x|z|ch|sh)$", lo):
        return [b, b + "es"]
    return [b, b + "s"]


def preparar_palabras(cf):
    base = cargar_json(PALABRAS_PATH, [])
    extra = [{"tema": w, "variantes": variantes_de(w)} for w in ((cf.get("_cf") or {}).get("alertas_extra") or [])]
    return [{"tema": p["tema"], "vs": [v for v in map(norm_texto, p.get("variantes", [])) if v.strip()]}
            for p in base + extra]


def filtro_de(fuente):
    """'filtro' de una fuente: lista de palabras; solo se avisan (y guardan para
    los comandos) las notas cuyo título contenga alguna. Igual que filtroDe() en worker.js."""
    f = fuente.get("filtro")
    if not f:
        return None
    vs = [v for v in map(norm_texto, f if isinstance(f, list) else [f]) if v.strip()]
    return lambda titulo: any(v in norm_texto(titulo) for v in vs)


def coincidencias(titulo, palabras):
    t = norm_texto(titulo)
    return [p["tema"] for p in palabras if any(v in t for v in p["vs"])]


def fecha_local(texto):
    """'Tue, 10 Nov 2026 18:22:09 +0000' -> 'mar 10 nov, 12:22 (CDMX) · llegó 3 min después'"""
    if not texto:
        return ""
    try:
        try:
            dt = parsedate_to_datetime(texto)
        except (TypeError, ValueError):
            dt = datetime.fromisoformat(texto.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
    except Exception:
        return texto
    # Solo fecha (INEGI publica medianoche GMT): se muestra el día real, sin hora ni retraso.
    if dt.utcoffset() == timedelta(0) and (dt.hour, dt.minute, dt.second) == (0, 0, 0):
        return f"{DIAS[dt.weekday()]} {dt.day} {MESES[dt.month - 1]} (sin hora)"
    local = dt.astimezone(ZONA)
    out = f"{DIAS[local.weekday()]} {local.day} {MESES[local.month - 1]}, {local:%H:%M} (CDMX)"
    mins = int((datetime.now(timezone.utc) - dt).total_seconds() // 60)
    if mins >= 0:
        out += f" · llegó {mins} min después" if mins < 120 else f" · llegó {mins // 60} h {mins % 60} min después"
    return out


def union(a, b):
    s = set(a)
    return list(a) + [x for x in b if x not in s]


# ---------------------------------------------------------------- lectura
def _campo(bloque, tag):
    m = re.search(rf"<{tag}(?:\s[^>]*)?>(.*?)</{tag}>", bloque, re.S | re.I)
    if not m:
        m2 = re.search(rf"<{tag}\b[^>]*href=[\"']([^\"']+)[\"']", bloque, re.I)   # <link href=".."/> (Atom)
        return m2.group(1) if m2 else ""
    v = re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", m.group(1), flags=re.S)
    return " ".join(html.unescape(re.sub(r"<[^>]+>", " ", v)).split())


def leer_rss_tolerante(contenido):
    """Respaldo para feeds con errores de formato (p. ej. INEGI): lee cada <item>
    por su cuenta, como hace worker.js, en lugar de rendirse ante un carácter inválido."""
    texto = contenido.decode("utf-8", errors="replace")
    bloques = re.findall(r"<item[\s>].*?</item>", texto, re.S | re.I) or \
        re.findall(r"<entry[\s>].*?</entry>", texto, re.S | re.I)
    entradas = []
    for b in bloques[:MAX_ITEMS]:
        fecha = _campo(b, "pubDate") or _campo(b, "published") or _campo(b, "updated")
        entradas.append({"link": _campo(b, "link"), "title": _campo(b, "title") or "(sin título)",
                         "published": fecha})
    return entradas


def leer_rss(fuente):
    r = bajar(fuente["url"])
    feed = feedparser.parse(r.content)
    entradas = feed.entries
    if not entradas:
        entradas = leer_rss_tolerante(r.content)
        if not entradas:
            raise ValueError(f"RSS inválido: {getattr(feed, 'bozo_exception', 'sin notas')}")
    items = []
    for e in entradas[:MAX_ITEMS]:
        link = (e.get("link") or "").strip()
        if not link:
            continue
        items.append({
            "id": id_de(link, fuente),
            "titulo": html.unescape(e.get("title", "(sin título)")).strip(),
            "url": link,
            "fecha": fecha_local(e.get("published", e.get("updated", ""))),
            "ts": a_ms(e.get("published", e.get("updated", ""))),
        })
    return items


def leer_html(fuente):
    """Para páginas sin RSS: toma los enlaces cuya URL coincide con 'patron_enlace'."""
    r = bajar(fuente["url"])
    r.raise_for_status()
    soup = BeautifulSoup(r.content, "html.parser")  # detecta el charset de la página
    patron = re.compile(fuente.get("patron_enlace", r"."))
    base = id_de(fuente["url"], {})
    items, vistos = [], set()
    for a in soup.find_all("a", href=True):
        url = urljoin(fuente["url"], a["href"].strip())
        titulo = titulo_enlace(" ".join(a.get_text(" ", strip=True).split()),
                               a.get("aria-label") or a.get("title") or "")
        if len(titulo) < 15 or not patron.search(url):
            continue
        uid = id_de(url, fuente)
        if uid in vistos or uid == base:
            continue
        vistos.add(uid)
        items.append({"id": uid, "titulo": titulo, "url": url, "fecha": "", "ts": None})
        if len(items) >= MAX_ITEMS:
            break
    return items


GENERICO = re.compile(r"^(continuar leyendo|leer mas|leer más|ver mas|ver más|read more|learn more|more|ver nota|ver comunicado)$", re.I)


def titulo_enlace(texto, alterno):
    """Si el enlace dice algo genérico ("Continuar leyendo"), usa su aria-label o title.
    Igual que tituloEnlace() de worker.js."""
    alterno = " ".join((alterno or "").split())
    if len(alterno) >= 15 and (GENERICO.match(texto) or len(texto) < 15):
        return alterno
    return texto


LECTORES = {"rss": leer_rss, "html": leer_html}


def leer_fuente(fuente):
    """'url' puede ser una lista: se leen todas las páginas y se juntan sus notas
    sin repetir; se avisa en cuanto una nota aparezca en cualquiera. Igual que leerFuente() en worker.js."""
    items, vistos, ok, error = [], set(), [], None
    for u in urls_de(fuente):
        try:
            lista = LECTORES[fuente.get("tipo", "rss")]({**fuente, "url": u})
            ok.append(u)
            for it in lista:
                if it["id"] not in vistos:
                    vistos.add(it["id"])
                    items.append({**it, "pagina": u})
        except Exception as e:
            error = e
            print(f"[warn] {fuente['nombre']}: {u}: {e}", file=sys.stderr)
    if not ok and error:
        raise error
    return items, ok


# ---------------------------------------------------------------- envío
def enviar_telegram(texto_html):
    token, chat = os.getenv("TELEGRAM_BOT_TOKEN"), os.getenv("TELEGRAM_CHAT_ID")
    if not (token and chat):
        return False
    r = SESSION.post(
        f"https://api.telegram.org/bot{token}/sendMessage",
        json={"chat_id": chat, "text": texto_html, "parse_mode": "HTML"},
        timeout=20,
    )
    if r.status_code == 429:
        time.sleep(r.json().get("parameters", {}).get("retry_after", 5))
        return enviar_telegram(texto_html)
    r.raise_for_status()
    return True


def enviar_correo(asunto, cuerpo):
    user, pwd, to = os.getenv("SMTP_USER"), os.getenv("SMTP_PASSWORD"), os.getenv("EMAIL_TO")
    if not (user and pwd and to):
        return False
    msg = MIMEText(cuerpo, "plain", "utf-8")
    msg["Subject"], msg["From"], msg["To"] = asunto, user, to
    with smtplib.SMTP_SSL(os.getenv("SMTP_HOST", "smtp.gmail.com"),
                          int(os.getenv("SMTP_PORT", "465")), timeout=30) as s:
        s.login(user, pwd)
        s.sendmail(user, [x.strip() for x in to.split(",")], msg.as_string())
    return True


def fecha_corta(ms):
    dt = datetime.fromtimestamp(ms / 1000, timezone.utc)
    if (dt.hour, dt.minute, dt.second) == (0, 0, 0):          # solo fecha (INEGI, etc.)
        return f"{DIAS[dt.weekday()]} {dt.day} {MESES[dt.month - 1]} (sin hora)"
    l = dt.astimezone(ZONA)
    return f"{DIAS[l.weekday()]} {l.day} {MESES[l.month - 1]}, {l:%H:%M} (CDMX)"


def lineas_fecha(ts):
    """Fecha que declara el sitio + cuándo se detectó. ⏱ si la diferencia pasa de 1 h
    aunque a esa hora se revisaba cada pocos minutos. Igual que lineasFecha() en worker.js."""
    ahora = int(time.time() * 1000)
    r = f"🗓 Fecha del sitio: {fecha_corta(ts)}\n" if ts else ""
    r += f"🔔 Detectada: {fecha_corta(ahora)}"
    if ts and ts % 86400000 != 0:
        m = (ahora - ts) // 60000
        if m >= 0:
            r += f" · {m} min después" if m < 120 else f" · {m // 60} h {m % 60} min después"
        l = datetime.fromtimestamp(ts / 1000, timezone.utc).astimezone(ZONA)
        if m > 60 and l.weekday() < 5 and 10 <= l.hour < 21:
            r += " ⏱ desfase del sitio"
    return r + "\n"


def notificar(fuente, nuevos, palabras=()):
    for it in nuevos:
        temas = coincidencias(it["titulo"], palabras)
        it["temas"] = temas
        alerta = f"🚨 <b>ALERTA: {html.escape(' · '.join(temas))}</b>\n" if temas else ""
        texto = (alerta + f"{fuente.get('bandera') or '🇺🇸'} <b>{html.escape(fuente['nombre'])}</b>\n\n"
                 f"<b>{html.escape(it['titulo'])}</b>\n"
                 + html.escape(lineas_fecha(it.get("ts")))
                 + f"🔗 {html.escape(it['url'])}")
        if DRY_RUN:
            print("[DRY] Telegram:\n" + texto + "\n")
            continue
        try:
            enviar_telegram(texto)
        except Exception as e:
            print(f"[warn] Telegram falló: {e}", file=sys.stderr)
        time.sleep(1)

    asunto = (f"[{fuente['nombre']}] {nuevos[0]['titulo']}" if len(nuevos) == 1
              else f"[{fuente['nombre']}] {len(nuevos)} publicaciones nuevas")
    if any(it["temas"] for it in nuevos):
        asunto = "🚨 " + asunto
    cuerpo = "\n\n".join("\n".join(x for x in (it["titulo"], lineas_fecha(it.get("ts")).strip(), it["url"]) if x)
                         for it in nuevos)
    if DRY_RUN:
        print(f"[DRY] Correo: {asunto}\n{cuerpo}\n")
        return
    try:
        enviar_correo(asunto, cuerpo)
    except Exception as e:
        print(f"[warn] Correo falló: {e}", file=sys.stderr)


def avisar_sistema(texto):
    print("[aviso]", texto)
    if DRY_RUN:
        return
    for fn in (lambda: enviar_telegram(f"⚠️ {html.escape(texto)}"),
               lambda: enviar_correo("⚠️ Monitor de noticias", texto)):
        try:
            fn()
        except Exception:
            pass


# ---------------------------------------------------------------- Cloudflare
def leer_cloudflare():
    """Devuelve (estado_cf, vivo). vivo=None si no hay Worker configurado."""
    if not CF_ESTADO_URL:
        return {}, None
    for intento in (1, 2):   # un reintento: evita falsas alarmas por un tropiezo de red
        try:
            r = SESSION.get(CF_ESTADO_URL, timeout=15)
            r.raise_for_status()
            cf = r.json()
            latido = (cf.get("_cf") or {}).get("latido", 0) / 1000
            vivo = (time.time() - latido) < CF_SIN_LATIDO_MIN * 60
            return cf, vivo
        except Exception as e:
            print(f"[warn] No pude leer el estado de Cloudflare (intento {intento}): {e}", file=sys.stderr)
            if intento == 1:
                time.sleep(5)
    return {}, False


# ---------------------------------------------------------------- main
def main():
    if not en_horario() and os.getenv("FORZAR") not in ("1", "true"):
        print(f"[horario] {datetime.now(ZONA):%H:%M} CDMX: fuera de horario, no se revisa.")
        return
    fuentes = cargar_json(FUENTES_PATH, [])
    estado = cargar_json(STATE_PATH, {})
    meta = estado.setdefault("_gh", {})
    cf, cf_vivo = leer_cloudflare()
    palabras = preparar_palabras(cf)

    if cf_vivo is not None:
        # GitHub cubre todo desde la primera falla, pero solo avisa por Telegram
        # si Cloudflare sigue sin responder en 2 corridas seguidas (~10 min).
        meta["cf_fallos"] = 0 if cf_vivo else meta.get("cf_fallos", 0) + 1
        if meta["cf_fallos"] >= 2 and not meta.get("cf_caido"):
            avisar_sistema("El Worker de Cloudflare no da señales. GitHub Actions toma el "
                           "relevo de todas las fuentes (cada ~10 min).")
            meta["cf_caido"] = True
        elif cf_vivo and meta.get("cf_caido"):
            avisar_sistema("El Worker de Cloudflare volvió a funcionar.")
            meta["cf_caido"] = False

    total = 0
    for f in fuentes:
        k = clave_fuente(f)
        st = estado.setdefault(k, {"nombre": f["nombre"], "vistos": [], "fallos": 0})
        st["nombre"] = f["nombre"]
        cf_st = cf.get(k) or {}
        cf_vistos = cf_st.get("vistos") or []

        # Cloudflare la cubre bien -> solo sincronizar, sin notificar.
        if cf_vivo and cf_vistos and not cf_st.get("fallando_desde"):
            st["vistos"] = union(cf_vistos, st["vistos"])[:MAX_RECORDADOS]
            st["fallos"] = 0
            print(f"[cf] {f['nombre']}: cubierta por Cloudflare, sincronizada.")
            continue

        st["vistos"] = union(st["vistos"], cf_vistos)[:MAX_RECORDADOS]
        try:
            items, paginas_ok = leer_fuente(f)
            if not items:
                raise ValueError("0 notas encontradas (¿cambió la página?)")
        except Exception as e:
            st["fallos"] = st.get("fallos", 0) + 1
            print(f"[error] {f['nombre']}: {e} (fallo #{st['fallos']})", file=sys.stderr)
            if st["fallos"] == FALLOS_PARA_AVISAR:
                avisar_sistema(f"No se puede leer '{f['nombre']}' desde GitHub"
                               + (" ni desde Cloudflare" if cf_vivo else "")
                               + f" (~1 h). Último error: {e}")
            continue

        if st.get("fallos", 0) >= FALLOS_PARA_AVISAR:
            avisar_sistema(f"La fuente '{f['nombre']}' volvió a funcionar.")
        st["fallos"] = 0

        # Página nueva en una fuente de varias páginas: sus notas se registran sin avisar.
        if len(urls_de(f)) > 1:
            st.setdefault("paginas", [urls_de(f)[0]])
            nuevas_pag = [u for u in paginas_ok if u not in st["paginas"]]
            if nuevas_pag and st["vistos"]:
                silencio = [it["id"] for it in items if it["pagina"] in nuevas_pag]
                st["vistos"] = union(silencio, st["vistos"])[:MAX_RECORDADOS]
                print(f"[pagina] {f['nombre']}: {len(nuevas_pag)} página(s) nueva(s), "
                      f"{len(silencio)} notas registradas sin avisar.")
            st["paginas"] = union(st["paginas"], nuevas_pag)

        vistos = set(st["vistos"])
        ids = [it["id"] for it in items]          # todas se marcan como vistas…
        pasa = filtro_de(f)
        if pasa:                                  # …pero solo las del filtro se avisan
            items = [it for it in items if pasa(it["titulo"])]
        urls_nuevas = set()
        if not st["vistos"]:
            print(f"[seed] {f['nombre']}: {len(ids)} notas registradas sin notificar"
                  + (f" ({len(items)} pasan el filtro)." if pasa else "."))
        else:
            nuevos = [it for it in items if it["id"] not in vistos][::-1]
            if nuevos:
                print(f"[nuevo] {f['nombre']}: {len(nuevos)}")
                notificar(f, nuevos, palabras)
                total += len(nuevos)
                urls_nuevas = {it["url"] for it in nuevos}
            else:
                print(f"[ok] {f['nombre']}: sin novedades ({len(ids)} revisadas"
                      + (f", {len(items)} pasan el filtro" if pasa else "") + ").")
        st["vistos"] = union(ids, st["vistos"])[:MAX_RECORDADOS]
        nuevas_ult = ultimas(items, st.get("ultimas"), urls_nuevas)
        if [x["u"] for x in nuevas_ult] != [x["u"] for x in st.get("ultimas") or []] or st.get("uv") != 3:
            st["ultimas"], st["uv"] = nuevas_ult, 3

    guardar_json(STATE_PATH, estado)
    print(f"[fin] {total} notificaciones enviadas.")


if __name__ == "__main__":
    main()
