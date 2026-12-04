export function readCaptionCsv(source) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  const csv = source.replace(/^\uFEFF/, "");
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (quoted) {
      if (char === '"' && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && !field) {
      quoted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\r" || char === "\n") {
      records.push([...record, field]);
      record = [];
      field = "";
      if (char === "\r" && csv[i + 1] === "\n") i++;
    } else field += char;
  }
  if (quoted) throw new Error("CSV에 닫히지 않은 따옴표가 있습니다.");
  if (record.length || field) records.push([...record, field]);

  const header = records.shift() ?? [];
  const [meeting, title, time, state, text] = ["회의 번호", "회의명", "갱신 시각(KST)", "자막 상태", "자막"]
    .map(name => header.indexOf(name));
  if ([meeting, title, time, state, text].includes(-1)) {
    throw new Error("의회자막에서 내보낸 CSV를 선택하세요.");
  }
  const groups = new Map();
  for (const record of records) {
    if (record.every(field => !field.trim())) continue;
    const received_at = record[time]?.replace(" ", "T") + "+09:00";
    const id = record[meeting]?.trim();
    if (!id || !record[text]?.trim() || !Number.isFinite(Date.parse(received_at))) {
      throw new Error("CSV에 회의 번호, 자막 또는 갱신 시각이 올바르지 않은 행이 있습니다.");
    }
    if (!groups.has(id)) groups.set(id, {title: record[title] || id, rows: []});
    const {rows} = groups.get(id);
    rows.push({id: rows.length + 1, revision: rows.length + 1, received_at,
      message: record[text], completed: record[state] === "갱신 중" ? 0 : 1});
  }
  if (!groups.size) throw new Error("CSV에 읽을 자막이 없습니다.");
  return groups;
}

const ignored = new Set("여기 저기 그건 이건 그거 이번 저희 말씀 위원님 답변 질문 어떻게 그렇습니까 하십니까 있습니까 합니까 했습니까 계획 현황 관련 대한 그냥 지금 그러면 하는 됩니다 자료 그리고 그래서".split(" "));
const words = text => [...new Set((text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])
  .map(word => word.replace(/(?:입니다|에서는|으로는|에게|에서|으로|까지|부터|은|는|이|가|을|를|의|에|도|과|와)$/u, ""))
  .filter(word => word.length >= 2 && !ignored.has(word)))];
const compact = text => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export function indexQuestions(questions) {
  return questions.map(question => ({
    ...question, titleIndex: compact(question.title),
    pageIndex: question.pages.map(compact),
  }));
}

export function findQuestions(index, terms, {caption = false, locations = []} = {}) {
  if (!terms.length) return [];
  const weight = term => !caption ? 1 : /^\d/u.test(term) ? 0.5 : 1;
  const requireTopic = locations.length && terms.some(term => !locations.includes(term));
  const candidates = index.map(question => {
    const titleHits = terms.filter(term => question.titleIndex.includes(compact(term)));
    const locationHits = locations.filter(term => compact(question.category ?? "").includes(compact(term)));
    const pages = question.pageIndex.map((page, i) => ({
      i, hits: terms.filter(term => page.includes(compact(term))),
    })).map(page => {
      const matched = [...new Set([...titleHits, ...page.hits, ...locationHits])];
      return {
        ...page, coverage: matched.filter(term => weight(term) === 1).length,
        matchesLocationAndTopic: matched.some(term => locations.includes(term)) &&
          matched.some(term => !locations.includes(term)),
        score: page.hits.reduce((sum, term) => sum + weight(term), 0),
      };
    }).filter(page => !requireTopic || page.matchesLocationAndTopic)
      .sort((a, b) => (caption ? b.coverage - a.coverage : 0) || b.score - a.score);
    const best = pages[0];
    const score = titleHits.reduce((sum, term) => sum + 4 * weight(term), 0) + (best?.score ?? 0);
    const coverage = best?.coverage ?? (requireTopic ? 0 : titleHits.length);
    return {question, best, score, coverage, locationRank: locationHits.length};
  }).filter(result => caption ? result.coverage > 0 : result.score >= 2);
  const minimum = caption && candidates.some(result => result.coverage >= 2) ? 2 : 0;
  return candidates.filter(result => result.coverage >= minimum)
    .sort((a, b) => (caption ? b.coverage - a.coverage || b.locationRank - a.locationRank : 0) || b.score - a.score)
    .slice(0, 5);
}

