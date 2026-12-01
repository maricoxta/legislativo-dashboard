# Legislativo BR

Painel de proposições legislativas da **Câmara dos Deputados** e do **Senado Federal**, com dois pipelines diários de dados abertos: um carrega a **situação** de cada projeto de lei e o outro **classifica os PLs por tema** com machine learning.

🔗 **No ar:** [legislativo-dashboard.vercel.app](https://legislativo-dashboard.vercel.app/) · 💸 **Custo:** R$ 0 (Vercel, Supabase e GitHub Actions nos planos gratuitos)

---

## O problema

As APIs de dados abertos do Legislativo são boas para consultar **um** projeto, mas ruins para responder perguntas agregadas:

- A API `/proposicoes` da Câmara **não filtra por situação** e a listagem não traz o status de cada PL. Responder "quantos PLs de 2026 estão aguardando parecer?" exigiria milhares de chamadas.
- A Câmara indexa temas oficiais com atraso, e o **Senado não usa a mesma taxonomia**. Não dá para comparar as duas Casas por tema.

A solução foi tirar o trabalho pesado do caminho do usuário: jobs em lote gravam tabelas prontas no Postgres, e o painel só lê.

## Arquitetura

```mermaid
flowchart LR
  subgraph Fontes
    A1[Câmara<br/>proposicoes-ano.csv]
    A2[Câmara<br/>proposicoesTemas-ano.csv]
    A3[Senado<br/>API /processo]
    A4[APIs REST<br/>Câmara e Senado]
  end

  subgraph GHA[GitHub Actions · diário]
    J1[camara_situacao.py<br/>06h]
    J2[classificacao_tematica.py<br/>07h · TF-IDF + LogReg]
  end

  subgraph SB[Supabase Postgres]
    T1[(camara_pl_situacao)]
    T2[(pl_temas)]
    T3[(classificacao_avaliacao)]
    T4[(api_cache)]
  end

  A1 --> J1 --> T1
  A1 & A2 & A3 --> J2
  J2 --> T2
  J2 --> T3
  A4 -- "API routes do Next.js<br/>cache 30–60 min" --> T4
  T1 & T2 & T4 --> N[Next.js na Vercel]
```

## Pipelines de dados

### 1. Situação dos PLs: `jobs/camara_situacao.py`

Baixa o arquivo anual `proposicoes-{ano}.csv` (a Câmara atualiza todo dia), fica só com os PLs e faz **upsert** em `camara_pl_situacao`.

- **Arquivo em lote em vez de API paginada:** um download por ano substitui milhares de requisições.
- **Idempotente:** `upsert` por `id` com `resolution=merge-duplicates`, em lotes de 1.000. Rodar duas vezes no mesmo dia dá o mesmo resultado.
- **Contrato de colunas:** o job declara as colunas que espera do CSV. Se a Câmara mudar o layout, ele **falha mostrando o cabeçalho recebido**, em vez de gravar dados errados em silêncio.
- **Reprocessamento manual:** o workflow aceita um ano como parâmetro (`workflow_dispatch`) para recarregar o histórico.

### 2. Classificação temática: `jobs/classificacao_tematica.py`

Treina, avalia e aplica um classificador multirrótulo nas ementas. É o mesmo método do meu TCC, transformado em job de produção.

| Etapa | O que acontece |
|---|---|
| Coleta | Ementas (`proposicoes-{ano}.csv`), temas oficiais (`proposicoesTemas-{ano}.csv`) e PLs do Senado pela API |
| Pré-processamento | Minúsculas, sem acento, sem números, sem palavras vazias |
| Divisão **temporal** | Treino nos 5 anos anteriores, validação em `ano − 2` e teste em `ano − 1`. A divisão aleatória vazaria o vocabulário de leis futuras para o treino. |
| Modelos | **M1:** palavras-chave (baseline) · **M2:** TF-IDF + Regressão Logística one-vs-rest |
| Ajuste | Grade de `C` e de **limiar de decisão** escolhida pelo F1 micro na validação |
| Aplicação | PL da Câmara já indexado mantém o **tema oficial**. Os demais, e todos os do Senado, recebem o tema previsto, com as probabilidades guardadas em `jsonb`. |

Decisões de engenharia:
- **Linhagem do rótulo:** a coluna `origem` (`oficial` | `modelo`) e a versão do `modelo` ficam em cada linha de `pl_temas`. O painel sabe o que é dado oficial e o que é inferência.
- **Monitoramento do modelo:** cada execução grava uma linha em `classificacao_avaliacao` com parâmetros, métricas gerais e F1 **por tema** (M1 vs. M2). Se o modelo piorar com dados novos, o histórico mostra.
- **Temas com menos de 80 exemplos no treino ficam de fora:** é melhor não prever do que prever com ruído.
- **Ordem dos jobs:** a classificação roda às 7h, depois da carga de situação das 6h.

<!-- TODO: adicionar aqui o resultado da última execução (consulta abaixo) -->
<!-- select metricas, por_tema from classificacao_avaliacao order by executado_em desc limit 1; -->

### Modelo de dados

| Tabela / view | Grão | Escrita por |
|---|---|---|
| `camara_pl_situacao` | PL da Câmara | job de situação |
| `pl_temas` | (casa, PL) | job de classificação |
| `pl_temas_contagem` (view) | casa × ano × tema × origem | conta o PL em **todos** os seus temas, não só no principal |
| `classificacao_avaliacao` | execução do job | job de classificação |
| `api_cache` | chave de requisição | API routes do Next.js (TTL) |

Todas as tabelas têm **RLS ligado** e são acessadas só pelo *service role* (jobs e servidor do Next.js), nunca pelo navegador.

---

## O painel

| Tela | Descrição |
|---|---|
| **Dashboard** | KPIs do ano, gráficos de situação, tendência e tema, últimas proposições |
| **Proposições Câmara / Senado** | Lista paginada por tipo (PL, PEC, MPV…) com filtros de tema, partido, UF e situação |
| **Por tema** | PLs por tema e ano, com exportação em CSV |
| **Busca avançada** | Filtros combinados, com histórico para usuários logados |
| **Detalhes** | Tramitações, autores, relatores e votações num painel lateral |
| **Monitoramento** | Acompanhamento por palavras-chave |
| **Agenda** | Próximos eventos e votações das comissões |

As chamadas às APIs nunca saem direto do navegador: passam pelas API routes do Next.js, que resolvem CORS e usam o cache em Postgres (30 min para listagens, 60 min para detalhes).

## Stack

| Camada | Tecnologia |
|---|---|
| Jobs de dados | Python 3.12, scikit-learn, numpy (o resto é biblioteca padrão) |
| Orquestração | GitHub Actions (cron + disparo manual) |
| Banco | Supabase Postgres |
| App | Next.js 16 (App Router), React 19, TypeScript, Tailwind v4, Recharts |
| Hospedagem | Vercel |

---

## Como rodar

### App

```bash
git clone https://github.com/maricoxta/legislativo-dashboard
cd legislativo-dashboard
npm install
npm run dev        # http://localhost:3000
```

Crie um `.env.local` na raiz:

```env
SUPABASE_URL=https://xxxx.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJ...
SUPABASE_SERVICE_ROLE_KEY=eyJ...
NEXT_PUBLIC_APP_URL=http://localhost:3000
```

> Sem Supabase o app abre normalmente; só os indicadores por situação e por tema ficam vazios.

### Banco e jobs

1. No SQL Editor do Supabase, crie a tabela de cache e rode as migrações de `supabase/migrations/` em ordem:
   ```sql
   create table api_cache (
     cache_key  text primary key,
     data       jsonb not null,
     expires_at timestamptz not null,
     created_at timestamptz default now()
   );
   ```
2. Em GitHub → Settings → Secrets and variables → Actions, crie `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`.
3. Na aba Actions, rode **"Situação dos PLs da Câmara"** e depois **"Classificação temática"** uma vez. A partir daí, eles rodam sozinhos todo dia.

Para rodar um job localmente:

```bash
pip install -r jobs/requirements.txt
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... python jobs/camara_situacao.py 2026
```

### Deploy

Conecte o repositório na Vercel e copie as variáveis do `.env.local`. Cada push na `main` publica uma nova versão.

> **Windows + OneDrive:** o build vai para `%TEMP%\legislativo-next-build` para evitar bloqueio de arquivo (ver `next.config.ts`).

---

## Limitações e próximos passos

- [ ] Testes automatizados para os jobs (parsing do CSV e contrato de colunas) rodando em CI
- [ ] Alerta quando o F1 da execução cair em relação à anterior
- [ ] Situação dos PLs do Senado no mesmo formato da Câmara

## Fontes

- [Dados Abertos da Câmara](https://dadosabertos.camara.leg.br) (API v2 e arquivos anuais)
- [Dados Abertos do Senado](https://legis.senado.leg.br/dadosabertos)

Licença MIT. Veja [LICENSE](LICENSE).
