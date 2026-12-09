// Tenta baixar a descrição de uma vaga a partir do link dela.
// Funciona em páginas públicas (Gupy, sites de carreira, visualização pública do LinkedIn).
// Quando a página exige login ou vem vazia, devolve null e o painel pede para colar o texto.

const MAX = 9000;

const decode = (s) => s
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
  .replace(/\\u003c/g, '<').replace(/\\u003e/g, '>').replace(/\\u0026/g, '&');

function htmlToText(html) {
  return decode(
    html
      .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|ul|ol|section)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/** Recorta o trecho mais provável de ser a descrição, conforme o site. */
function pickDescription(html, url) {
  if (/linkedin\.com/i.test(url)) {
    const m = html.match(/class="[^"]*show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (m) return htmlToText(m[1]);
  }
  if (/gupy\.io/i.test(url)) {
    const m = html.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) {
      try { return htmlToText(JSON.parse(`"${m[1]}"`)); } catch { /* segue */ }
    }
  }
  const ld = html.match(/"@type"\s*:\s*"JobPosting"[\s\S]*?"description"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (ld) {
    try { return htmlToText(JSON.parse(`"${ld[1]}"`)); } catch { /* segue */ }
  }
  return htmlToText(html);
}

export async function fetchJobDescription(url) {
  if (!/^https?:\/\//i.test(url || '')) return null;
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
    });
    if (!res.ok) return null;
    const text = pickDescription(await res.text(), res.url || url);
    // Página de login ou de erro costuma ser curta e genérica.
    if (text.length < 300 || /entre para ver|sign in to view|faça login/i.test(text.slice(0, 400))) return null;
    return text.slice(0, MAX);
  } catch {
    return null;
  }
}
