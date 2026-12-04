import {budgetReferences, searchWords} from "./question-search.mjs";
// Local PDF/TOC routines from 예상질의대시보드/app.js.
const currentDocumentType = 'questions';

let pdfToPrintedMap = {};

// Fast extraction of all pages text and bottom printed page numbers from PDF
async function extractAllPagesText(pdfDoc, detectType = false) {
  const pages = [];
  const maxPages = pdfDoc.numPages;
  pdfToPrintedMap = {};

  for (let p = 1; p <= maxPages; p++) {
    try {
      const page = await pdfDoc.getPage(p);
      const textContent = await page.getTextContent();
      const unscaled = page.getViewport({ scale: 1.0 });
      const pageHeight = unscaled.height;

      // Extract all text items
      const items = textContent.items || [];
      const str = items.map(it => it.str).join(' ');

      // Bottom footer items (y < 80px or bottom 10% of page)
      const footerItems = items.filter(it => {
        const yFromBottom = it.transform[5];
        return yFromBottom < 80 || (pageHeight > 0 && yFromBottom / pageHeight < 0.10);
      });
      const footerRaw = footerItems.map(it => it.str).join(' ').replace(/\u0000/g, '').trim();

      // Detect printed page number from footer
      // Patterns: "- 1 -", "- 65 -", "[ 1 ]", "1", "1 / 45"
      let detectedPrintedPage = null;
      // Some exported PDFs report misplaced footer coordinates but emit it first.
      const dashMatch = footerRaw.match(/[-—–]\s*(\d{1,4})\s*[-—–]/) ||
        str.match(/^\s*[-—–]\s*(\d{1,4})\s*[-—–](?=\s|$)/);
      if (dashMatch) {
        detectedPrintedPage = parseInt(dashMatch[1], 10);
      } else {
        const standaloneMatch = footerRaw.match(/(?:^|\s)(\d{1,4})(?:\s*$|\s*\/\s*\d+)/);
        if (standaloneMatch) {
          detectedPrintedPage = parseInt(standaloneMatch[1], 10);
        }
      }

      pages.push({
        pageNum: p,
        text: str,
        layout: ((detectType || currentDocumentType === 'receipt') && detectedPrintedPage === null) || (/소\s*관\s*부\s*서/.test(str) && /쪽\s*번\s*호/.test(str)) || isGroupedAuditToc(str)
          ? items.filter(it => it.str?.trim()).map(it => ({ text: it.str, x: it.transform[4] / unscaled.width, y: it.transform[5] })) : [],
        footerText: footerRaw,
        printedPage: detectedPrintedPage
      });

      if (detectedPrintedPage !== null && !isNaN(detectedPrintedPage) && detectedPrintedPage > 0) {
        pdfToPrintedMap[p] = detectedPrintedPage;
      }
      if (detectType || currentDocumentType === 'receipt') page.cleanup?.();
    } catch (err) {
      if (currentDocumentType === 'receipt') throw new Error(`PDF ${p}쪽을 읽지 못했습니다. 파일을 다시 확인해주세요.`);
      pages.push({ pageNum: p, text: "", footerText: "", printedPage: null });
    }
    if (p % 25 === 0) {
      const progress = typeof document !== 'undefined' && document.getElementById('ai-loading-desc');
      if (progress) progress.innerText = `PDF 분석 중 · ${p}/${maxPages}쪽`;
      if (typeof setTimeout !== 'undefined') await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  // Smooth interpolation for missing printed pages between known printed pages
  for (let p = 2; p < maxPages; p++) {
    if (!pdfToPrintedMap[p] && pdfToPrintedMap[p - 1] && pdfToPrintedMap[p + 1]) {
      const prev = pdfToPrintedMap[p - 1];
      const next = pdfToPrintedMap[p + 1];
      if (next === prev + 2) {
        const interpolated = prev + 1;
        pdfToPrintedMap[p] = interpolated;
        if (pages[p - 1]) pages[p - 1].printedPage = interpolated;
      }
    }
  }

  return pages;
}

// Automatically detect cover presence and TOC pages
function analyzeDocumentStructure(pageTexts) {
  const detectedTocPages = [];
  let hasCover = false;

  if (pageTexts.length === 0) {
    return { hasCover: false, tocPages: [] };
  }

  // Check Page 1: Is it a cover or does it have TOC / questions directly?
  const p1Text = pageTexts[0]?.text || "";
  const hasTocWordP1 = /목\s*차|차\s*례|질의\s*순서|질의\s*목록/i.test(p1Text);
  const qCountP1 = (p1Text.match(/[?？]|\b문항\s*\d+|\b질의\s*\d+/g) || []).length;

  // If page 1 has TOC words or multiple questions, there is NO separate cover
  if (!hasTocWordP1 && qCountP1 <= 1) {
    hasCover = true;
  }

  for (let i = 0; i < pageTexts.length; i++) {
    const pageObj = pageTexts[i];
    const text = pageObj.text;
    const hasTocTitle = /목\s*차|차\s*례|질의\s*목록|질의\s*순서/i.test(text);
    const qMatches = text.match(/[?？]|\b문항\s*\d+|\b질의\s*\d+/g) || [];

    // Page is considered TOC if it has TOC title OR has >= 3 questions in a single page
    const isAnswerPage = /【\s*답\s*변\s*】|답\s*변\s*내\s*용/.test(text);
    const leaderRows = hasDottedTocRows(text);
    const tocHeader = /^\s*(?:[-–—]\s*\d+\s*[-–—]\s*)?(?:목\s*차|차\s*례)(?:\s|$)/.test(text);
    const followsToc = detectedTocPages.at(-1) === pageObj.pageNum - 1;
    if (isGroupedAuditToc(text) || (!isAnswerPage && (tocHeader || leaderRows ||
        ((i < 6 || followsToc) && (hasTocTitle || qMatches.length >= 3))))) {
      detectedTocPages.push(pageObj.pageNum);
    }
  }

  return {
    hasCover,
    tocPages: detectedTocPages
  };
}

function hasDottedTocRows(text) {
  return /\d+[.)]\s+.{2,250}?(?:[·.]{3,}|…+)\s*\d+/.test(text);
}

function titleKey(text) {
  return String(text || '').replace(/^\s*\(\s*중기\s*\)/, '').replace(/[^가-힣a-zA-Z0-9]/g, '').toLowerCase();
}

function indexBodyStarts(pages, excluded) {
  const starts = [];
  pages.forEach((page, i) => {
    const pageNum = page.pageNum || i + 1;
    if (excluded.has(pageNum)) return;
    const text = page.text.replace(/^\s*[-—–]\s*\d+\s*[-—–]\s*/, '');
    const pattern = /(?:질\s*의\s*요\s*지|(?:^|\s)질의\s+|[【\[]\s*(\d+)\s*[】\]])\s*([^【】]{1,400}?)\s*(?:【\s*답\s*변\s*】|답\s*변\s*내\s*용|\s답변(?=\s))/g;
    const matches = [...text.matchAll(pattern)];
    for (const match of matches) {
      const title = match[2].split('<')[0].replace(/\s+/g, ' ').trim();
      starts.push({ pageNum, number: Number(match[1]) || null, marked: true, title,
        key: titleKey(title), context: titleKey(match[0]) });
    }
    if (!matches.length && text.trim()) starts.push({ pageNum, key: titleKey(text.slice(0, 320)) });
  });
  return starts;
}

function assignQuestionPageRanges(locatedItems, pdfDoc, pdfToPrintedMap, excluded, receipt) {
  for (let i = 0; i < locatedItems.length; i++) {
    const curr = locatedItems[i];
    const next = locatedItems[i + 1];

    if (!curr.startPdfPage || (next && !next.startPdfPage)) {
      curr.endPdfPage = curr.pageCount = null;
      curr.docPage = String(pdfToPrintedMap[curr.startPdfPage] || '');
      curr.physicalPageLabel = curr.startPdfPage ? '끝 쪽 확인 필요' : '위치 확인 필요';
      continue;
    }
    if (next && next.startPdfPage > curr.startPdfPage) {
      curr.endPdfPage = next.startPdfPage - 1;
    } else if (next && next.startPdfPage === curr.startPdfPage) {
      curr.endPdfPage = curr.startPdfPage;
    } else {
      curr.endPdfPage = pdfDoc.numPages;
    }

    for (let p = curr.startPdfPage + 1; p <= curr.endPdfPage; p++) {
      if (excluded.has(p)) { curr.endPdfPage = p - 1; break; }
    }
    if (receipt) while (curr.endPdfPage > curr.startPdfPage && !pdfToPrintedMap[curr.endPdfPage]) curr.endPdfPage--;
    curr.pageCount = Math.max(1, curr.endPdfPage - curr.startPdfPage + 1);

    // Format docPage based on BOTTOM PRINTED PAGE NUMBER as required
    let startPrinted = pdfToPrintedMap[curr.startPdfPage];
    if (!startPrinted) {
      for (let sp = curr.startPdfPage; sp <= curr.endPdfPage; sp++) {
        if (pdfToPrintedMap[sp]) {
          startPrinted = pdfToPrintedMap[sp];
          break;
        }
      }
    }
    if (!startPrinted) startPrinted = null;

    let endPrinted = pdfToPrintedMap[curr.endPdfPage];
    if (!endPrinted) {
      for (let ep = curr.endPdfPage; ep >= curr.startPdfPage; ep--) {
        if (pdfToPrintedMap[ep]) {
          endPrinted = pdfToPrintedMap[ep];
          break;
        }
      }
    }
    if (!endPrinted) endPrinted = startPrinted;

    if (!startPrinted) {
      curr.docPage = '';
    } else if (startPrinted !== endPrinted) {
      curr.docPage = `${startPrinted}~${endPrinted}`;
    } else {
      curr.docPage = `${startPrinted}`;
    }

    curr.physicalPageLabel = (curr.startPdfPage === curr.endPdfPage)
      ? `PDF ${curr.startPdfPage}p`
      : `PDF ${curr.startPdfPage}~${curr.endPdfPage}p`;
  }
}

const tocRowTitle = Symbol('tocRowTitle');
const physicalPage = Symbol('physicalPage');

function locateQuestionsByContent(items, pdfDoc, pageTexts, detectedTocPages = [], receipt = false) {
  const excluded = new Set(detectedTocPages);
  const starts = indexBodyStarts(pageTexts, excluded);
  const printedPages = new Map();
  const labels = { ...pdfToPrintedMap };
  for (const [i, page] of pageTexts.entries()) {
    const num = page.pageNum || i + 1;
    if (page.printedPage) labels[num] = page.printedPage;
    if (!labels[num] || excluded.has(num)) continue;
    if (!printedPages.has(labels[num])) printedPages.set(labels[num], []);
    printedPages.get(labels[num]).push(num);
  }
  const numbered = items.some(item => item.categoryNumber) && pageTexts.some(page =>
    excluded.has(page.pageNum) && isGroupedAuditToc(page.text)) ? starts.filter(start => start.number) : null;
  if (numbered && (numbered.length !== items.length || items.some((item, i) => item.categoryNumber !== numbered[i].number))) {
    throw new Error(`목차 ${items.length}건과 본문의 대괄호 문항 번호가 일치하지 않습니다. 원본을 확인해주세요.`);
  }
  const rows = items.map(({ [tocRowTitle]: display, ...item }, index) => ({
    ...item, id: Number(item.id) || index + 1, title: display || item.title,
    tocPrintedPage: item.docPage || '', startPdfPage: numbered?.[index].pageNum || item.pageOnly || null,
    locationBasis: numbered ? 'number' : item.pageOnly ? 'page' : 'unresolved'
  }));
  const candidates = rows.map(row => {
    const key = titleKey(row.title);
    const eligible = starts.filter(start => start.pageNum > (row.tocPage || 0));
    const exact = eligible.filter(start => start.marked && start.key === key);
    if (key && exact.length) return exact;
    return eligible.filter(start => key && (start.marked ?
      start.key === key || (start.key.length >= 6 && key.endsWith(start.key)) :
      key.length >= 5 && start.key.startsWith(key)));
  });
  const claims = new Map(), used = new Map();
  numbered?.forEach((start, i) => used.set(start, rows[i]));
  for (const list of candidates) for (const start of list) claims.set(start, (claims.get(start) || 0) + 1);
  const assign = (i, start) => {
    rows[i].startPdfPage = start.pageNum;
    rows[i].locationBasis = 'heading';
    used.set(start, rows[i]);
  };
  candidates.forEach((list, i) => {
    if (!rows[i].startPdfPage && list.length === 1 && claims.get(list[0]) === 1) assign(i, list[0]);
  });
  const conflicts = new Set();
  const anchors = rows.filter(row => row.startPdfPage);
  for (const [i, row] of anchors.entries()) {
    for (const later of anchors.slice(i + 1)) {
      if (row.startPdfPage > later.startPdfPage) { conflicts.add(row); conflicts.add(later); }
    }
  }
  for (const row of conflicts) { row.startPdfPage = null; row.locationBasis = 'unresolved'; }
  rows.forEach((row, i) => {
    if (row.startPdfPage || conflicts.has(row)) return;
    const before = rows.slice(0, i).findLastIndex(other => other.startPdfPage);
    const after = rows.findIndex((other, j) => j > i && other.startPdfPage);
    const low = rows[before]?.startPdfPage || 1;
    const high = rows[after]?.startPdfPage || pdfDoc.numPages;
    let list = candidates[i].filter(start => start.pageNum >= low && start.pageNum <= high && !used.has(start));
    const numbered = list.filter(start => start.number === (row.categoryNumber || row.id));
    if (numbered.length) list = numbered;
    const scoped = list.filter(start => [row.team, row.category, row.officer].some(label => label && start.context?.includes(titleKey(label))));
    if (scoped.length) list = scoped;
    const sameTitle = rows.slice(before + 1, after < 0 ? rows.length : after)
      .filter(other => titleKey(other.title) === titleKey(row.title));
    if (sameTitle.length === list.length && list.length && list.every(start => start.key === titleKey(row.title))) {
      assign(i, list[sameTitle.indexOf(row)]); return;
    }
    if (list.length === 1 && (claims.get(list[0]) === 1 || numbered.length || scoped.length)) {
      assign(i, list[0]); return;
    }
    const printed = parseInt(row.tocPrintedPage, 10);
    const hits = (printedPages.get(printed) || []).filter(page => page >= low && page <= high && page > (row.tocPage || 0));
    const repeatedHint = rows.some(other => other !== row && parseInt(other.tocPrintedPage, 10) === printed);
    const headingOnPage = list.find(start => start.pageNum === hits[0]);
    if (hits.length === 1 && (headingOnPage || (!repeatedHint && !candidates[i].length))) {
      row.startPdfPage = hits[0];
      row.locationBasis = 'printed';
      if (headingOnPage) used.set(headingOnPage, row);
    }
  });
  rows.forEach((row, i) => {
    if (!row.appendix || !row.startPdfPage) return;
    const low = Math.max(row.startPdfPage - 4, (rows[i - 1]?.startPdfPage || 0) + 1, 1);
    const keywords = row.title.split(/\s+/).filter(word => word.length >= 2);
    for (let p = row.startPdfPage - 1; p >= low && !excluded.has(p) && !labels[p]; p--) {
      const text = titleKey(pageTexts[p - 1]?.text);
      if (text && !keywords.some(word => text.includes(word) || word.includes(text))) break;
      row.startPdfPage = p;
    }
  });
  assignQuestionPageRanges(rows, pdfDoc, labels, excluded, receipt);
  const review = receipt ? null : reviewQuestionMatches(rows, starts, candidates, used, conflicts);
  return { rows, review };
}

function reviewQuestionMatches(rows, starts, candidates, used, conflicts) {
  const tocRows = rows.filter(row => !row.appendix && !row.pageOnly);
  const bodyHeadings = starts.filter(start => start.marked && start.key);
  const matchedRows = new Set();
  for (const [start, row] of used) {
    if (row.startPdfPage === start.pageNum) matchedRows.add(row);
  }
  const unmatchedHeadings = bodyHeadings.filter(start => {
    const row = used.get(start);
    return row?.startPdfPage !== start.pageNum || row.appendix || row.pageOnly;
  });
  const reportedHeadings = new Set();
  const issues = [];
  if (!tocRows.length) issues.push('목차에서 질의 제목을 추출하지 못했습니다.');
  rows.forEach((row, index) => {
    if (row.appendix || row.pageOnly) return;
    let reason;
    if (conflicts.has(row)) reason = '목차와 본문의 순서가 다릅니다';
    else if (!row.startPdfPage) reason = candidates[index].length > 1
      ? '일치하는 본문 제목 후보가 여러 개입니다' : '대응하는 본문 위치를 확정하지 못했습니다';
    else if (!matchedRows.has(row)) {
      reason = '인쇄 쪽수로 연결했습니다. 본문 제목을 확인해 주세요';
      const headingsOnPage = unmatchedHeadings.filter(start => start.pageNum === row.startPdfPage);
      if (headingsOnPage.length === 1 && tocRows.filter(item => item.startPdfPage === row.startPdfPage).length === 1) {
        const [heading] = headingsOnPage;
        reportedHeadings.add(heading);
        reason = `인쇄 쪽수로 연결했습니다. PDF ${heading.pageNum}쪽 본문 제목: ${heading.title}`;
      }
    }
    else if (row.locationBasis === 'number' && !candidates[index].some(start => used.get(start) === row)) {
      reason = '문항 번호로 연결했습니다. 본문 제목을 확인해 주세요';
    }
    if (reason) {
      const label = row.tocNumber ? `${row.category} ${row.tocNumber}` : row.id;
      issues.push(`목차 ${label}. ${row.title} — ${reason}`);
    }
  });
  for (const start of unmatchedHeadings) {
    if (!reportedHeadings.has(start)) {
      issues.push(`PDF ${start.pageNum}쪽: ${start.title} — 연결된 목차 항목을 확인해 주세요`);
    }
  }
  return { tocCount: tocRows.length, bodyCount: bodyHeadings.length, issues };
}

// High-Precision Table-format TOC Parser (e.g. Financial Statements, 4-column tables: [순번 | 질의 목록 | 페이지 | 비고])
function parseTableToc(pageTexts, structure) {
  const targetPages = (structure.tocPages && structure.tocPages.length > 0)
    ? structure.tocPages
    : [1, 2, 3, 4].filter(p => p <= pageTexts.length);

  // Combine TOC pages text
  let combined = "";
  for (const p of targetPages) {
    const text = pageTexts[p - 1]?.text || "";
    combined += `\n${text}\n`;
  }

  // Pre-clean TOC text: strip null characters, page numbers like "- 2 -", and header notes
  combined = combined
    .replace(/\u0000/g, '')
    .replace(/[-—–]\s*\d+\s*[-—–]/g, ' ')
    .replace(/※\s*\*.*?(?=(?:\b\d{1,3}\s+[*]?\s*[\uAC00-\uD7AF]))/gs, ' ')
    .replace(/순\s*질의\s*목록\s*페이지\s*비고/g, ' ');

  const items = [];

  // Table row regex:
  // [ID] [Title up to ? or ？] [Page number] [Optional category/remarks]
  const rowPattern = /(?:^|\s)(\d{1,3})\s+([^?？\n\r]{3,250}[?？])\s+(\d{1,3})(?:\s+([\uAC00-\uD7AF\s\<\>]+?))?(?=\s+\d{1,3}\s+[^?？\n\r]{3,250}[?？]|\s+(?:자산|부채|수익|비용|법령|용어)\s+|\s*-\s*\d+\s*-|\s*$)/g;

  let m;
  let lastCategory = "재무결산 질의";
  let lastRowEndIndex = 0;

  while ((m = rowPattern.exec(combined)) !== null) {
    lastRowEndIndex = rowPattern.lastIndex;
    const qId = parseInt(m[1], 10);
    const rawTitle = m[2];
    const docPageStr = m[3].trim();

    const remarks = (m[4] || '').trim().replace(/\s+/g, ' ');

    if (remarks && remarks.length >= 2 && !/^\d+$/.test(remarks)) {
      lastCategory = remarks;
    }

    // Clean title: remove leading '*', '○', '-', and normalize whitespaces
    let cleanTitle = rawTitle.trim()
      .replace(/^[*○●■▶\-·\d\.\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim();

    items.push({
      id: qId,
      team: "재정복지과",
      category: lastCategory || "재무결산 질의",
      officer: "",
      title: cleanTitle,
      docPage: docPageStr,

      tocPage: targetPages[0] || 1,
      settle: "",
      explain: "",
      attach: "",
      opinion: ""
    });
  }

  // Also capture annex/appendix sections (자산, 부채, 수익, 비용, 법령, 용어 등) strictly after questions
  if (items.length >= 10) {
    const appendixText = combined.substring(lastRowEndIndex);
    const sectionRegex = /(자산|부채|수익|비용|법령|용어)\s+([^?？\d\r\n]+?)\s+(\d{1,3})(?=\s+(?:자산|부채|수익|비용|법령|용어)\s+|\s*$)/g;
    let secId = Math.max(...items.map(item => item.id)) + 1;
    while ((m = sectionRegex.exec(appendixText)) !== null) {
      const secType = m[1];
      const secName = (m[1] + ' ' + m[2]).trim().replace(/\s+/g, ' ');
      const secDocPageStr = m[3].trim();
      items.push({
        id: secId++,
        team: "재정복지과",
        category: `참고자료 (${secType})`,
        officer: "",
        title: secName,
        docPage: secDocPageStr,
        appendix: true,
        tocPage: targetPages[targetPages.length - 1] || 1,
        settle: "",
        explain: "",
        attach: "",
        opinion: ""
      });
    }
  }

  return items;
}

// Leader-dot TOCs: team headings (◈), optional subject headings (□), then
// "number. title ··· printed page". Keep this layout separate from table parsers.
function parseDottedToc(pageTexts, structure) {
  const items = [];
  let team = '';
  let category = '';
  let nextNumber = 1;
  let startsTeam = false;
  for (const page of pageTexts.filter(p => (structure.tocPages || []).includes(p.pageNum))) {
    const text = (page.text || '').replace(/\u0000/g, '');
    if (!/(?:[·.]{3,}|…+)\s*\d+/.test(text) && !team) continue;
    let rest = text.replace(/^\s*[-—–]\s*\d+\s*[-—–]\s*/, '')
      .replace(/^\s*(?:목\s*차|차\s*례)\s*/, '')
      .replace(/[-—–]\s*\d+\s*[-—–]\s*$/, '').trim();
    // The detector can also select pages with many question marks.
    if (!/^(?:[◈□]|\d{1,3}\.\s)/.test(rest)) continue;
    while (rest) {
      const heading = /^(◈|□)\s*([^◈□]+?)(?=\s+\d{1,3}\.\s|\s*[◈□]|$)/.exec(rest);
      if (heading) {
        if (heading[1] === '◈') {
          team = heading[2].trim();
          category = team;
          startsTeam = true;
        } else {
          category = heading[2].trim();
        }
        rest = rest.slice(heading[0].length).trim();
        continue;
      }
      // Some rows have a printed page number directly after the question mark.
      // Read those first so a leader on the next row cannot absorb them.
      const row = /^(\d{1,3})\.\s+([^?？◈□]+[?？])\s+(\d{1,4})(?=\s+(?:\d{1,3}\.\s|[◈□])|$)/.exec(rest) ||
        /^(\d{1,3})\.\s+([^◈□]+?)\s*(?:[·.]{3,}|…+)\s*(\d{1,4})(?=\s|$)/.exec(rest);
      if (!row || !team || Number(row[3]) < 1) return [];
      const number = Number(row[1]);
      if (number !== nextNumber && !(startsTeam && number === 1)) return [];
      items.push({
        id: items.length + 1, tocNumber: number, team, category, officer: '', title: row[2].trim(),
        docPage: row[3],
        tocPage: page.pageNum, settle: '', explain: '', attach: '', opinion: ''
      });
      nextNumber = number + 1;
      startsTeam = false;
      rest = rest.slice(row[0].length).trim();
    }
  }
  return items.length >= 2 ? items : [];
}

// Built-in intelligent client-side text parser (when AI key is not set or failed)
// Three-column TOCs have no page column: [번호 | 예상질의·답변 | 담당자].
// Parse complete rows so headers and the previous row's officer cannot enter a title.
function parseOfficerToc(pageTexts, structure) {
  const items = [];
  for (const page of pageTexts.filter(p => (structure.tocPages || []).includes(p.pageNum))) {
    const text = (page.text || '').replace(/\u0000/g, '');
    const header = /번\s*호\s+예\s*상\s*질\s*의\s*[·ㆍ․]?\s*답\s*변\s+담\s*당\s*자/.exec(text);
    if (!header) continue;
    const rowsText = text.slice(header.index + header[0].length)
      .replace(/\s*[-—–]\s*\d+\s*[-—–]\s*$/, '').trim();
    const rowPattern = /(?:^|\s)(\d{1,3})\s*([^?？]{3,250}[?？])\s*([가-힣]{2,4})(?=\s+\d{1,3}\s*|\s*$)/g;
    const rows = [...rowsText.matchAll(rowPattern)];
    // Only accept a fully recognized table; leave other layouts to existing parsers.
    if (!rows.length || rowsText.replace(rowPattern, '').trim()) return [];
    for (const row of rows) {
      const id = Number(row[1]);
      if (items.length && id !== items[items.length - 1].id + 1) return [];
      items.push({
        id, title: row[2].replace(/\s+/g, ' ').trim(), officer: row[3],
        team: '', category: '일반', docPage: '', startPdfPage: null,
        tocPage: page.pageNum, settle: '', explain: '', attach: '', opinion: ''
      });
    }
  }
  return items;
}

// Audit TOCs use numbered bullet rows and explicit category/team/page columns.
// A title may contain several questions, or no question mark at all.
function isGroupedAuditToc(text) {
  return /구\s*분\s+순\s+제\s*목\s+구\s*분\s+쪽\s*수/.test(text || '');
}

// Keep the left merged cells separate from title/status/page columns. The body
// bracket sequence is authoritative when TOC page numbers have become stale.
function parseGroupedAuditToc(pageTexts, structure) {
  const items = [];
  const targets = pageTexts.filter(p => (structure.tocPages || []).includes(p.pageNum) && isGroupedAuditToc(p.text));
  if (!targets.length) return [];
  let category = '';
  for (const page of targets) {
    const layout = page.layout || [];
    const numberHeader = layout.find(it => it.text.trim() === '순');
    if (!numberHeader) throw new Error('목차 표의 위치 정보를 읽지 못했습니다. PDF를 다시 열어주세요.');
    const headers = layout.filter(it => Math.abs(it.y - numberHeader.y) < 3).sort((a, b) => a.x - b.x);
    const statusHeader = headers.filter(it => it.text.replace(/\s/g, '') === '구분').at(-1);
    const pageHeader = headers.find(it => it.text.replace(/\s/g, '') === '쪽수');
    const bookHeader = headers.find(it => it.text.replace(/\s/g, '') === '책자');
    if (!statusHeader || !pageHeader) throw new Error('목차 표의 구분·쪽수 열을 확인하지 못했습니다.');
    const rows = layout.filter(it => Math.abs(it.x - numberHeader.x) < 0.02 && /^\d+$/.test(it.text.trim()) && it.y < numberHeader.y - 3)
      .sort((a, b) => b.y - a.y);
    if (!rows.length) throw new Error('목차 표의 문항 번호를 확인하지 못했습니다.');
    const cellText = cells => cells.sort((a, b) => b.y - a.y || a.x - b.x).map(it => it.text).join(' ').replace(/\s+/g, ' ').trim();
    // Status cells are centered: long labels and 의원 names start left of the header.
    const statusLeft = statusHeader.x - 0.04;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], categoryNumber = Number(row.text);
      const top = i ? (rows[i - 1].y + row.y) / 2 : numberHeader.y - 3;
      const bottom = i + 1 < rows.length ? (row.y + rows[i + 1].y) / 2 : row.y - 18;
      if (categoryNumber === 1) {
        let end = i + 1;
        while (end < rows.length && Number(rows[end].text) !== 1) end++;
        const groupBottom = end < rows.length ? (rows[end - 1].y + rows[end].y) / 2 : rows[end - 1].y - 18;
        category = cellText(layout.filter(it => it.x < numberHeader.x - 0.025 && it.y < top && it.y > groupBottom)).replace(/\s/g, '');
      } else if (!items.length || categoryNumber !== items.at(-1).categoryNumber + 1) {
        throw new Error('카테고리별 목차 번호가 연속되지 않습니다. 원본을 확인해주세요.');
      }
      const cells = layout.filter(it => it.y < top && it.y > bottom);
      const title = cellText(cells.filter(it => it.x >= numberHeader.x + 0.03 && it.x < statusLeft)).replace(/^[○●■▶]\s*/, '');
      const officer = cellText(cells.filter(it => it.x >= statusLeft && it.x < pageHeader.x - 0.01));
      const docPage = cellText(cells.filter(it => it.x >= pageHeader.x - 0.01 && it.x < (bookHeader ? bookHeader.x - 0.01 : 1)));
      if (!category || !title) throw new Error('목차의 카테고리 또는 제목을 확인하지 못했습니다.');
      items.push({ id: items.length + 1, categoryNumber, title, category, team: '', officer,
        docPage: /^\d+$/.test(docPage) ? docPage : '', tocPage: page.pageNum,
        settle: '', explain: '', attach: '', opinion: '' });
    }
  }
  return items;
}

function parseAuditToc(pageTexts, structure) {
  const items = [];
  for (const page of pageTexts.filter(p => (structure.tocPages || []).includes(p.pageNum))) {
    const header = /순\s+제\s*목\s+구\s*분\s+팀\s+쪽\s*수/.exec(page.text || '');
    if (!header) return [];
    const rowsText = page.text.slice(header.index + header[0].length).trim();
    const starts = [...rowsText.matchAll(/(?:^|\s)(\d{1,3})\s+○\s*/g)];
    if (!starts.length || rowsText.slice(0, starts[0].index).trim()) return [];
    for (let i = 0; i < starts.length; i++) {
      const id = Number(starts[i][1]);
      if (id !== items.length + 1) return [];
      const row = rowsText.slice(starts[i].index + starts[i][0].length,
        i + 1 < starts.length ? starts[i + 1].index : rowsText.length).trim();
      const columns = /^([\s\S]+?)\s+(?:(?<officer>[가-힣]{2,4}\s+의원)\s+)?(?<category>서면질의|공통\s*요구자료|요구자료|현안|기타|언론)\s+(?<team>[가-힣]+팀)\s+(?<page>\d{1,4})$/.exec(row);
      if (!columns) return [];
      const docPage = columns.groups.page;
      items.push({ id, title: columns[1].replace(/\s+/g, ' ').trim(),
        officer: (columns.groups.officer || '').replace(/\s+/g, ' '),
        category: columns.groups.category.replace(/\s+/g, ' '), team: columns.groups.team,
        docPage,
        tocPage: page.pageNum, settle: '', explain: '', attach: '', opinion: '' });
    }
  }
  return items;
}

function parseExplicitQuestionLayout(pageTexts, structure) {
  const groupedItems = parseGroupedAuditToc(pageTexts, structure);
  if (groupedItems.length) return groupedItems;
  const auditItems = parseAuditToc(pageTexts, structure);
  if (auditItems.length) return auditItems;
  const officerItems = parseOfficerToc(pageTexts, structure);
  if (officerItems.length) return officerItems;
  return parseDottedToc(pageTexts, structure);
}

function parseQuestionsHeuristic(pageTexts, structure) {
  return parseQuestionToc(pageTexts, structure).items;
}

function parseQuestionToc(pageTexts, structure) {
  const explicitItems = parseExplicitQuestionLayout(pageTexts, structure);
  if (explicitItems.length) return { items: explicitItems, missingIds: [] };

  const targetPages = (structure.tocPages && structure.tocPages.length > 0)
    ? pageTexts.filter(p => structure.tocPages.includes(p.pageNum))
    : pageTexts;

  const combinedTocText = targetPages.map(p => p.text || '').join(' ');
  const isTableToc = /순\s*질의\s*목록|질의\s*목록\s*페이지/i.test(combinedTocText) ||
    (/\b\d{1,2}\s+[^?？]{3,}[\?？]\s+\d{1,3}/.test(combinedTocText) && (combinedTocText.match(/[\?？]/g) || []).length >= 5);

  if (isTableToc) {
    const tableItems = parseTableToc(pageTexts, structure);
    if (tableItems.length >= 5) {
      console.log(`Table TOC parser successfully extracted ${tableItems.length} questions.`);
      const questionIds = tableItems.filter(item => !item.appendix).map(item => item.id);
      const missingIds = [];
      // Only infer gaps from a detected TOC with a single increasing sequence.
      if (structure.tocPages.length && questionIds[0] === 1 && questionIds.every(
        (id, i) => Number.isInteger(id) && (i === 0 || id > questionIds[i - 1])
      )) {
        const found = new Set(questionIds);
        for (let id = 2; id < questionIds.at(-1); id++) {
          if (!found.has(id)) missingIds.push(id);
        }
      }
      return { items: tableItems, missingIds };
    }
  }

  return { items: parseGeneralQuestionToc(targetPages, structure), missingIds: [], usedGeneral: true };
}

function parseGeneralQuestionToc(targetPages, structure) {
  const items = [];
  let currentCategory = "일반";
  let currentTeam = "";
  let questionCounter = 1;

  for (const pageObj of targetPages) {
    const text = pageObj.text || "";
    // In numbered leader-dot contents, the row number starts the title even
    // when the preceding row has no page number. Keep the original chunks for
    // page references and metadata, which can occur outside the title.
    const numberedContents = (structure.tocPages || []).includes(pageObj.pageNum) &&
      /(?:[·.]{3,}|…+)/.test(text) && /(?:^|\s)\d{1,3}\.\s+/.test(text);
    // Split into chunks by question marks, bracketed items, or linebreaks
    const chunks = text.split(/(?<=[?？])|(?=\[문항\s*\d+\])|\r?\n/);

    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c];
      const line = chunk.trim();
      if (!line || line.length < 5) continue;

      // Detect team keywords (학생배치팀, 조직관리팀, 법무팀 등)
      const teamMatch = line.match(/([가-힣]{2,6}(?:팀|과|담당))/);
      if (teamMatch) {
        currentTeam = teamMatch[1];
        currentCategory = teamMatch[1];
      }

      // Check if chunk is a question (ends with ? or contains 【X】 or [문항 X])
      const isQuestion = /[?？]$/.test(line) || /【\s*\d+\s*】/.test(line) || /\[문항\s*\d+\]/i.test(line);

      if (isQuestion && line.length >= 6) {
        // Strip table noise, author names, team names, bullet symbols before question title
        const rowStart = numberedContents && new RegExp(`(?:^|\\s)${questionCounter}\\.\\s+`).exec(line);
        let cleanTitle = line;

        // If line has '○', the question starts right after '○'
        if (cleanTitle.includes('○')) {
          cleanTitle = cleanTitle.substring(cleanTitle.indexOf('○') + 1);
        } else if (cleanTitle.includes('【')) {
          cleanTitle = cleanTitle.substring(cleanTitle.indexOf('】') + 1);
        }

        // Cut trailing officer/team noise after question mark if any
        if (cleanTitle.includes('?')) {
          cleanTitle = cleanTitle.substring(0, cleanTitle.lastIndexOf('?') + 1);
        } else if (cleanTitle.includes('？')) {
          cleanTitle = cleanTitle.substring(0, cleanTitle.lastIndexOf('？') + 1);
        }

        // Thoroughly strip ALL leading residual numbers, dots, dashes, brackets, and prefixes (e.g. "4 27. " -> "")
        while (/^[\s\d\.\-\)\/【】\[\]○●■▶문항]+/.test(cleanTitle)) {
          cleanTitle = cleanTitle.replace(/^[\s\d\.\-\)\/【】\[\]○●■▶문항]+/, '').trim();
        }

        cleanTitle = cleanTitle
          .replace(/^[가-힣\s]{2,5}(?:의원|위원|팀장)\s*/, '')
          .replace(/^[가-힣\s]{2,6}(?:팀|과|담당)\s*/, '')
          .trim();

        // Avoid duplicates
        if (cleanTitle.length >= 5 && !items.some(it => it.title === cleanTitle)) {
          // Detect officer/author from original chunk
          let officer = "";
          const officerMatch = line.match(/([가-힣]{2,4}\s*의원|언론|현안)/);
          if (officerMatch) officer = officerMatch[1];

          // Detect docPage number:
          // 1) First check inside the line itself (if not strictly cut at ?)
          let docPage = "";
          const inlineMatch = line.match(/[?？]\s*(?:쪽수|쪽|p|page)?\s*(\d{1,3})(?:\s*[-~]\s*(\d{1,3}))?/i);
          if (inlineMatch) {
            docPage = inlineMatch[2] ? `${inlineMatch[1]}~${inlineMatch[2]}` : inlineMatch[1];
          }

          // 2) If not found, look at the very beginning of the subsequent chunk(s) (table column for docPage)
          if (!docPage && c + 1 < chunks.length) {
            const nextChunk = (chunks[c + 1] || "").trim();
            const nextMatch = nextChunk.match(/^(?:문서|쪽수|쪽|p|page)?\s*(\d{1,3})(?:\s*[-~]\s*(\d{1,3}))?/i);
            if (nextMatch) {
              docPage = nextMatch[2] ? `${nextMatch[1]}~${nextMatch[2]}` : nextMatch[1];
            }
          }

          items.push({
            id: questionCounter++,
            team: currentTeam || "행정과",
            category: currentCategory || "질의 문항",
            officer: officer,
            title: cleanTitle,
            [tocRowTitle]: rowStart ? line.slice(rowStart.index + rowStart[0].length).replace(/\s+/g, " ").trim() : undefined,
            docPage: docPage,
            tocPage: pageObj.pageNum,
            settle: "",
            explain: "",
            attach: "",
            opinion: ""
          });
        }
      }
    }
  }

  return items;
}