const captionFiller = new Set((
  "아까 방금 앞서 먼저 이어서 말씀 발언 질문 답변 겁니다 본다면 한다면 여러 여쭤 " +
  "저도 제가 저는 우리가 우리 이거 그것 저희 여기처럼 그렇게 이렇게 부분 대목 내용 " +
  "이유 이유가 있을까요 있나요 겁니까 건가요 건지 사실 일단 이제 보니까 혹시 좀 " +
  "처럼 같은 같이 것으로 것처럼 만약 상당히 다시 감사합니다 고맙습니다 활동 편성 기간 운영 " +
  "아닌가요 아니에요 그렇죠 그랬죠 되는 안에 들어가는 나오는 들어가고 받는 이런 저런 모든 " +
  "내년 올해 예정 일정 확인 생각 사항 상황 정도 경우 계산 반영 개관 구입 구매 지원 예산 " +
  "얼마 어떤 구체적 항목인지 바랍니다 주시기 해당 위원 의원 질의 교육장 하겠습니다 " +
  "바꾸고 교체하겠다 개선사업 신규 배경"
).split(" "));
const captionSpeech = /^(?:말씀|발언|질문|질의|답변)(?:드리|하시|하셨|하신|드렸|했|하겠|하도록)|^(?:있|없|되|됐|하셨|했)(?:을까요|나요|는데|도록|습니다|습니까|거든요|을지)$|(?:했어야|했어야죠|해줘야|해야죠|입니다만|습니까|더라고요|거든요|겠어요|주시고요|주세요|주시겠습니까)$|^편성(?:됐|되|했|하)/u;
const captionRoles = /^(?:위원|의원|위원장|의장|교육감|교육장|국장|과장|팀장|담당자)님(?:께서|께서는|께|처럼|이|은|도|이랑|과)?$/u;
const captionCost = /(?:비용|금액|단가|원가|총액|예산액|경비|사업비|교육비|지원비|운영비|관리비|구축비|시설비|인건비|설치비|환경비|구입비|임차료|사용료|수수료|보험료|지원금|보조금|부담금)$|^[억천백십만]+원?$/u;
const captionItem = /^(?:늘봄|방과후|기초학력|교과서|도서관|유치원|어린이집|네트워크|통신망|유선망|무선망)$|^[\p{L}\p{N}]+(?:센터|학교|학급|교육청|지원청|위원회|협의회|도서관|체육관|복지관|수련원|교육원|지원단|사업|프로그램|시설|제도|교육|과정|전형|수업|교실|평가|연수|복지|버스|클리닉|코치|코칭|서포터즈|통신망|유선망|무선망|케이블|스위치|장비)$/u;
const captionCompound = /^(?:센터|학급|클리닉|코치|코칭|서포터즈|케이블|스위치)$/u;
const captionProjectSuffix = /^(?:개선(?:사업)?|사업)$/u;
const captionEnding = /(?:이라든지|라든지|이라는|라는|이라고|라고|이네요|이군요|인데요|인가요|이거든요|이에요|예요|입니다|인데|하고|이고|이랑|로는)$/u;
const captionRegion = /^(충청북도|충북|청주|충주|제천|보은|옥천|영동|증평|진천|괴산|음성|단양)(교육지원청|교육청|교육[장감](?:님(?:께서|께서는|께|이|은|도)?|께서|께)?|시|군|지역)?$/u;

export function isCaptionLocation(word) {
  return captionRegion.test(word) || /^.+(?:초등학교|중학교|고등학교|특수학교|대학교|교육지원청|교육청)$/u.test(word);
}

export function captionSearchPasses(terms, locations) {
  const passes = [{terms, locations}];
  const shortLocations = locations.map(term => term.replace(/^(.{2,})(초|중|고)(?:등)?학교$/u, "$1$2"));
  const cores = terms.map(term => {
    if (locations.includes(term)) return shortLocations[locations.indexOf(term)];
    const core = term.replace(/(?:센터|사업|프로그램)$/u, "");
    return core.length >= 4 ? core : term;
  });
  if (cores.some((term, index) => term !== terms[index])) {
    passes.push({terms: [...new Set(cores)], locations: shortLocations});
  }
  // Short fragments are only useful when the document must also match a location.
  if (locations.length) {
    const fragments = cores.map((core, index) =>
      locations.includes(terms[index]) || core === terms[index] ? core :
        core.slice(-Math.max(3, Math.ceil(core.length / 2))));
    if (fragments.some((term, index) => term !== cores[index])) {
      passes.push({terms: [...new Set(fragments)], locations: shortLocations});
    }
  }
  return passes;
}

