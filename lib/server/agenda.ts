import { CAMARA_API, SENADO_API } from '@/lib/config'
import { EventoCamara } from '@/types/camara'

// Evento da agenda já normalizado: Câmara e Senado no mesmo formato.
export interface EventoAgenda {
  casa: 'camara' | 'senado'
  data: string // AAAA-MM-DD
  hora: string // HH:mm ou ''
  tipo: string
  orgao: string
  descricao: string
  local: string
  url?: string
  finalidade?: string
  observacoes?: string
  requerimentos?: string[] // ex.: "REQ 52/2026 - CDH - Senadora Damares Alves"
  detalhes?: string[] // linhas extras (ex.: "Convidada: Fulana - Ministra ...")
}

const ENTIDADES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ordm: 'º', ordf: 'ª', ndash: '–', mdash: '—', hellip: '…',
}

function decodificaEntidades(t: string) {
  return t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, c: string) => {
    if (c[0] === '#') {
      const n = c[1].toLowerCase() === 'x' ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10)
      return Number.isFinite(n) ? String.fromCodePoint(n) : m
    }
    return ENTIDADES[c.toLowerCase()] ?? m
  })
}

const normaliza = (t: string) => t.toLowerCase().replace(/[\s.;:]+/g, ' ').trim()

// A Câmara manda a descrição do evento como HTML (<p>, <strong>...), e muitas
// vezes repete o tema logo depois do título. Convertemos em texto: um título
// e linhas de detalhe, sem o tema duplicado.
export function descricaoCamara(html: string): { titulo: string; detalhes: string[] } {
  const blocos = html
    .replace(/<\s*(br|\/p|\/div|\/li)\b[^>]*>/gi, '\n')
    .replace(/<\s*(p|div|li)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .split('\n')
    .map(l => decodificaEntidades(l).replace(/\s+/g, ' ').trim())
    .filter(Boolean)

  // Rótulo sozinho ("Convidada:") seguido do conteúdo no parágrafo seguinte.
  const linhas: string[] = []
  for (const b of blocos) {
    const ultima = linhas[linhas.length - 1]
    if (ultima && /:$/.test(ultima) && ultima.length <= 40) linhas[linhas.length - 1] = `${ultima} ${b}`
    else linhas.push(b)
  }

  const tema = (l: string) => l.match(/^tema\s*:\s*(.+)$/i)?.[1]
  let titulo = linhas.shift() ?? ''
  if (tema(titulo)) titulo = tema(titulo)!
  const detalhes = linhas.filter(l => {
    const t = tema(l)
    return !(t && normaliza(t) === normaliza(titulo)) && normaliza(l) !== normaliza(titulo)
  })
  return { titulo, detalhes }
}

const REVALIDATE = { next: { revalidate: 600 } }
const JSON_HEADERS = { headers: { Accept: 'application/json' } }

// A API do Senado (XML convertido) devolve objeto quando há um único item.
function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (!v) return []
  return Array.isArray(v) ? v : [v]
}

const compacta = (d: string) => d.replaceAll('-', '')

async function getJSON(url: string) {
  const res = await fetch(url, { ...JSON_HEADERS, ...REVALIDATE })
  if (!res.ok) throw new Error(`HTTP ${res.status} em ${url}`)
  return res.json()
}

async function agendaCamara(inicio: string, fim: string): Promise<EventoAgenda[]> {
  const d = await getJSON(`${CAMARA_API}/eventos?dataInicio=${inicio}&dataFim=${fim}&itens=100&ordem=ASC&ordenarPor=dataHoraInicio`)
  return asArray<EventoCamara>(d.dados).map(e => {
    const { titulo, detalhes } = descricaoCamara(e.descricao ?? '')
    return {
    casa: 'camara',
    data: (e.dataHoraInicio ?? '').slice(0, 10),
    hora: (e.dataHoraInicio ?? '').slice(11, 16),
    tipo: e.descricaoTipo ?? 'Evento',
    orgao: (e.orgaos ?? []).map(o => o.sigla ?? o.apelido).filter(Boolean).join(', '),
    descricao: titulo,
    detalhes: detalhes.length ? detalhes : undefined,
    local: e.localCamara?.nome ?? '',
    // Página pública do evento; urlRegistro é só o vídeo e costuma vir vazio.
    url: e.id ? `https://www.camara.leg.br/evento-legislativo/${e.id}` : e.urlRegistro,
    } satisfies EventoAgenda
  })
}

interface DocumentoRelacionado {
  doma?: { identificacao?: string; autoria?: string }
}

interface ParteReuniao {
  descricaoTipo?: string
  nome?: string
  // Partes não deliberativas (audiências) trazem o evento com finalidade,
  // observações e os requerimentos que pediram a reunião.
  evento?: {
    finalidade?: string
    observacoes?: string
    domasRelacionados?: DocumentoRelacionado | DocumentoRelacionado[]
  }
}

interface ReuniaoSenado {
  codigo?: string
  titulo?: string
  dataInicio?: string
  local?: string
  situacao?: string
  colegiadoCriador?: { sigla?: string }
  tipo?: { descricao?: string }
  partes?: ParteReuniao | ParteReuniao[]
}