function receiptDepartmentInfo(raw) {
  const compact = String(raw || '').replace(/[\s()（）,·ㆍ]/g, '');
  const commonToAllDepartments = /본청각과|본청공통|본청각부서/.test(compact);
  const labels = [...new Set(compact.match(/.*?(?:과|관|센터|단|교육지원청|직속기관)/g) || [compact || '공통'])];
  const departments = labels.filter(label => !/본청각과|본청공통|본청각부서|교육지원청|직속기관|^공통$/.test(label));
  return { departments, commonToAllDepartments, label: labels.join(' · ') };
}

function parseBudgetExplanationToc(pageTexts, material = false) {
  const overview = new Map();
  const detail = [];
  const toc = new Set();
  const printedToPdf = new Map();
  const coverPages = new Map();
  const sectionPrefix = '[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+|[IVX]+|[가-하]\\s*\\.|\\d+\\s*\\)';
  const overviewRow = new RegExp(`(?:^|\\s)(${sectionPrefix})\\s+([^\\d]+?)\\s+(\\d{1,4})(?=\\s|$)`, 'g');
  const coverPrefix = new RegExp(`^\\s*(?:${sectionPrefix})\\s+`);

  for (const page of pageTexts) {
    const compact = page.text.replace(/\s/g, '');
    if (/CONTENTS/i.test(compact) && compact.includes('목차')) {
      const rows = [...page.text.matchAll(overviewRow)].filter(([, , title]) => /[가-힣]/.test(title));
      if (rows.length) toc.add(page.pageNum);
      for (const [, prefix, title, printed] of rows) {
        if (!overview.has(Number(printed))) {
          overview.set(Number(printed), {
            prefix, title: title.replace(/\s+/g, ' ').trim(), printed: Number(printed), tocPage: page.pageNum
          });
        }
      }
    } else if (/목\s*차\s*□/.test(page.text)) {
      const rows = [...page.text.matchAll(/□\s*([^□]+?)\s*(?:[·ㆍ∙.…]\s*){3,}(\d{1,4})(?=\s|$)/g)];
      if (rows.length) toc.add(page.pageNum);
      for (const [, title, printed] of rows) {
        detail.push({ title: title.replace(/\s+/g, ' ').trim(), printed: Number(printed), tocPage: page.pageNum });
      }
    }

    if (page.printedPage && !toc.has(page.pageNum)) printedToPdf.set(page.printedPage, page.pageNum);
    // Section divider pages may have no printed footer.
    if (!page.printedPage && !toc.has(page.pageNum) && page.text.trim()) {
      const cover = titleKey(page.text.replace(coverPrefix, ''));
      const key = material ? cover.replace(/사업설명서$/, '설명서') : cover;
      const candidates = coverPages.get(key) || [];
      candidates.push(page.pageNum);
      coverPages.set(key, candidates);
    }
  }

  if (!overview.size && !detail.length) return null;
  let department = '';
  const items = [];
  const levels = [];
  let lastStart = 0;
  const labels = Object.fromEntries([...printedToPdf].map(([printed, pdf]) => [pdf, printed]));
  for (const row of [...overview.values(), ...detail].sort((a, b) => a.printed - b.printed)) {
    if (row.prefix) department = /^\d/.test(row.prefix) ? row.title : '';
    else if (overview.has(row.printed)) continue;
    const cover = titleKey(row.title);
    const covers = row.prefix ? coverPages.get(material ? cover.replace(/사업설명서$/, '설명서') : cover) : null;
    const candidate = printedToPdf.get(row.printed) || (covers?.length === 1 ? covers[0] : null);
    const startPdfPage = candidate > lastStart ? candidate : null;
    if (!startPdfPage && !material) continue;
    if (startPdfPage) {
      lastStart = startPdfPage;
      labels[startPdfPage] = row.printed;
    }
    const item = {
      id: row.printed, title: row.title, tocPage: row.tocPage, startPdfPage,
      team: department, category: department, departments: department ? [department] : [],
      officer: '', settle: '', explain: '', attach: '', opinion: ''
    };
    if (material) {
      const level = !row.prefix ? 4 : /^\d/.test(row.prefix) ? 3 : /^[가-하]/.test(row.prefix) ? 2 : 1;
      while (levels.length && levels.at(-1).level >= level) levels.pop();
      Object.assign(item, {
        key: String(items.length + 1), parent: levels.at(-1)?.key, level,
        tocPrintedPage: row.printed, locationBasis: startPdfPage ? 'printed' : 'unresolved',
        heading: Boolean(row.prefix), number: row.prefix || String(row.printed)
      });
      if (row.prefix) levels.push(item);
    }
    items.push(item);
  }
  if (!items.length) throw new Error('예산 설명자료 목차에 해당하는 본문을 찾지 못했습니다.');
  assignQuestionPageRanges(items, { numPages: pageTexts.at(-1).pageNum }, labels, toc, true);
  Object.assign(pdfToPrintedMap, labels);
  return { items, tocPages: [...toc] };
}