const genericCaptionTerm = /^(?:사업|지원|구축|시스템|운영|추진|예산|편성|신규사업|관련|계획|.+(?:국|과|부|팀|실))$/u;

export function captionProjectPasses(project) {
  const words = project.split(/\s+/u).map(compact).filter(Boolean);
  const core = words.filter(word => !genericCaptionTerm.test(word));
  const phrase = core.join("");
  return [...new Set([phrase, ...core.filter(word => word.length >= 3)])]
    .filter(term => term.length >= 3).map(term => ({terms: [term], locations: []}));
}

export function captionMatchRank(title, hits, pass, project) {
  const heading = compact(title);
  const projectName = compact(project ?? "").replace(/사업$/u, "");
  if (projectName.length >= 4 && heading.includes(projectName)) return 100;
  const topics = [...new Set(pass.terms.filter(term => !pass.locations.includes(term)).map(compact))]
    .filter(term => term.length >= 2 && !genericCaptionTerm.test(term));
  const independent = topics.filter(term => !topics.some(other => other !== term && other.includes(term)));
  const matched = hits.map(compact);
  const titleHits = independent.filter(term => heading.includes(term));
  const bodyHits = independent.filter(term => !heading.includes(term) && matched.includes(term));
  return titleHits.length * 8 + bodyHits.length * 2 +
    Math.min(5, Math.max(0, ...titleHits.map(term => term.length)) / 2);
}

function captionWord(raw) {
  if (/^\d/u.test(raw) || captionRoles.test(raw) || captionSpeech.test(raw) || captionFiller.has(raw)) return "";
  const stem = raw.replace(captionEnding, "");
  const region = captionRegion.exec(stem) ?? captionRegion.exec(words(stem)[0] ?? "");
  if (region) return region[2] === "교육지원청" || region[2] === "교육청" ? region[0] : region[1];
  const word = captionItem.test(stem) || captionCost.test(stem) ? stem : words(stem)[0];
  return word && !captionFiller.has(word) && !captionCost.test(word) ? word : "";
}

function captionKeywords(text) {
  const tokens = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const keywords = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (/^[가-힣]{2,4}입니다$/u.test(raw) && /교육[장감](?:님)?$/u.test(tokens[i - 1] ?? "")) continue;
    let word = captionWord(raw);
    if (!word) continue;
    if (raw.length <= 4 && captionRoles.test(tokens[i + 1] ?? "") && !isCaptionLocation(word)) continue;
    if (!isCaptionLocation(word) && /[가-힣]/u.test(word) && !captionCompound.test(word)) {
      const project = captionItem.test(word);
      while (i + 1 < tokens.length) {
        const suffix = words(tokens[i + 1])[0] ?? "";
        if (!captionCompound.test(suffix) && !(project && captionProjectSuffix.test(suffix))) break;
        word += suffix;
        i++;
      }
    }
    keywords.push(word);
  }
  return [...new Set(keywords)];
}

function captionItems(keywords) {
  const locations = keywords.filter(isCaptionLocation);
  const topics = keywords.filter(word => !isCaptionLocation(word));
  const named = topics.filter(word => captionItem.test(word));
  const specific = named.filter(word => !named.some(other => other !== word && other.includes(word)));
  if (!locations.length) return specific.slice(0, 3);
  const content = specific.length ? specific : topics;
  return [...locations.slice(0, content.length >= 2 ? 1 : 2), ...content].slice(0, 3);
}

export function captionProjectName(text) {
  const scoped = text.normalize("NFKC").split(/(?:^|\s)소관\s+/u).at(-1);
  const match = scoped.match(/^[\s「『“"]*([\p{L}\p{N}][\p{L}\p{N}·+\-]*(?:[ \t]+[\p{L}\p{N}][\p{L}\p{N}·+\-]*){0,9}?[ \t]+사업)(?=$|[\s」』”".,?!]|에서는|에서|으로|에|은|는|이|가|을|를|의|도)/u);
  if (scoped === text.normalize("NFKC") || !match) return "";
  return match[1].replace(/\s+/gu, " ");
}

