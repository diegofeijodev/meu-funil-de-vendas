/**
 * Diversidade dos criativos de uma empresa (25/11/2026: "os de Valinhos estão quase 100% iguais").
 *
 * Quem escolhe o conceito é o CÓDIGO (rodízio pelo menos usado), não a IA: a IA, sozinha, repete o prato centralizado,
 * a mesma mesa escura e a mesma luz. O conceito escolhido entra no prompt do diretor de arte como obrigatório e fica gravado
 * em `creative_brief.concept` do post — essa gravação É a memória dos próximos. Sem coluna nova, sem migração.
 * Funções puras: tudo aqui roda em teste sem IA nem banco.
 */

export type Concept = {
  /** Tipo de peça (o que a imagem é). */
  peca: string;
  /** Ângulo da câmera. */
  angulo: string;
  /** Onde o assunto fica no quadro. */
  composicao: string;
  /** Ambiente e luz (sempre dentro do guia visual da marca). */
  ambiente: string;
  /** Layout do texto sobre a arte (só entre os que já existem). */
  layout?: 'titulo_topo' | 'cta_rodape';
};

export type ConceptAxis = Exclude<keyof Concept, 'layout'>;

export const PECAS = [
  'detalhe em close do produto, textura e vapor à mostra',
  'produto visto de cima, junto de poucos itens que o acompanham',
  'pessoas reais em um momento de encontro, produto à mesa em segundo plano',
  'ambiente do local com profundidade, produto em primeiro plano um pouco desfocado ao fundo do quadro',
  'bastidores: o preparo acontecendo (grelha, chapa, bancada), mão de profissional em ação',
  'produto isolado em superfície limpa, poucos elementos, fundo em cor da paleta da marca',
  'conjunto de itens compartilhados no centro de uma mesa, vistos de um lado',
  'uma pessoa saboreando ou usando o produto, expressão natural',
];

export const ANGULOS = [
  'close macro a 30 graus',
  'visto de cima, 90 graus',
  'três quartos, 45 graus',
  'na altura do olhar, frontal',
  'ligeiramente de baixo para cima',
  'plano aberto, afastado',
];

export const COMPOSICOES = [
  'assunto no terço esquerdo, respiro à direita',
  'assunto no terço direito, respiro à esquerda',
  'assunto centralizado e simétrico',
  'linhas diagonais conduzindo o olhar ao assunto',
  'enquadramento bem fechado, assunto sangrando as bordas',
  'assunto no terço inferior, ambiente ocupando o resto',
];

export const AMBIENTES = [
  'luz natural de janela, ambiente claro e arejado',
  'luz quente de fim de tarde, fundo em tons médios',
  'ambiente noturno aconchegante, luz pontual quente',
  'luz do dia em área aberta ou varanda',
  'fundo liso em cor da paleta, luz suave de estúdio',
  'contraluz suave, brilho e vapor realçados',
];

const LAYOUTS: NonNullable<Concept['layout']>[] = ['titulo_topo', 'cta_rodape'];

const OPTIONS: Record<ConceptAxis, string[]> = { peca: PECAS, angulo: ANGULOS, composicao: COMPOSICOES, ambiente: AMBIENTES };
export const CONCEPT_AXES = Object.keys(OPTIONS) as ConceptAxis[];

/** Janela da memória (últimos N criativos da empresa). */
export const MEMORY = 12;
/** Acima disto a cena nova é "a mesma" de uma recente. Calibrado: cenas distintas de um mesmo prato ficam abaixo de 0,4. */
export const SCENE_SIMILARITY_MAX = 0.45;
/** Pautas (tema + manchete) quase iguais no mesmo lote. */
export const THEME_SIMILARITY_MAX = 0.6;

const hash = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

/**
 * Menos usado primeiro; entre empatados, o usado há mais tempo; em novo empate, desempate estável pela semente (id do post).
 * `history` vem do mais recente para o mais antigo. Com mais opções do que o tamanho da janela, o valor da última peça nunca se repete.
 */
function leastRecent<T extends string>(options: readonly T[], used: (T | undefined)[], seed: string): T {
  const score = (o: T) => {
    const i = used.findIndex((u) => u === o);
    // nunca usado = 0; usado recentemente = pontuação alta (a última peça pesa mais que a décima)
    const count = used.filter((u) => u === o).length;
    return i === -1 ? 0 : count * 100 + (used.length - i);
  };
  return [...options].sort((a, b) => score(a) - score(b) || hash(seed + a) - hash(seed + b))[0]!;
}

/** Composições que brigam com o título aplicado no topo da arte (o título cobriria o assunto). */
export const COMPOSICOES_SEM_TITULO = ['enquadramento bem fechado, assunto sangrando as bordas'];

export function pickConcept(history: Partial<Concept>[], seed: string, opts: { rotateLayout?: boolean; forTitle?: boolean } = {}): Concept {
  const h = history.slice(0, MEMORY);
  const pick = (axis: ConceptAxis) =>
    leastRecent(axis === 'composicao' && opts.forTitle ? COMPOSICOES.filter((c) => !COMPOSICOES_SEM_TITULO.includes(c)) : OPTIONS[axis], h.map((c) => c[axis] as string | undefined), `${seed}:${axis}`);
  // Layout só gira quando pedido: `cta_rodape` mostra só a chamada (sem a manchete), então a produção automática não o usa.
  const layout = opts.rotateLayout ? leastRecent(LAYOUTS, h.map((c) => c.layout), `${seed}:layout`) : undefined;
  return { peca: pick('peca'), angulo: pick('angulo'), composicao: pick('composicao'), ambiente: pick('ambiente'), ...(layout ? { layout } : {}) };
}