function parseReceiptToc(pageTexts, material = false) {
  const rows = [], detectedToc = [];
  for (const page of pageTexts) {
    const compact = page.text.replace(/\s/g, '');
    const header = compact.includes('소관부서') && compact.includes('요구자료') && compact.includes('쪽번호');
    const continuation = detectedToc[detectedToc.length - 1] === page.pageNum - 1 && page.printedPage === null;
    if (!header && !continuation) continue;
    const lines = [];
    for (const item of (page.layout || []).filter(it => it.x >= 0.245 && it.x < 0.79).sort((a, b) => b.y - a.y || a.x - b.x)) {
      let line = lines.find(l => Math.abs(l.y - item.y) < 3);
      if (!line) { line = { y: item.y, items: [] }; lines.push(line); }
      line.items.push(item);
    }
    lines.forEach(line => { line.text = line.items.sort((a, b) => a.x - b.x).map(it => it.text).join(' ').trim(); });
    const starts = lines.filter(line => /^\d+\s*\./.test(line.text));
    if (!starts.length) continue;
    detectedToc.push(page.pageNum);
    starts.forEach((line, index) => {
      const match = line.text.match(/^(\d+)\s*\.\s*(.*)/);
      const lower = starts[index + 1]?.y ?? -Infinity;
      const cell = (page.layout || []).filter(it => it.y <= line.y + 5 && it.y > lower + 5);
      const pageNumber = cell.find(it => it.x >= 0.79 && /^\s*\d+\s*$/.test(it.text));
      if (!pageNumber) throw new Error(`목차 ${match[1]}번의 쪽번호를 확인하지 못했습니다.`);
      const rest = lines.filter(l => l.y < line.y - 3 && l.y > lower + 5 && !/^\d+\s*-\s*\d+\s*\./.test(l.text));
      const subStart = lines.find(l => l.y < line.y - 3 && l.y > lower + 5 && /^\d+\s*-\s*\d+\s*\./.test(l.text))?.y ?? -Infinity;
      const title = [match[2], ...rest.filter(l => l.y > subStart).map(l => l.text)].join(' ').replace(/\s+/g, ' ').trim();
      const deptText = cell.filter(it => it.x >= 0.10 && it.x < 0.245).sort((a, b) => b.y - a.y || a.x - b.x).map(it => it.text).join('').replace(/[\s()（）]/g, '');
      const scope = receiptDepartmentInfo(deptText);
      const printed = Number(pageNumber.text.trim());
      const row = { id: Number(match[1]), title, team: scope.label, category: scope.label, departments: scope.departments,
        commonToAllDepartments: scope.commonToAllDepartments, officer: '',
        docPage: String(printed), tocPage: page.pageNum, settle: '', explain: '', attach: '', opinion: '' };
      if (material) {
        row.children = [];
        for (const {text} of lines.filter(line => line.y <= subStart && line.y > lower + 5)) {
          const sub = new RegExp(`^(${row.id})\\s*-\\s*(\\d+)\\s*\\.\\s*(.*)`).exec(text);
          if (sub) row.children.push({number: `${sub[1]}-${sub[2]}`, title: sub[3]});
          else if (row.children.length) row.children.at(-1).title += ' ' + text;
        }
      }
      rows.push(row);
    });
  }
  if (!rows.length) throw new Error('설명자료 목차를 찾지 못했습니다. 자료구분과 PDF 양식을 확인해주세요.');
  const declared = pageTexts.reduce((sum, page) => sum + [...page.text.replace(/\s/g, '').matchAll(/(?:공통요구자료|소관요구자료)\((\d+)건\)/g)].reduce((n, match) => n + Number(match[1]), 0), 0);
  if (declared && rows.length !== declared) throw new Error(`목차에 기재된 ${declared}건 중 ${rows.length}건만 읽었습니다. 원본 양식을 확인해주세요.`);
  rows.sort((a, b) => a.id - b.id);
  if (material) return { items: locateReceiptSections(rows, pageTexts, detectedToc), tocPages: detectedToc };
  const { rows: located } = locateQuestionsByContent(rows, { numPages: pageTexts.at(-1).pageNum }, pageTexts, detectedToc, true);
  const missing = located.find(row => !row.startPdfPage);
  if (missing) throw new Error(`목차 ${missing.id}번의 본문 ${missing.tocPrintedPage}쪽을 찾지 못했습니다.`);
  if (new Set(rows.map(r => r.id)).size !== rows.length || located.some((row, i) => i && row.startPdfPage <= located[i - 1].startPdfPage)) {
    throw new Error('수감자료 목차 순서가 맞지 않습니다. 원본을 확인해주세요.');
  }
  return { items: located, tocPages: detectedToc };
}