export function captionTerms(rows, selectedId) {
  const index = rows.findIndex(row => row.id === selectedId);
  if (index < 0) return [];
  const selected = rows[index];
  const primary = captionKeywords(selected.message);
  const items = captionItems(primary);
  if (items.length) return items;
  if (primary.length >= 2) return primary.slice(0, 2);
  const previous = rows[index - 1];
  const recent = previous && Math.abs(Date.parse(selected.received_at) - Date.parse(previous.received_at)) <= 30000;
  const context = recent ? captionKeywords(previous.message) : [];
  const contextItems = captionItems(context);
  return [...new Set([...primary, ...(contextItems.length ? contextItems : context)])].slice(0, 2);
}

export function morphologyCaptionTerms(rows, keywords) {
  const clean = word => !captionFiller.has(word) && !ignored.has(word) &&
    !captionCost.test(word) && !captionRoles.test(word);
  const rowTerms = rows.map((row, index) => {
    const explicitLocations = captionKeywords(row.message).filter(isCaptionLocation);
    const candidates = keywords[index] ?? [];
    const locations = [...new Set([...explicitLocations, ...candidates.filter(isCaptionLocation)])];
    const topics = candidates.filter(word => !isCaptionLocation(word)).map(word => {
      const prefix = locations.find(location => word.startsWith(location));
      return prefix ? word.slice(prefix.length) : word;
    }).filter(word => word.length >= 2 && clean(word));
    return {locations, topics};
  });
  const primary = rowTerms[0];
  const relevant = primary.topics.length ? primary : rowTerms.find(row => row.topics.length) ?? primary;
  const locations = primary.locations.length ? primary.locations : relevant.locations;
  const terms = locations.slice(0, 1);
  for (const topic of relevant.topics) {
    if (!terms.some(word => word.includes(topic) || topic.includes(word))) terms.push(topic);
    if (terms.length >= 3) break;
  }
  return terms.some(word => !locations.includes(word)) ? terms : [];
}

export {words as searchWords};

export function pageReference(text, { fromSearch = false } = {}) {
  const normalized = text.normalize("NFKC");
  if (fromSearch) {
    const direct = normalized.trim().match(/^(PDF\s*)?(\d{1,5}|\d{1,2}(?:,\d{3})+)\s*(?:쪽|페이지)?$/iu);
    if (direct && Number(direct[2].replaceAll(",", ""))) {
      return {printed: Number(direct[2].replaceAll(",", "")), kind: null, physical: Boolean(direct[1])};
    }
  }
  const match = normalized.match(/(?:^|[^\d,])(\d{1,5}|\d{1,2}(?:,\d{3})+)\s*(?:쪽|페이지)/u);
  const printed = Number(match?.[1].replaceAll(",", ""));
  if (!printed) return null;
  const kind = /(?:예산\s*(?:안\s*)?)?설명\s*자료/u.test(normalized) ? "budget" :
    /수감\s*자료|감사\s*자료/u.test(normalized) ? "receipt" :
      /예상\s*질의/u.test(normalized) ? "questions" :
        /예산\s*안/u.test(normalized) ? "bill" : null;
  return {printed, kind};
}

export function locatePrintedPage(book, printed) {
  if (book.printedPages) {
    return Object.entries(book.printedPages)
      .filter(([, label]) => Number(label) === printed)
      .map(([page]) => Number(page));
  }
  // Books saved before per-page labels were recorded may have a full printed range.
  return [...new Set(book.questions.flatMap(question => {
    const range = String(question.printedPage).match(/^(\d+)(?:\s*[~–-]\s*(\d+))?$/);
    if (!range) return [];
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    if (printed === first) return [question.page];
    if (printed > first && printed <= last && last - first + 1 === question.pages.length) {
      return [question.page + printed - first];
    }
    return [];
  }))];
}

export function containingPageRange(book, page) {
  let range = null;
  const ranges = book.sections ?? book.questions.map(question => ({
    start: question.page,
    end: question.page + Math.max(0, question.pages.length - 1),
  }));
  for (const {start, end} of ranges) {
    if (start <= page && page <= end && (!range || start > range.start)) {
      range = {start, end};
    }
  }
  return range ?? {start: page, end: page};
}

