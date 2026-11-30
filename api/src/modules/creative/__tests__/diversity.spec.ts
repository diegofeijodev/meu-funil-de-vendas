import { COMPOSICOES_SEM_TITULO, angleOffsetFor, ANGULOS_EDITORIAIS, ANGULOS, AMBIENTES, COMPOSICOES, PECAS, Concept, MEMORY, conceptPrompt, memoryFromBriefs, mostSimilar, pickConcept, similarity, SCENE_SIMILARITY_MAX } from '../diversity';

const same = (a: Concept, b: Concept) => a.peca === b.peca || a.angulo === b.angulo || a.composicao === b.composicao || a.ambiente === b.ambiente;

describe('pickConcept — rodízio pelo menos usado', () => {
  it('a sequência nunca repete nenhum eixo com o anterior e percorre todas as opções antes de repetir', () => {
    const hist: Concept[] = [];
    for (let i = 0; i < 12; i++) {
      const c = pickConcept(hist, `post-${i}`);
      if (hist[0]) expect(same(c, hist[0])).toBe(false);
      hist.unshift(c);
    }
    expect(new Set(hist.map((c) => c.peca)).size).toBe(PECAS.length);
    expect(new Set(hist.map((c) => c.angulo)).size).toBe(ANGULOS.length);
    expect(new Set(hist.map((c) => c.composicao)).size).toBe(COMPOSICOES.length);
    expect(new Set(hist.map((c) => c.ambiente)).size).toBe(AMBIENTES.length);
  });

  it('é estável para a mesma semente e histórico', () => {
    expect(pickConcept([], 'x')).toEqual(pickConcept([], 'x'));
  });

  it('sem pedir, não mexe no layout do texto (cta_rodape esconderia a manchete)', () => {
    expect(pickConcept([], 'x').layout).toBeUndefined();
  });
});

describe('semelhança', () => {
  it('cenas iguais passam do limite; cenas diferentes do mesmo prato ficam abaixo', () => {
    const a = 'Mesa de almoço com prato de strogonoff de frango, arroz e batata palha, luz quente, close macro, centralizado';
    expect(similarity(a, a)).toBe(1);
    const b = 'Duas pessoas rindo numa varanda ensolarada enquanto dividem um espeto de carne na brasa, plano aberto';
    expect(similarity(a, b)).toBeLessThan(SCENE_SIMILARITY_MAX);
    expect(mostSimilar(a, [b, a])!.score).toBe(1);
  });
});

describe('memória e prompt', () => {
  it('lê conceito gravado e a cena de posts antigos; respeita a janela', () => {
    const briefs = Array.from({ length: MEMORY + 5 }, (_, i) => ({ concept: { peca: `p${i}` }, art_direction: { scene: `cena ${i}` } }));
    const m = memoryFromBriefs([...briefs, {}]);
    expect(m.concepts).toHaveLength(MEMORY);
    expect(m.scenes).toHaveLength(MEMORY);
    expect(memoryFromBriefs([{ art_direction: { scene: 'só cena antiga' } }])).toEqual({ concepts: [], scenes: ['só cena antiga'] });
  });

  it('o prompt traz o conceito como obrigatório e as cenas recentes como proibidas', () => {
    const c = pickConcept([], 'y');
    const t = conceptPrompt(c, ['cena recente A']);
    expect(t).toContain('CONCEITO OBRIGATÓRIO');
    expect(t).toContain(c.peca);
    expect(t).toContain('NÃO repita');
    expect(t).toContain('cena recente A');
  });
});

describe('angleOffsetFor — deslocamento da sequência de ângulos', () => {
  it('é estável para a mesma programação, fica dentro da lista e muda de uma programação para outra', () => {
    expect(angleOffsetFor('run-a')).toBe(angleOffsetFor('run-a'));
    const offsets = Array.from({ length: 30 }, (_, i) => angleOffsetFor(`run-${i}`));
    expect(offsets.every((o) => Number.isInteger(o) && o >= 0 && o < ANGULOS_EDITORIAIS.length)).toBe(true);
    expect(new Set(offsets).size).toBeGreaterThan(3);
  });
});

describe('pickConcept com título no topo', () => {
  it('nunca sorteia composição que sangra as bordas e esconde o assunto sob o título', () => {
    for (let i = 0; i < 40; i++) {
      expect(COMPOSICOES_SEM_TITULO).not.toContain(pickConcept([], `p${i}`, { forTitle: true }).composicao);
    }
  });
});