function locateReceiptSections(rows, pages, tocPages) {
  const excluded = new Set(tocPages);
  const printed = new Map();
  const headers = new Map();
  for (const page of pages) {
    if (excluded.has(page.pageNum)) continue;
    if (page.printedPage) {
      const matches = printed.get(page.printedPage) || [];
      matches.push(page.pageNum);
      printed.set(page.printedPage, matches);
    }
    const opening = page.text.replace(/^\s*[-—–]\s*\d+\s*[-—–]\s*/, '').slice(0, 700);
    for (const match of opening.matchAll(/(?:^|\s)(\d{1,3})(?:\s*-\s*(\d{1,3}))?\s*\.\s*/g)) {
      const [, main, sub] = match;
      const number = sub ? main + '-' + sub : main;
      const matches = headers.get(number) || [];
      matches.push({page: page.pageNum, title: opening.slice(match.index + match[0].length)});
      headers.set(number, matches);
    }
  }
  const locate = (number, title, low, high, hint) => {
    const key = titleKey(title);
    if (!key) return {};
    const candidates = (headers.get(number) || []).filter(item => item.page >= low && item.page <= high);
    const relaxedKey = receiptTitleKey(title).replace(/관련$/, '');
    const exact = [...new Set(candidates.filter(item => (printed.get(hint) || []).includes(item.page) &&
      (titleKey(item.title).startsWith(key) ||
        relaxedKey.length >= 5 && receiptTitleKey(item.title).startsWith(relaxedKey))).map(item => item.page))];
    if (exact.length === 1) return {startPdfPage: exact[0], locationBasis: 'printed-heading'};
    const headings = [...new Set(candidates.filter(item => titleKey(item.title).startsWith(key)).map(item => item.page))];
    if (headings.length === 1) return {startPdfPage: headings[0], locationBasis: 'heading'};
    if (!hint && relaxedKey.length >= 10 && candidates.length === 1 &&
        similarHeading(relaxedKey, receiptTitleKey(candidates[0].title))) {
      return {startPdfPage: candidates[0].page, locationBasis: 'number-heading-variant'};
    }
    return {};
  };
  for (const row of rows) {
    const number = String(row.id);
    Object.assign(row, {key: number, number, tocPrintedPage: Number(row.docPage),
      ...locate(number, row.title, row.tocPage + 1, pages.length, Number(row.docPage))});
  }
  let previous = null;
  for (const row of rows) {
    if (!row.startPdfPage) continue;
    if (previous && previous.startPdfPage >= row.startPdfPage) {
      previous.startPdfPage = row.startPdfPage = null;
      previous.locationBasis = row.locationBasis = 'unresolved';
    }
    previous = row;
  }
  assignQuestionPageRanges(rows, {numPages: pages.length}, pdfToPrintedMap, excluded, true);
  return rows.flatMap(row => {
    const children = row.children.map(child => ({
      ...child, key: child.number, parent: row.key, tocPage: row.tocPage, category: row.category,
      ...(row.startPdfPage && row.endPdfPage ?
        locate(child.number, child.title, row.startPdfPage, row.endPdfPage) : {})
    }));
    // Unverified child boundaries leave the affected pages with the parent.
    for (const [index, child] of children.entries()) {
      const next = children[index + 1];
      if (child.startPdfPage && (!next || next.startPdfPage >= child.startPdfPage)) {
        child.endPdfPage = next ? Math.max(child.startPdfPage, next.startPdfPage - 1) : row.endPdfPage;
      }
    }
    return [row, ...children];
  });
}

