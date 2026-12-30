# Apuração Assistida da CBS — Mock Server (Cloudflare Workers)

Reproduz o comportamento documentado em [docs.receitafederal.gov.br/apuracao-cbs](https://docs.receitafederal.gov.br/apuracao-cbs/) (v2.0, dez/2026) **sem ligação com os sistemas reais da Receita**. Serve para o ERP do cliente testar a integração sem precisar de certificado digital, sem allowlist de IP e sem credenciais OAuth2 válidas.

> **Instância pública disponível:** `https://apuracao-cbs-mock.marcosgcandido.workers.dev`
> Healthcheck: [/health](https://apuracao-cbs-mock.marcosgcandido.workers.dev/health). Todas as rotas em `/apuracao-cbs/v2/*` e `/prr-apuracao-cbs/v2/*` precisam de `Authorization: Bearer <qualquer coisa>`. Sem garantia de disponibilidade — para testes dedicados, faça seu próprio deploy (instruções abaixo).

## O que o mock aceita

Prefixo `/apuracao-cbs/v2` (produção) ou `/prr-apuracao-cbs/v2` (Produção Restrita):

| Método | Rota                        | Resumo                                                  |
|-------:|-----------------------------|---------------------------------------------------------|
| `POST` | `/debitos/{cnpj}`           | Abre consulta de débitos                                |
| `POST` | `/creditos/{cnpj}`          | Abre consulta de créditos                               |
| `POST` | `/pagamentos/{cnpj}`        | Abre consulta de pagamentos                             |
| `POST` | `/recolhimentos/{cnpj}`     | Abre consulta de recolhimentos (RAD)                    |
| `POST` | `/rad/{cnpj}`               | Gera DARF como Adquirente                               |
| `POST` | `/pcont/{cnpj}`             | Gera DARF como Contribuinte                             |
| `GET`  | `/situacao/{tiquete}`       | Polling da situação                                     |
| `GET`  | `/retorno/{tiquete}`        | Download do arquivo (equivalente à `urlAssinada`)       |
| `GET`  | `/health`                   | Healthcheck                                             |

## Validações que o mock aplica

- `Authorization: Bearer <qualquer coisa>` (não valida o token — só verifica o header).
- CNPJ base com 8 dígitos no path.
- `urlRetorno` quando presente precisa ser **HTTPS** (como a v1.4 da RFB exige).
- RAD: `chaveDFE` de 1 a 99 itens com até 100 caracteres cada; `valorDarfParcial.length = chaveDFE.length` em `PAGAMENTO_PARCIAL`; soma mínima de R$ 10,00 → `DADOS_PAGAMENTO_RAD_INVALIDOS`.
- PCONT: `pa` em `MM/AAAA`; `valorDarfParcial` numérico ≥ R$ 10,00 em `PAGAMENTO_PARCIAL`.

## Forçando um cenário

Qualquer POST aceita o query parameter `cenario=sucesso|erro|expirada`:

```
POST /apuracao-cbs/v2/debitos/12345678?cenario=erro
POST /apuracao-cbs/v2/rad/12345678?cenario=expirada
```

- `sucesso` (padrão): webhook com `situacao=CONCLUIDA` + `urlAssinada`.
- `erro`: `situacao=ERRO` + `DADOS_PAGAMENTO_RAD_INVALIDOS`.
- `expirada`: `situacao=EXPIRADA` + `TEMPO_PROCESSAMENTO_EXCEDIDO`.

O tempo de processamento é controlado pela variável `MOCK_PROCESSING_SECONDS` (padrão 6 s).

## Como subir

Pré-requisitos: Node 18+ e uma conta Cloudflare (gratuita cobre o uso de teste).

```powershell
cd workers/apuracao-cbs-mock
npm install
npx wrangler login
npx wrangler deploy
```

O deploy imprime a URL pública, algo como `https://apuracao-cbs-mock.<seu-subdominio>.workers.dev`. Aponte o seu ERP para essa URL em vez de `api.receitafederal.gov.br`.

Para desenvolver localmente antes do deploy:

```powershell
npx wrangler dev
```

## Exemplo rápido

```powershell
$base = "https://apuracao-cbs-mock.<seu-subdominio>.workers.dev/apuracao-cbs/v2"

# 1. Abre consulta
$r = curl -s -X POST "$base/debitos/12345678" `
  -H "Authorization: Bearer fake" `
  -H "Content-Type: application/json" `
  -d '{"urlRetorno":""}' | ConvertFrom-Json
$tiquete = $r.tiqueteSolicitacao

# 2. Polling até concluir (o mock termina em ~6 s)
do { Start-Sleep 2; $s = curl -s "$base/situacao/$tiquete" -H "Authorization: Bearer fake" | ConvertFrom-Json } while ($s.situacao -eq "PROCESSANDO")

# 3. Baixa o arquivo
curl -s $s.urlAssinada -H "Authorization: Bearer fake"
```

## O que NÃO é

- **Não é** a API da Receita Federal. Não aceita certificados reais, não consulta documentos fiscais, não emite DARF válido.
- **Não serve para produção.** É um mock — use para homologação do seu ERP contra o contrato da API.
- **Não armazena nada entre deploys.** A memória do Worker é volátil; se precisar durar entre invocações, troque por Workers KV ou Durable Objects.

## Licença

Mesmo que o repositório principal.