export function budgetReferences(text) {
  const references = {bill: [], budget: []};
  const pattern = /(예\s*산\s*안\s*설\s*명\s*자\s*료|설\s*명\s*자\s*료|예\s*산\s*안)\s*(?:쪽\s*번\s*호|페\s*이\s*지)?\s*[:：]?\s*(\d[\d,]{0,6})(?:\s*[~～–—-]\s*(\d[\d,]{0,6}))?(?![\d,]|\s*년)/gu;
  for (const [, label, first, last] of text.normalize("NFKC").matchAll(pattern)) {
    const start = Number(first.replaceAll(",", ""));
    const end = Number((last ?? first).replaceAll(",", ""));
    if (start > 0 && end >= start) references[label.includes("설") ? "budget" : "bill"].push({start, end});
  }
  return references;
}

const cachedSections = new WeakMap();

function sections(book) {
  if (cachedSections.has(book)) return cachedSections.get(book);
  const items = book.sections ? book.sections.map(section => ({
    ...section,
    labels: Array.from({length: section.end - section.start + 1}, (_, offset) =>
      book.printedPages?.[section.start + offset]).filter(Boolean),
    span: section.span ? {start: section.span, end: section.span} : null,
    references: {budget: [], bill: [], ...section.references},
  })) : book.questions.map(question => {
    const start = question.page;
    const end = start + question.pages.length - 1;
    const labels = [];
    for (let page = start; page <= end; page++) {
      if (book.printedPages?.[page]) labels.push(Number(book.printedPages[page]));
    }
    const span = String(question.printedPage).match(/^(\d+)(?:\s*[~–-]\s*(\d+))?$/);
    return {start, end, title: question.title, labels, span: span && {
      start: Number(span[1]), end: Number(span[2] ?? span[1]),
    }, references: budgetReferences(question.pages.join(" "))};
  });
  cachedSections.set(book, items);
  return items;
}

export function budgetReferenceIndex(book) {
  return sections(book).flatMap(section => {
    const labels = section.labels.map(Number).filter(value => Number.isSafeInteger(value) && value > 0);
    if (section.span) labels.push(section.span.start, section.span.end);
    return labels.length ? [[Math.min(...labels), Math.max(...labels), section.start, section.end]] : [];
  });
}

const intersects = (a, b) => a.start <= b.end && b.start <= a.end;
const containsLabel = (section, ref) => section.labels.some(label => label >= ref.start && label <= ref.end) ||
  Boolean(section.span && intersects(section.span, ref));

export function relatedBudgetPages(books, current) {
  const explanation = books.get("budget");
  if (!explanation || !["budget", "questions", "bill"].includes(current.book.kind)) return [];
  const expected = books.get("questions");
  const bill = books.get("bill");
  const expectedSections = expected ? sections(expected) : [];
  const overlapping = expectedSections.filter(section => intersects(section, current));
  const currentSection = current.book.kind === "questions" ?
    (overlapping.find(section => current.title && current.title === section.title) ??
      (overlapping.length === 1 ? overlapping[0] : null)) : null;
  const billLabels = current.book.kind === "bill" ? Object.entries(current.book.printedPages ?? {})
    .filter(([page]) => Number(page) >= current.start && Number(page) <= current.end)
    .map(([, label]) => Number(label)) : [];
  const anchors = sections(explanation).filter(section => {
    if (current.book.kind === "budget") return intersects(section, current);
    if (currentSection) {
      return currentSection.references.budget.some(ref => containsLabel(section, ref)) ||
        (!currentSection.references.budget.length && currentSection.references.bill.some(ref =>
          section.references.bill.some(budgetRef => intersects(budgetRef, ref))));
    }
    return section.references.bill.some(ref => billLabels.some(label => ref.start <= label && label <= ref.end));
  });
  const links = anchors.map(section => ({...section, book: explanation}));
  for (const section of anchors) {
    if (bill) {
      for (const ref of section.references.bill) {
        const starts = locatePrintedPage(bill, ref.start);
        const ends = locatePrintedPage(bill, ref.end);
        if (starts.length === 1 && ends.length === 1 && ends[0] - starts[0] === ref.end - ref.start) {
          links.push({book: bill, start: starts[0], end: ends[0]});
        }
      }
    }
    for (const item of expectedSections) {
      const matches = item.references.budget.some(ref => containsLabel(section, ref)) ||
        (!item.references.budget.length && item.references.bill.some(ref =>
          section.references.bill.some(budgetRef => intersects(budgetRef, ref))));
      if (matches) links.push({...item, book: expected});
    }
  }
  return links;
}