function receiptTitleKey(title) {
  return titleKey(title.replace(/\(\s*20\d{2}[^)]*\)/g, ''))
    .replace(/현황(?:및|과|와)/g, '현황');
}

// A unique numbered subheading may have a short wording difference from its TOC label.
function similarHeading(expected, actual) {
  const bound = Math.min(2, Math.floor(expected.length / 8));
  let costs = Array.from({length: expected.length + bound + 1}, (_, index) => index);
  for (const [index, char] of [...expected].entries()) {
    const next = [index + 1];
    for (let column = 1; column <= actual.length && column < costs.length; column++) {
      next.push(Math.min(next[column - 1] + 1, costs[column] + 1,
        costs[column - 1] + Number(char !== actual[column - 1])));
    }
    costs = next;
  }
  return costs.slice(expected.length - bound).some(cost => cost <= bound);
}

export async function parseMaterialBook(pdfDoc, source = "explanation") {
  const pages = await extractAllPagesText(pdfDoc, true);
  let kind, parsed;
  if (source === "bill") {
    if (!Object.keys(pdfToPrintedMap).length) throw new Error("예산안 PDF에서 인쇄 쪽번호를 찾지 못했습니다.");
    kind = "bill";
    parsed = {tocPages: [], items: [{
      key: "1", number: 1, category: "", title: "예산안", tocPage: 1,
      startPdfPage: 1, endPdfPage: pages.length, locationBasis: "physical",
    }]};
  } else if (source === "questions") {
    const structure = analyzeDocumentStructure(pages);
    const {items} = parseQuestionToc(pages, structure);
    if (!items.length) throw new Error("예상질의 목차를 읽지 못했습니다.");
    const {rows} = locateQuestionsByContent(items, pdfDoc, pages, structure.tocPages);
    kind = "questions";
    parsed = {tocPages: structure.tocPages, items: rows.map((row, index) => ({
      ...row, key: String(index + 1), category: row.category || "",
      number: row.tocNumber ?? row.categoryNumber ?? row.id ?? index + 1,
      tocPage: row.tocPage ?? 1, tocPrintedPage: Number(row.docPage) || null
    }))};
  } else {
    const budget = parseBudgetExplanationToc(pages, true);
    parsed = budget || parseReceiptToc(pages, true);
    kind = budget ? "budget" : "receipt";
  }
  const toc = new Set(parsed.tocPages);
  const book = {
    kind,
    entries: parsed.items.map(({key, parent, number, category, title, tocPage, tocPrintedPage,
      startPdfPage, endPdfPage, locationBasis, heading}) => ({
      key, parent, number, category, title, tocPage, tocPrintedPage, startPdfPage, endPdfPage,
      locationBasis, heading
    })),
    pages: pages.map(({pageNum, text}) => ({
      page: pageNum, text, printed: toc.has(pageNum) ? null : pdfToPrintedMap[pageNum], toc: toc.has(pageNum)
    }))
  };
  for (const page of book.pages) {
    page.text = page.text.normalize("NFKC")
      .replace(/^\s*[-—–]\s*\d+\s*[-—–]\s*/, "")
      .replace(/([^\s]+)(?:\s+\1(?=\s|$)){2,}/gu, "$1")
      .replace(/\s+/gu, " ").trim();
    if (!page.toc) page.terms = searchWords(page.text).filter(term => /\p{L}/u.test(term));
  }
  if (kind === "budget" || kind === "questions") {
    for (const entry of book.entries) {
      if (!entry.startPdfPage || !entry.endPdfPage) continue;
      const pages = book.pages.slice(entry.startPdfPage - 1, entry.endPdfPage);
      entry.references = budgetReferences(pages.map(page => page.text).join(" "));
    }
  }
  return book;
}

