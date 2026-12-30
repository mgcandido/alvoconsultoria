/**
 * Mock server da API de Apuração Assistida da CBS (RFB) — Cloudflare Workers.
 *
 * Reproduz o comportamento documentado em docs.receitafederal.gov.br/apuracao-cbs
 * (v2.0, dez/2026), sem ligação com os sistemas reais da Receita. Útil para:
 *  - testar integrações do seu ERP sem certificado digital e sem allowlist de IP;
 *  - homologar o fluxo assíncrono (abertura → tíquete → webhook → download);
 *  - exercitar os códigos de retorno (CONCLUIDA, ERRO, EXPIRADA) e as validações
 *    oficiais (soma mínima de R$ 10,00, chaveDFE 1–99, pa MM/AAAA, HTTPS no webhook).
 *
 * Rotas mapeadas (prefixo /apuracao-cbs/v2):
 *   POST /debitos/{cnpj}       — abre consulta de débitos
 *   POST /creditos/{cnpj}      — abre consulta de créditos
 *   POST /pagamentos/{cnpj}    — abre consulta de pagamentos
 *   POST /recolhimentos/{cnpj} — abre consulta de recolhimentos
 *   POST /rad/{cnpj}           — gera DARF como adquirente
 *   POST /pcont/{cnpj}         — gera DARF como contribuinte
 *   GET  /situacao/{tiquete}   — polling da situação
 *   GET  /retorno/{tiquete}    — download do arquivo (equivalente à urlAssinada)
 *   GET  /health               — healthcheck
 *
 * O mesmo prefixo /prr-apuracao-cbs/v2 é aceito e tratado como Produção Restrita.
 */

const PROCESSING_STATES = ['PROCESSANDO', 'PROCESSANDO', 'CONCLUIDA'];

// -------- Persistência leve em memória do Worker (expira por tempo) ----------
// Em produção séria use Workers KV/Durable Objects. Como é mock, memória basta.
const store = new Map(); // tiquete -> { tipo, cnpj, body, criadoEm, urlRetorno, situacao, codigoErro, mensagemErro, arquivo, expiraEm }