const STOP = new Set(['para', 'com', 'uma', 'umas', 'uns', 'que', 'dos', 'das', 'sobre', 'entre', 'como', 'mais', 'seu', 'sua', 'seus', 'suas', 'está', 'esta', 'este', 'essa', 'esse', 'ele', 'ela', 'aos', 'nas', 'nos', 'num', 'numa', 'por', 'pelo', 'pela']);

const tokens = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 3 && !STOP.has(w)),
  );

/** Semelhança 0–1 entre dois textos (Jaccard das palavras de conteúdo, sem acento nem artigos). */
export function similarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export const sceneText = (ad: { subject?: string; scene?: string; composition?: string; camera?: string; lighting?: string }): string =>
  [ad.subject, ad.scene, ad.composition, ad.camera, ad.lighting].filter(Boolean).join(' ');

/** A recente mais parecida (ou null). */
export function mostSimilar(text: string, recent: string[]): { score: number; other: string } | null {
  let best: { score: number; other: string } | null = null;
  for (const r of recent) {
    const score = similarity(text, r);
    if (!best || score > best.score) best = { score, other: r };
  }
  return best;
}

export type Memory = { concepts: Partial<Concept>[]; scenes: string[] };

/** Lê o que os posts anteriores guardaram. Posts antigos (sem `concept`) entram só pela cena da direção de arte. */
export function memoryFromBriefs(briefs: Record<string, any>[]): Memory {
  const concepts: Partial<Concept>[] = [];
  const scenes: string[] = [];
  for (const b of briefs.slice(0, MEMORY)) {
    if (b?.concept && typeof b.concept === 'object') concepts.push(b.concept as Partial<Concept>);
    const ad = b?.art_direction;
    if (ad && typeof ad === 'object') {
      const t = sceneText(ad);
      if (t) scenes.push(t);
    }
  }
  return { concepts, scenes };
}

/** Texto do prompt do diretor de arte: o conceito é obrigatório e as cenas recentes são proibidas. Marca, paleta e fotografia real não mudam. */
export function conceptPrompt(c: Concept, recentScenes: string[], sharedOnly = false): string {
  const recent = recentScenes.slice(0, 6).map((s) => `- ${s.slice(0, 160)}`);
  return [
    sharedOnly
      ? `CONCEITO OBRIGATÓRIO DESTA PEÇA (o mesmo do carrossel; siga): tipo de peça = ${c.peca}; ambiente e luz = ${c.ambiente}. Neste slide varie o ângulo e o enquadramento em relação aos outros slides do carrossel.`
      : `CONCEITO OBRIGATÓRIO DESTA PEÇA (sorteado para variar em relação às últimas da marca; siga): tipo de peça = ${c.peca}; ângulo = ${c.angulo}; composição = ${c.composicao}; ambiente e luz = ${c.ambiente}.`,
    'Mantenha a paleta, o estilo fotográfico realista e o produto do guia da marca; varie o ambiente, o enquadramento e o assunto. Deixe o terço superior do quadro calmo, sem detalhes, para o título aplicado depois.',
    recent.length ? `CENAS DAS ÚLTIMAS PEÇAS DESTA MARCA (NÃO repita assunto, enquadramento nem ambiente):\n${recent.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Ângulos de pauta: cada horário de um lote recebe um diferente (a IA, sem isso, repete o "prato do dia" em todos). */
export const ANGULOS_EDITORIAIS = [
  'um detalhe do produto que quase ninguém repara',
  'uma pergunta direta ao público, ligada a um momento do dia',
  'um bastidor ou um nome de quem faz acontecer',
  'uma ocasião específica (encontro, pausa do trabalho, fim de semana)',
  'um motivo concreto para escolher a marca hoje',
  'uma comparação ou escolha entre duas opções do cardápio/serviço',
  'uma curiosidade ou um passo a passo curto',
];

/** Ângulo do horário `index`; `offset` (ex.: quantos posts a empresa já tem) faz a sequência não recomeçar sempre do mesmo. */
export const editorialAngle = (index: number, offset: number): string => ANGULOS_EDITORIAIS[(index + offset) % ANGULOS_EDITORIAIS.length]!;

/**
 * Deslocamento da sequência de ângulos por programação (hash do id): estável entre os lotes da mesma programação e diferente
 * entre programações. (Contar os posts recentes travava em 40 — o limite da consulta — e toda programação recomeçava igual.)
 */
export const angleOffsetFor = (seed: string): number => hash(seed) % ANGULOS_EDITORIAIS.length;

export const postText = (p: { theme?: unknown; headline?: unknown; hook?: unknown } | null | undefined): string =>
  [p?.theme, p?.headline, p?.hook].filter((x) => typeof x === 'string' && x).join(' ');