// ==========================================================================

export async function parseQuestionBook(pdfDoc, kindHint) {
  const pages = await extractAllPagesText(pdfDoc, true);
  if (kindHint === 'bill') {
    if (!Object.keys(pdfToPrintedMap).length) throw new Error('예산안 PDF에서 인쇄 쪽번호를 찾지 못했습니다.');
    return {kind: 'bill', questions: [], skipped: 0, printedPages: pdfToPrintedMap};
  }
  const budget = parseBudgetExplanationToc(pages);
  if (budget) return documentRows(budget.items, pages, 'budget', budget.tocPages);
  if (pages.some(({text}) => {
    const compact = text.replace(/\s/g, '');
    return ['소관부서', '요구자료', '쪽번호'].every(word => compact.includes(word));
  })) {
    const receipt = parseReceiptToc(pages);
    return documentRows(receipt.items, pages, 'receipt', receipt.tocPages);
  }
  const structure = analyzeDocumentStructure(pages);
  const parsed = parseQuestionToc(pages, structure);
  if (!parsed.items.length) throw new Error("예상질의 목차를 읽지 못했습니다. 텍스트형 예상질의답변서 PDF인지 확인하세요.");
  const { rows } = locateQuestionsByContent(parsed.items, pdfDoc, pages, structure.tocPages);
  return documentRows(rows, pages, 'questions', structure.tocPages);
}

function documentRows(rows, pages, kind, tocPages) {
  const excluded = new Set(tocPages);
  return {
    kind,
    printedPages: Object.fromEntries(Object.entries(pdfToPrintedMap)
      .filter(([page]) => !excluded.has(Number(page)))),
    skipped: rows.filter(row => !row.startPdfPage || row.locationBasis === 'unresolved').length,
    questions: rows.filter(row => row.startPdfPage && row.locationBasis !== 'unresolved').map(row => ({
      number: row.tocNumber ?? row.categoryNumber ?? row.id,
      category: row.category || '',
      title: row.title,
      printedPage: row.docPage || '',
      page: row.startPdfPage,
      pages: pages.slice(row.startPdfPage - 1, row.endPdfPage || row.startPdfPage).map(page => page.text)
    }))
  };
}