const juntar = (textos: (string | undefined)[], sep: string) =>
  [...new Set(textos.map(t => t?.trim()).filter(Boolean))].join(sep) || undefined

// Reuniões de comissão (inclui audiências públicas). Consultamos semana a semana
// para manter cada resposta pequena.
async function agendaComissoesSenado(inicio: string, fim: string): Promise<EventoAgenda[]> {
  const janelas: [string, string][] = []
  for (let d = new Date(`${inicio}T00:00:00Z`); d <= new Date(`${fim}T00:00:00Z`); d = new Date(d.getTime() + 7 * 864e5)) {
    const ate = new Date(Math.min(d.getTime() + 6 * 864e5, new Date(`${fim}T00:00:00Z`).getTime()))
    janelas.push([d.toISOString().slice(0, 10), ate.toISOString().slice(0, 10)])
  }
  const lotes = await Promise.all(janelas.map(([a, b]) =>
    getJSON(`${SENADO_API}/comissao/agenda/${compacta(a)}/${compacta(b)}.json`)
      .then(j => asArray<ReuniaoSenado>(j?.AgendaReuniao?.reunioes?.reuniao))
      .catch(() => [] as ReuniaoSenado[])
  ))
  return lotes.flat().map(r => {
    const todasPartes = asArray(r.partes)
    const partes = todasPartes.map(p => p.descricaoTipo ?? p.nome).filter(Boolean)
    const eventos = todasPartes.map(p => p.evento).filter(e => e !== undefined)
    const requerimentos = eventos
      .flatMap(e => asArray(e.domasRelacionados))
      .map(d => d.doma && [d.doma.identificacao, d.doma.autoria].filter(Boolean).join(' - '))
      .filter((t): t is string => !!t)
    return {
      casa: 'senado',
      data: (r.dataInicio ?? '').slice(0, 10),
      hora: (r.dataInicio ?? '').slice(11, 16),
      tipo: partes.join(' + ') || r.tipo?.descricao || 'Reunião',
      orgao: r.colegiadoCriador?.sigla ?? '',
      descricao: [r.titulo, r.situacao && r.situacao !== 'Agendada' ? `(${r.situacao})` : ''].filter(Boolean).join(' '),
      local: r.local ?? '',
      url: r.codigo ? `https://legis.senado.leg.br/comissoes/reuniao?reuniao=${r.codigo}` : undefined,
      finalidade: juntar(eventos.map(e => e.finalidade), ' / '),
      observacoes: juntar(eventos.map(e => e.observacoes), ' '),
      requerimentos: requerimentos.length ? [...new Set(requerimentos)] : undefined,
    } satisfies EventoAgenda
  })
}

interface SessaoPlenario {
  Data?: string
  Hora?: string
  TipoSessao?: string
  LocalSessao?: string
  CodigoSessao?: string
  Casa?: string
  SituacaoSessao?: string
}

// Sessões do Plenário (Senado e Congresso), consultadas mês a mês.
async function agendaPlenarioSenado(inicio: string, fim: string): Promise<EventoAgenda[]> {
  const meses = [...new Set([inicio.slice(0, 7), fim.slice(0, 7)])]
  const lotes = await Promise.all(meses.map(m =>
    getJSON(`${SENADO_API}/plenario/agenda/mes/${compacta(m)}01.json`)
      .then(j => asArray<SessaoPlenario>(j?.AgendaPlenario?.Sessoes?.Sessao))
      .catch(() => [] as SessaoPlenario[])
  ))
  return lotes.flat()
    .filter(s => s.Data && s.Data >= inicio && s.Data <= fim)
    .map(s => ({
      casa: 'senado',
      data: s.Data ?? '',
      hora: s.Hora ?? '',
      tipo: 'Sessão Plenária',
      orgao: s.Casa === 'CN' ? 'Congresso' : 'Plenário',
      descricao: [(s.TipoSessao ?? '').trim(), s.SituacaoSessao && s.SituacaoSessao !== 'Agendada' ? `(${s.SituacaoSessao})` : ''].filter(Boolean).join(' '),
      local: s.LocalSessao ?? '',
      url: s.CodigoSessao
        ? `https://www25.senado.leg.br/web/atividade/sessao-plenaria/-/pauta/${s.CodigoSessao}`
        : 'https://www25.senado.leg.br/web/atividade/plenario/agenda',
    }) satisfies EventoAgenda)
}

// Agenda consolidada das duas Casas. Uma fonte fora do ar não derruba as outras.
export async function agendaLegislativa(inicio: string, fim: string): Promise<EventoAgenda[]> {
  const fontes = await Promise.allSettled([
    agendaCamara(inicio, fim),
    agendaComissoesSenado(inicio, fim),
    agendaPlenarioSenado(inicio, fim),
  ])
  return fontes
    .flatMap(f => (f.status === 'fulfilled' ? f.value : []))
    .filter(e => e.data)
    .sort((a, b) => `${a.data} ${a.hora}`.localeCompare(`${b.data} ${b.hora}`))
}