function now() { return Date.now(); }
function iso(d) { return new Date(d).toISOString(); }
function newTiquete() {
  // UUID v4 com um sufixo curto hexa (equivalente ao que a RFB usa).
  const uuid = crypto.randomUUID();
  const suf = [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${uuid}.${suf}`;
}

// -------- Helpers HTTP -------------------------------------------------------
function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,HEAD,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type',
      ...extra
    }
  });
}
function badRequest(msg)   { return json(400, { codigoErro: 'REQUISICAO_INVALIDA', mensagemErro: msg }); }
function unauthorized()    { return json(401, { codigoErro: 'NAO_AUTENTICADO', mensagemErro: 'Authorization: Bearer <token> ausente ou inválido.' }); }
function notFound(path)    { return json(404, { codigoErro: 'ROTA_NAO_ENCONTRADA', mensagemErro: `Rota ${path} não existe neste mock.` }); }

function requireAuth(req) {
  const h = req.headers.get('authorization') || '';
  return /^Bearer\s+\S+$/i.test(h);
}

function validCnpjBase(s) { return /^\d{8}$/.test(String(s || '')); }

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

// -------- Validações oficiais ------------------------------------------------
function validatePayloadRad(body) {
  const errs = [];
  const chaves = Array.isArray(body?.chaveDFE) ? body.chaveDFE : null;
  if (!chaves || chaves.length < 1) errs.push('chaveDFE: informe de 1 a 99 chaves.');
  else if (chaves.length > 99) errs.push(`chaveDFE: máximo 99 chaves (recebidas ${chaves.length}).`);
  else chaves.forEach((c, i) => {
    if (typeof c !== 'string' || c.length === 0 || c.length > 100) errs.push(`chaveDFE[${i}]: string com 1 a 100 caracteres.`);
  });
  const op = body?.opcaoPagamento;
  if (op !== 'PAGAMENTO_TOTAL' && op !== 'PAGAMENTO_PARCIAL') errs.push('opcaoPagamento: PAGAMENTO_TOTAL ou PAGAMENTO_PARCIAL.');
  if (op === 'PAGAMENTO_PARCIAL') {
    const vals = body?.valorDarfParcial;
    if (!Array.isArray(vals) || vals.length !== (chaves?.length || 0)) errs.push('valorDarfParcial.length deve ser igual a chaveDFE.length em PAGAMENTO_PARCIAL.');
    else {
      const soma = vals.reduce((a, b) => a + (typeof b === 'number' ? b : NaN), 0);
      if (!Number.isFinite(soma) || soma <= 0) errs.push('valorDarfParcial: todos os valores devem ser números > 0.');
      else if (soma < 10) return { bloqueante: 'DADOS_PAGAMENTO_RAD_INVALIDOS', mensagem: 'A soma dos valores principais do DARF deve ser no mínimo R$ 10,00' };
    }
  }
  return errs.length ? { bloqueante: 'REQUISICAO_INVALIDA', mensagem: errs.join(' | ') } : null;
}

function validatePayloadPcont(body) {
  const errs = [];
  if (!/^(0[1-9]|1[0-2])\/\d{4}$/.test(body?.pa || '')) errs.push('pa: formato MM/AAAA.');
  const op = body?.opcaoPagamento;
  if (op !== 'PAGAMENTO_TOTAL' && op !== 'PAGAMENTO_PARCIAL') errs.push('opcaoPagamento: PAGAMENTO_TOTAL ou PAGAMENTO_PARCIAL.');
  if (op === 'PAGAMENTO_PARCIAL') {
    const v = body?.valorDarfParcial;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) errs.push('valorDarfParcial: número > 0 em PAGAMENTO_PARCIAL.');
    else if (v < 10) return { bloqueante: 'REQUISICAO_INVALIDA', mensagem: 'valorDarfParcial deve ser no mínimo R$ 10,00.' };
  }
  return errs.length ? { bloqueante: 'REQUISICAO_INVALIDA', mensagem: errs.join(' | ') } : null;
}

function validateUrlRetorno(url, env) {
  if (!url) return null;
  if (typeof url !== 'string' || !/^https:\/\/\S+/i.test(url)) {
    return { bloqueante: 'URL_RETORNO_INVALIDA', mensagem: 'urlRetorno deve ser HTTPS (exigido desde a v1.4).' };
  }
  const hosts = (env?.WEBHOOK_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (hosts.length) {
    try {
      const u = new URL(url);
      if (!hosts.includes(u.hostname)) return { bloqueante: 'URL_RETORNO_INVALIDA', mensagem: `Host ${u.hostname} fora da allowlist do mock.` };
    } catch { return { bloqueante: 'URL_RETORNO_INVALIDA', mensagem: 'urlRetorno inválida.' }; }
  }
  return null;
}

// -------- Geração de arquivos de retorno ------------------------------------
function buildArquivo(tiquete, cnpj, tipo) {
  const base = { tiqueteSolicitacao: tiquete, ni: cnpj, geradoEm: iso(now()), apuracao: [] };
  const paAtual = (() => {
    const d = new Date(); return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
  })();
  if (tipo === 'debitos' || tipo === 'creditos') {
    base.apuracao.push({
      pa: paAtual,
      [tipo]: [
        { origem: 0, documento: 55, chave: '35261112345678000195550010000012341123456787', emissao: '2026-11-05', registro: '2026-11-05T10:00:00Z', atualizacao: '2026-11-05T10:00:00Z', cClassTrib: '000001', finalidade: 'Normal', emitente: { ni: `${cnpj}0001` + checkDigits(cnpj + '0001') }, destinatario: { ni: '98765432000166' }, cbs: { apurado: 1130.00, saldoDevedor: 1130.00 } },
        { origem: 0, documento: 55, chave: '35261112345678000195550010000012421123456788', emissao: '2026-11-10', registro: '2026-11-10T09:30:00Z', atualizacao: '2026-11-10T09:30:00Z', cClassTrib: '200034', finalidade: 'Normal', emitente: { ni: `${cnpj}0001` + checkDigits(cnpj + '0001') }, destinatario: { ni: '11222333000181' }, cbs: { apurado: 565.00, saldoDevedor: 0, extinto: 565.00 } }
      ],
      resumo: { totalApurado: 1695.00 }
    });
  } else {
    base.apuracao.push({ pa: paAtual, [tipo]: [] });
  }
  return base;
}
function checkDigits() { return '95'; } // placeholder determinístico, não é DV real

// -------- Processamento assíncrono + webhook --------------------------------
function programaProcessamento(env, ctx, tiquete) {
  const reg = store.get(tiquete);
  if (!reg) return;
  const mocksec = parseInt(env.MOCK_PROCESSING_SECONDS || '6', 10) || 6;

  // `Query parameters` do ERP podem forçar o cenário (cenario=sucesso|erro|expirada)
  const cenario = reg.cenario || 'sucesso';

  ctx.waitUntil((async () => {
    await new Promise(r => setTimeout(r, mocksec * 1000));
    const agora = now();
    if (cenario === 'expirada') {
      reg.situacao = 'EXPIRADA';
      reg.codigoErro = 'TEMPO_PROCESSAMENTO_EXCEDIDO';
      reg.mensagemErro = 'Processamento excedeu 240 min (simulado).';
    } else if (cenario === 'erro') {
      reg.situacao = 'ERRO';
      reg.codigoErro = 'DADOS_PAGAMENTO_RAD_INVALIDOS';
      reg.mensagemErro = 'Erro simulado pelo mock.';
    } else {
      reg.situacao = 'CONCLUIDA';
      reg.arquivo = buildArquivo(reg.tiquete, reg.cnpj, reg.tipo);
      reg.expiraEm = iso(agora + 48 * 3600 * 1000);
    }
    store.set(tiquete, reg);

    // Dispara o webhook, se houver urlRetorno
    if (reg.urlRetorno) {
      const payload = reg.situacao === 'CONCLUIDA'
        ? { tiqueteSolicitacao: reg.tiquete, situacao: 'CONCLUIDA', urlAssinada: reg.urlAssinada, expiraEm: reg.expiraEm }
        : { tiqueteSolicitacao: reg.tiquete, situacao: reg.situacao, codigoErro: reg.codigoErro, mensagemErro: reg.mensagemErro };
      try {
        await fetch(reg.urlRetorno, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'RFB-Apuracao-CBS-Mock/0.1' },
          body: JSON.stringify(payload)
        });
      } catch { /* o ERP cai no polling */ }
    }
  })());
}

// -------- Roteador -----------------------------------------------------------
async function handle(req, env, ctx) {
  const url = new URL(req.url);
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') return json(204, {});
  if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'access-control-allow-origin': '*' } });

  // Prefixo /apuracao-cbs/v2 (produção) ou /prr-apuracao-cbs/v2 (produção restrita).
  const m = url.pathname.match(/^\/(?:prr-)?apuracao-cbs\/v2(\/.*)?$/);
  if (!m) {
    if (url.pathname === '/health') return json(200, { ok: true, service: 'apuracao-cbs-mock', version: '0.1.0', now: iso(now()) });
    if (url.pathname === '/' || url.pathname === '') return json(200, { service: 'apuracao-cbs-mock', docs: 'https://github.com/mgcandido/alvoconsultoria/tree/main/workers/apuracao-cbs-mock' });
    return notFound(url.pathname);
  }
  const path = m[1] || '/';

  // Autenticação em todas as rotas /v2
  if (!requireAuth(req)) return unauthorized();

  // Consultas assíncronas: POST /{tipo}/{cnpj}
  const mConsulta = path.match(/^\/(debitos|creditos|pagamentos|recolhimentos)\/([^/]+)$/);
  if (mConsulta && method === 'POST') {
    const [, tipo, cnpj] = mConsulta;
    if (!validCnpjBase(cnpj)) return badRequest('CNPJ base deve ter 8 dígitos.');
    const body = await readJson(req) || {};
    const errUrl = validateUrlRetorno(body.urlRetorno, env);
    if (errUrl) return json(400, { codigoErro: errUrl.bloqueante, mensagemErro: errUrl.mensagem });
    const tiquete = newTiquete();
    const base = `${url.protocol}//${url.host}`;
    const reg = {
      tiquete, tipo, cnpj,
      body, urlRetorno: body.urlRetorno || '',
      cenario: url.searchParams.get('cenario') || 'sucesso',
      criadoEm: now(),
      situacao: 'PROCESSANDO',
      urlAssinada: `${base}/apuracao-cbs/v2/retorno/${tiquete}`
    };
    store.set(tiquete, reg);
    programaProcessamento(env, ctx, tiquete);
    return json(202, { tiqueteSolicitacao: tiquete, tEASegundos: parseInt(env.MOCK_PROCESSING_SECONDS || '6', 10) });
  }

  // DARF: POST /rad/{cnpj} e /pcont/{cnpj}
  const mDarf = path.match(/^\/(rad|pcont)\/([^/]+)$/);
  if (mDarf && method === 'POST') {
    const [, tipo, cnpj] = mDarf;
    if (!validCnpjBase(cnpj)) return badRequest('CNPJ base deve ter 8 dígitos.');
    const body = await readJson(req) || {};
    const errUrl = validateUrlRetorno(body.urlRetorno, env);
    if (errUrl) return json(400, { codigoErro: errUrl.bloqueante, mensagemErro: errUrl.mensagem });
    const errV = tipo === 'rad' ? validatePayloadRad(body) : validatePayloadPcont(body);
    if (errV) return json(400, { codigoErro: errV.bloqueante, mensagemErro: errV.mensagem });
    const tiquete = newTiquete();
    const base = `${url.protocol}//${url.host}`;
    const reg = {
      tiquete, tipo: `darf-${tipo}`, cnpj,
      body, urlRetorno: body.urlRetorno || '',
      cenario: url.searchParams.get('cenario') || 'sucesso',
      criadoEm: now(),
      situacao: 'PROCESSANDO',
      urlAssinada: `${base}/apuracao-cbs/v2/retorno/${tiquete}`
    };
    store.set(tiquete, reg);
    programaProcessamento(env, ctx, tiquete);
    return json(202, { tiqueteSolicitacao: tiquete, tEASegundos: parseInt(env.MOCK_PROCESSING_SECONDS || '6', 10) });
  }

  // Situação da solicitação
  const mSit = path.match(/^\/situacao\/([^/]+)$/);
  if (mSit && method === 'GET') {
    const tiquete = mSit[1];
    const reg = store.get(tiquete);
    if (!reg) return json(404, { codigoErro: 'TIQUETE_NAO_ENCONTRADO', mensagemErro: 'Tíquete não existe ou já foi expurgado.' });
    if (reg.situacao === 'CONCLUIDA') return json(200, { tiqueteSolicitacao: tiquete, situacao: 'CONCLUIDA', urlAssinada: reg.urlAssinada, expiraEm: reg.expiraEm });
    if (reg.situacao === 'ERRO' || reg.situacao === 'EXPIRADA') return json(200, { tiqueteSolicitacao: tiquete, situacao: reg.situacao, codigoErro: reg.codigoErro, mensagemErro: reg.mensagemErro });
    return json(200, { tiqueteSolicitacao: tiquete, situacao: 'PROCESSANDO' });
  }

  // Download via urlAssinada (equivalente)
  const mRet = path.match(/^\/retorno\/([^/]+)$/);
  if (mRet && method === 'GET') {
    const tiquete = mRet[1];
    const reg = store.get(tiquete);
    if (!reg || !reg.arquivo) return json(404, { codigoErro: 'ARQUIVO_NAO_DISPONIVEL', mensagemErro: 'Arquivo ainda não gerado ou expirado.' });
    return json(200, reg.arquivo);
  }

  return notFound(url.pathname);
}

export default {
  fetch(req, env, ctx) {
    return handle(req, env, ctx).catch(e => json(500, { codigoErro: 'ERRO_INTERNO', mensagemErro: String(e && e.message || e) }));
  }
};
