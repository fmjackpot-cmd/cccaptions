"use strict";

import {budgetReferenceIndex, captionMatchRank, captionProjectName, captionProjectPasses, captionSearchPasses, captionTerms, containingPageRange, findQuestions, indexQuestions, isCaptionLocation, locatePrintedPage, morphologyCaptionTerms, pageReference, readCaptionCsv, relatedBudgetPages, searchWords} from "./question-search.mjs";

const statusLabel = document.querySelector("#status");
const feed = document.querySelector("#feed");
const captions = document.querySelector("#captions");
const empty = document.querySelector("#empty");
const broadcast = document.querySelector("#broadcast");
const sourcePickers = [
  {key: "explanation", select: document.querySelector("#explanation-source"),
    input: document.querySelector("#explanation-pdf"), status: document.querySelector("#explanation-status"), kinds: ["budget", "receipt"]},
  {key: "questions", select: document.querySelector("#question-source"),
    input: document.querySelector("#question-pdf"), status: document.querySelector("#question-status"), kinds: ["questions"]},
];
for (const picker of sourcePickers) {
  try { picker.selected = localStorage.getItem("council-source-" + picker.key) || ""; }
  catch { picker.selected = ""; }
}
const csvInput = document.querySelector("#caption-csv");
const csvMeeting = document.querySelector("#csv-meeting");
const csvBroadcast = document.querySelector("#csv-broadcast");
const liveButton = document.querySelector("#rows-mode");
const searchForm = document.querySelector("#search-form");
const searchInput = document.querySelector("#search-input");
const searchStatus = document.querySelector("#search-status");
const results = document.querySelector("#results");
const viewerStatus = document.querySelector("#viewer-status");
const viewerPage = document.querySelector("#viewer-page");
const viewerTabs = document.querySelector("#viewer-tabs");
const tocNumberButtons = document.querySelector("#toc-number-buttons");
const tocNumberStatus = document.querySelector("#toc-number-status");
const rowsById = new Map();
const timeFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", hourCycle: "h23",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});

const statusText = {
  searching: "생방송 확인 중",
  off_air: "생방송 종료 또는 대기 중",
  connecting: "생방송 자막 연결 중",
  connected: "생방송 자막 연결됨",
  unavailable: "자막 연결 지연 · 재연결 예정",
  ended: "자막 연결 종료 · 재연결 예정",
};
let meetingId = null;
let revision = 0;
let lastActivity = 0;
let choice = "";
let optionSignature = "";
let markSignature = "";
let csvGroups = null;
let modeVersion = 0;
const books = new Map();
const materialBooks = new Map();
const bookKinds = {questions: "예상질의", budget: "설명자료", receipt: "수감자료", bill: "예산안"};
let viewerBook = null;
let viewerLoad = null;
const viewerRenders = new Set();
let viewerObserver = null;
let viewerRevision = 0;
let selectedId = null;
let searchRevision = 0;
let captionQuery = null;
let captionAnalysis;
let materialError = false;

function openBookStore() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("council-question-book", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("books");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveOrLoadBook(book) {
  const database = await openBookStore();
  try {
    return await new Promise((resolve, reject) => {
      const tx = database.transaction("books", book ? "readwrite" : "readonly");
      const store = tx.objectStore("books");
      const request = book ? store.put(book, book.kind === "questions" ? "active" : book.kind) : store.getAll();
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    database.close();
  }
}

function selectedBooks() {
  return sourcePickers.map(({selected}) => materialBooks.get(selected) ??
    (selected.startsWith("browser:") ? books.get(selected.slice(8)) : null)).filter(Boolean);
}

function renderNumberedToc() {
  tocNumberButtons.replaceChildren();
  const book = selectedBooks().find(item => item.kind === "questions");
  if (!book) {
    tocNumberStatus.textContent = "예상질의답변서를 선택하세요.";
    return;
  }
  const entries = book.sections ?? book.questions.map(question => ({
    number: question.number, category: question.category, title: question.title,
    start: question.page, end: question.page + question.pages.length - 1,
  }));
  const availableEntries = entries.filter(entry => entry.number && entry.start && entry.end);
  const grids = new Map();
  for (const entry of availableEntries) {
    if (!grids.has(entry.category)) {
      const group = document.createElement("section");
      group.className = "toc-number-group";
      if (entry.category) {
        const heading = document.createElement("h3");
        heading.textContent = entry.category;
        group.append(heading);
      }
      const grid = document.createElement("div");
      grid.className = "toc-number-grid";
      group.append(grid);
      tocNumberButtons.append(group);
      grids.set(entry.category, grid);
    }
    const button = document.createElement("button");
    const description = [entry.number + "번", entry.category, entry.title].filter(Boolean).join(" · ");
    button.type = "button";
    button.textContent = entry.number;
    button.title = description;
    button.setAttribute("aria-label", description);
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => {
      openViewer(book, entry.start, entry.end, entry.start, entry.title);
      for (const selected of tocNumberButtons.querySelectorAll("[aria-pressed=true]")) {
        selected.setAttribute("aria-pressed", "false");
      }
      button.setAttribute("aria-pressed", "true");
    });
    grids.get(entry.category).append(button);
  }
  tocNumberStatus.textContent = availableEntries.length ? "" : "열 수 있는 문항 번호가 없습니다.";
}

function renderSourcePickers() {
  const availableBooks = [...materialBooks.values()];
  for (const picker of sourcePickers) {
    const available = availableBooks.filter(book => picker.kinds.includes(book.kind));
    const local = [...books.values()].filter(book => picker.kinds.includes(book.kind));
    picker.select.replaceChildren(new Option("선택 안 함", ""),
      ...available.map(book => new Option(book.filename, book.id)),
      ...local.map(book => new Option(book.file.name, "browser:" + book.kind)));
    picker.select.value = picker.selected;
    if (picker.select.selectedIndex < 0) picker.select.value = "";
  }
  renderNumberedToc();
}

function selectSource(picker, value) {
  picker.selected = value;
  selectedMeetingPage = null;
  try { localStorage.setItem("council-source-" + picker.key, value); } catch {}
  viewerRevision++;
  viewerObserver?.disconnect();
  for (const render of viewerRenders) render.cancel();
  viewerRenders.clear();
  viewerLoad?.then(task => task.destroy()).catch(() => {});
  viewerLoad = viewerBook = null;
  viewerPage.replaceChildren();
  viewerTabs.replaceChildren();
  viewerTabs.hidden = true;
  viewerStatus.textContent = "";
  refreshSearch();
}

function showBook(book) {
  const kind = book.kind ?? "questions";
  books.set(kind, {...book, kind, index: indexQuestions(book.questions)});
  refreshSearch();
}

async function loadMaterials() {
  const response = await fetch("/api/materials");
  if (!response.ok) throw new Error("자료 색인 조회 실패");
  const {documents} = await response.json();
  materialBooks.clear();
  for (const book of documents) {
    materialBooks.set(book.id, {...book, questions: [], url: "/api/materials/" + book.id + "/pdf"});
  }
  materialError = false;
  renderSourcePickers();
}

const materialsReady = loadMaterials().catch(() => { materialError = true; });

function refreshSearch() {
  searchRevision++;
  results.replaceChildren();
  renderSourcePickers();
  if (searchInput.value && !openPageReference(searchInput.value, {fromSearch: true})) showResults();
}

async function loadPdf(file, url, bytes) {
  const pdfjs = await import("/pdfjs/build/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/build/pdf.worker.min.mjs";
  return pdfjs.getDocument({
    ...(url ? {url} : {data: bytes ?? new Uint8Array(await file.arrayBuffer())}),
    cMapUrl: "/pdfjs/cmaps/", cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/", wasmUrl: "/pdfjs/wasm/",
    isEvalSupported: false,
  });
}

async function showPdfRange(book, start, end, focus = start, title = "") {
  selectedMeetingPage = {book, page: focus, answerPage: start, answerTitle: Array.from(title).slice(0, 180).join("")};
  const revision = ++viewerRevision;
  viewerObserver?.disconnect();
  for (const render of viewerRenders) render.cancel();
  viewerRenders.clear();
  viewerPage.replaceChildren();
  viewerPage.scrollTop = 0;
  viewerStatus.textContent = "PDF 읽는 중";
  if (viewerBook !== book) {
    viewerLoad?.then(task => task.destroy()).catch(() => {});
    viewerBook = book;
    viewerLoad = loadPdf(book.file, book.url);
  }
  try {
    const task = await viewerLoad;
    const pdf = await task.promise;
    if (revision !== viewerRevision) return;
    if (start < 1 || start > pdf.numPages || focus > pdf.numPages) {
      viewerStatus.textContent = "PDF 쪽번호는 1~" + pdf.numPages + "쪽 범위로 입력하세요.";
      return;
    }
    const last = Math.min(end, pdf.numPages);
    viewerStatus.textContent = "";
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        renderPdfSheet(pdf, entry.target, revision);
      }
    }, {root: viewerPage, rootMargin: "300px 0px"});
    viewerObserver = observer;
    for (let pageNumber = start; pageNumber <= last; pageNumber++) {
      const sheet = document.createElement("section");
      sheet.className = "pdf-sheet";
      sheet.dataset.page = pageNumber;
      sheet.setAttribute("aria-label", "PDF " + pageNumber + "쪽");
      sheet.textContent = "PDF " + pageNumber + "쪽";
      viewerPage.append(sheet);
      observer.observe(sheet);
    }
    if (focus !== start) {
      const sheet = viewerPage.querySelector('[data-page="' + focus + '"]');
      if (sheet) {
        viewerPage.scrollTop += sheet.getBoundingClientRect().top - viewerPage.getBoundingClientRect().top;
      }
    }
  } catch (error) {
    if (revision !== viewerRevision) return;
    viewerLoad?.then(task => task.destroy()).catch(() => {});
    viewerLoad = null;
    viewerBook = null;
    viewerStatus.textContent = "PDF 쪽을 열지 못했습니다. " + error.message;
  }
}

let selectedMeetingPage;
const meetingForm = document.querySelector("#dashboard-meeting");
const meetingFormStorageKey = "council-captions.dashboard-meeting";
const meetingFormFields = ["site", "room", "key"];
try {
  const saved = JSON.parse(sessionStorage.getItem(meetingFormStorageKey) ?? "{}");
  for (const name of meetingFormFields) {
    if (typeof saved?.[name] === "string") meetingForm.elements.namedItem(name).value = saved[name];
  }
} catch {
  // Keep the form usable when browser storage is unavailable.
}

function saveMeetingForm() {
  const fields = Object.fromEntries(meetingFormFields.map(name => [name, meetingForm.elements.namedItem(name).value]));
  try {
    sessionStorage.setItem(meetingFormStorageKey, JSON.stringify(fields));
  } catch {
    // The current inputs remain usable without browser storage.
  }
}
meetingForm.addEventListener("input", saveMeetingForm);
const meetingStatus = meetingForm.querySelector("output");
const meetingSendStatus = document.querySelector("#meeting-send-status");
const controllerId = crypto.randomUUID();
let connectedMeeting;
const pdfIds = new WeakMap();
let pendingMeetingUploads;

async function meetingRequest(connection, endpoint, {body, headers, params, read, binary} = {}) {
  const url = new URL("/.netlify/functions/" + endpoint, connection.site);
  url.search = new URLSearchParams({room: connection.room, ...params});
  const query = new URLSearchParams({target: url.href, read: read ? "1" : "0"});
  const response = await fetch("/api/dashboard-meeting?" + query, {
    method: "POST", body, headers: {Authorization: "Bearer " + connection.key, ...headers},
  });
  if (binary && response.ok) {
    if (!["application/pdf", "application/octet-stream"].includes(response.headers.get("Content-Type"))) {
      throw new Error("회의 서버에서 PDF를 받지 못했습니다.");
    }
    return response.blob();
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "회의 서버 요청 실패 (" + response.status + ")");
  return result;
}

function writeMeeting(connection, payload) {
  return meetingRequest(connection, "meeting", {
    body: JSON.stringify({controllerId, ...payload}), headers: {"Content-Type": "application/json"},
  });
}

async function meetingPdf(book) {
  if (book.file) return book.file;
  const response = await fetch(book.url);
  if (!response.ok) throw new Error("로컬 PDF를 읽지 못했습니다.");
  return response.blob();
}

async function uploadMeetingPdf(connection, book, pdf) {
  const name = book.file?.name || book.filename || "예상질의답변서.pdf";
  const upload = options => meetingRequest(connection, "meeting-document", options);
  if (pdf.size > 50000000) throw new Error("PDF는 최대 50MB까지 업로드할 수 있습니다.");
  if (pdf.size <= 4500000) return upload({body: pdf, headers: {
    "Content-Type": "application/pdf", "X-Pdf-Name": encodeURIComponent(name), "X-Document-Type": "questions",
  }});
  const id = await meetingPdfId(pdf);
  const {uploadId, parts, partBytes} = await upload({
    params: {action: "init"}, headers: {"Content-Type": "application/json"},
    body: JSON.stringify({id, name, size: pdf.size, documentType: "questions"}),
  });
  for (let part = 0; part < parts; part++) {
    meetingStatus.textContent = `답변서 업로드 중 (${part + 1}/${parts})`;
    await upload({params: {action: "part", upload: uploadId, part},
      headers: {"Content-Type": "application/octet-stream"},
      body: pdf.slice(part * partBytes, (part + 1) * partBytes)});
  }
  return upload({params: {action: "complete", upload: uploadId}});
}

async function meetingPdfId(pdf) {
  const hash = await crypto.subtle.digest("SHA-256", pdf instanceof Blob ? await pdf.arrayBuffer() : pdf);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function bookMeetingId(book) {
  const cached = pdfIds.get(book);
  if (cached) return cached;
  const hash = book.url?.startsWith("/api/materials/") ? Promise.resolve(book.id) :
    meetingPdf(book).then(meetingPdfId);
  pdfIds.set(book, hash);
  hash.catch(() => pdfIds.delete(book));
  return hash;
}

async function downloadMeetingPdf(connection, document) {
  const parts = document.parts ?? 1;
  if (!/^[a-f0-9-]{36}$/.test(document.fileId) ||
      !/^[a-f0-9]{64}$/.test(document.id) || typeof document.name !== "string" ||
      !Number.isSafeInteger(parts) || parts < 1 || parts > 17 ||
      (document.parts != null && (!Number.isSafeInteger(document.size) || document.size < 1 ||
        document.size > 50000000 || parts !== Math.ceil(document.size / 3000000)))) {
    throw new Error("회의 PDF 정보가 올바르지 않습니다.");
  }
  const chunks = [];
  for (let part = 0; part < parts; part++) {
    const params = {file: document.fileId, ...(document.parts != null && {part})};
    const chunk = await meetingRequest(connection, "meeting-document", {params, read: true, binary: true});
    if (!chunk.size || chunk.size > 4500000 ||
        (document.parts != null && chunk.size !== Math.min(3000000, document.size - part * 3000000))) {
      throw new Error("회의 PDF 크기가 올바르지 않습니다.");
    }
    chunks.push(chunk);
  }
  return new File(chunks, document.name, {type: "application/pdf"});
}

async function syncMeetingMaterials(connection, state) {
  const [explanation, questions] = sourcePickers;
  if ([explanation, questions].some(picker => picker.input.disabled)) {
    throw new Error("로컬 PDF 색인이 끝난 뒤 다시 연결하세요.");
  }
  for (const picker of sourcePickers) picker.input.disabled = true;
  try {
    meetingStatus.textContent = "회의 PDF와 로컬 SQLite 색인 확인 중";
    await materialsReady;
    await loadMaterials();
    const sync = async (document, picker) => {
      if (!picker.kinds.includes(materialBooks.get(document.id)?.kind)) {
        if (!document.fileId) throw new Error("방에 다운로드할 PDF가 없고 로컬 SQLite 색인도 찾을 수 없습니다.");
        meetingStatus.textContent = "회의 PDF 동기화 및 SQLite 색인 중 · " + document.name;
        await indexMaterialFile(await downloadMeetingPdf(connection, document), picker, document.id);
        await loadMaterials();
      }
      if (!picker.kinds.includes(materialBooks.get(document.id)?.kind)) {
        throw new Error("동기화한 PDF 색인을 확인하지 못했습니다.");
      }
      return document.id;
    };
    const answer = state.document ?? {id: state.documentId};
    if (answer.id !== state.documentId) throw new Error("회의 답변서 정보가 일치하지 않습니다.");
    const answerId = await sync(answer, questions);
    const references = [], failures = [];
    for (const document of state.referenceDocuments ?? []) {
      try {
        references.push(await sync(document, explanation));
      } catch (error) {
        failures.push((document.name || "원자료") + " (" + error.message + ")");
      }
    }
    selectSource(questions, answerId);
    selectSource(explanation, references.includes(explanation.selected) ? explanation.selected : references[0] ?? "");
    return failures;
  } finally {
    for (const picker of sourcePickers) picker.input.disabled = false;
  }
}

async function stageMeetingPdf(connection, book, id) {
  const staged = pendingMeetingUploads.documents.get(id);
  if (staged) return staged;
  meetingStatus.textContent = (book.file?.name || book.filename || "답변서") + " 업로드 중";
  const {document} = await uploadMeetingPdf(connection, book, await meetingPdf(book));
  if (document.id !== id) throw new Error("PDF가 변경됐습니다. 자료를 다시 선택하세요.");
  pendingMeetingUploads.documents.set(id, document);
  return document;
}

async function registerMeetingReferences(connection, answerId, booksToUpload) {
  const uploaded = new Map();
  for (const book of booksToUpload) {
    const id = await bookMeetingId(book);
    if (id === answerId || uploaded.has(id)) continue;
    if (uploaded.size >= 8) throw new Error("원자료는 회의당 최대 8권까지 등록할 수 있습니다.");
    const document = await stageMeetingPdf(connection, book, id);
    uploaded.set(id, {...document, index: book.kind === "budget" ? budgetReferenceIndex(book) : []});
  }
  const documents = [...uploaded.values()];
  return {
    referenceFileIds: documents.map(document => document.fileId),
    referenceIndexes: Object.fromEntries(documents.filter(document => document.index.length)
      .map(document => [document.fileId, document.index])),
  };
}

function referenceDraft(connection, selection) {
  const {answerPage, answerTitle} = selection;
  const titleKey = answerTitle.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const key = titleKey ? `${answerPage}:${titleKey}` : String(answerPage);
  if (connection.drafts.has(key)) return connection.drafts.get(key);
  const draft = (async () => {
    if (await bookMeetingId(selection.book) !== connection.documentId) return [];
    if (Object.hasOwn(connection.links, key)) return [...connection.links[key]];
    if (Object.hasOwn(connection.links, answerPage)) return [...connection.links[answerPage]];
    const sourceBooks = new Map(selectedBooks().map(book => [book.kind, book]));
    sourceBooks.set("questions", selection.book);
    const candidates = relatedBudgetPages(sourceBooks, {book: selection.book, start: answerPage, end: answerPage, title: answerTitle});
    const links = [];
    for (const item of candidates.filter(item => item.book.kind !== "questions")) {
      const id = await bookMeetingId(item.book);
      const document = connection.references.find(document => document.id === id);
      if (document && !links.some(link => link.fileId === document.fileId && link.start === item.start && link.end === item.end)) {
        links.push({fileId: document.fileId, start: item.start, end: item.end});
      }
      if (links.length === 8) break;
    }
    return links;
  })();
  connection.drafts.set(key, draft);
  draft.catch(() => connection.drafts.delete(key));
  return draft;
}

meetingForm.addEventListener("submit", async event => {
  event.preventDefault();
  saveMeetingForm();
  if (meetingForm.dataset.busy) return;
  meetingForm.dataset.busy = "true";
  const action = event.submitter?.value;
  const status = action === "send" ? meetingSendStatus : meetingStatus;
  const {site, room, key} = Object.fromEntries(new FormData(meetingForm));
  const connection = {site, room: room.trim(), key: key.trim()};
  try {
    if (action === "send") {
      status.textContent = "";
      if (!connectedMeeting || Object.keys(connection).some(key => connection[key] !== connectedMeeting[key])) {
        throw new Error("먼저 회의를 개설하거나 연결하세요.");
      }
      const selection = selectedMeetingPage;
      if (!selection) throw new Error("PDF에서 보낼 쪽을 여세요.");
      const documentId = await bookMeetingId(selection.book);
      if (selection.book.kind !== "questions") {
        const reference = connectedMeeting.references.find(item => item.id === documentId);
        if (!reference) throw new Error("회의에 등록된 설명자료에서 보낼 쪽을 여세요.");
        const {referencePopup} = await writeMeeting(connection, {
          action: "show-reference", fileId: reference.fileId, page: selection.page,
        });
        if (referencePopup !== true) throw new Error("대시보드 서버를 설명자료 팝업 전송 지원 버전으로 업데이트하세요.");
        status.textContent = `설명자료 PDF ${selection.page}쪽 팝업 전송 완료`;
        return;
      }
      if (documentId !== connectedMeeting.documentId) throw new Error("회의에 등록된 답변서와 현재 PDF가 다릅니다.");
      const references = connectedMeeting.references.length ? await referenceDraft(connectedMeeting, selection) : undefined;
      const {state} = await writeMeeting(connection, {mode: "toc", documentId, pdfPage: selection.page,
        answerPage: selection.answerPage, answerTitle: selection.answerTitle, references});
      if (state?.pdfPage !== selection.page) throw new Error("회의 서버에 쪽 전송을 지원하는 버전을 배포해야 합니다.");
      if (state.referenceLinks) connectedMeeting.links = state.referenceLinks;
      return;
    }
    connectedMeeting = null;
    let state;
    if (action === "create") {
      await Promise.all([materialsReady, browserBooksReady]);
      const selected = selectedBooks();
      const book = selected.find(item => item.kind === "questions");
      if (!book) throw new Error("먼저 예상질의답변서를 선택하세요.");
      const referenceBooks = selected.filter(item => item.kind !== "questions");
      const authentication = await writeMeeting(connection, {action: "authenticate", create: true});
      if (referenceBooks.length && authentication.supportsReferences !== true) {
        throw new Error("회의 서버에 원자료 등록을 지원하는 버전이 필요합니다.");
      }
      if (!pendingMeetingUploads || Date.now() - pendingMeetingUploads.startedAt > 60 * 60 * 1000 ||
          Object.keys(connection).some(key => connection[key] !== pendingMeetingUploads.connection[key])) {
        pendingMeetingUploads = {connection, documents: new Map(), startedAt: Date.now()};
      }
      const document = await stageMeetingPdf(connection, book, await bookMeetingId(book));
      const {referenceFileIds, referenceIndexes} = await registerMeetingReferences(connection, document.id,
        referenceBooks);
      ({state} = await writeMeeting(connection, {action: "create-document", mode: "toc",
        documentId: document.id, fileId: document.fileId, ...(referenceFileIds.length && {referenceFileIds}),
        ...(authentication.supportsReferenceIndexes && Object.keys(referenceIndexes).length && {referenceIndexes})}));
      if (referenceFileIds.length && state?.referenceDocuments?.length !== referenceFileIds.length) {
        throw new Error("회의 서버에 원자료 등록을 지원하는 버전이 필요합니다.");
      }
      pendingMeetingUploads = null;
    } else {
      await writeMeeting(connection, {action: "authenticate"});
      ({state} = await meetingRequest(connection, "meeting", {read: true}));
    }
    if (!state?.documentId) throw new Error("회의에 등록된 답변서를 확인하지 못했습니다.");
    const failures = action === "create" ? [] : await syncMeetingMaterials(connection, state);
    connectedMeeting = {...connection, documentId: state.documentId,
      references: state.referenceDocuments ?? [], links: state.referenceLinks ?? {}, drafts: new Map()};
    if (failures.length) {
      meetingStatus.textContent = "연결 완료 · 원자료 동기화 실패: " + failures.join(", ");
    } else {
      meetingStatus.textContent = "연결 및 자료 동기화 완료";
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    delete meetingForm.dataset.busy;
  }
});

function formatRange(start, end) {
  return start === end ? String(start) : start + "–" + end;
}

async function renderPdfSheet(pdf, sheet, revision) {
  let render;
  try {
    if (revision !== viewerRevision) return;
    const page = await pdf.getPage(Number(sheet.dataset.page));
    if (revision !== viewerRevision) return;
    const viewport = page.getViewport({scale: 1.7});
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    render = page.render({canvas, viewport});
    viewerRenders.add(render);
    await render.promise;
    if (revision === viewerRevision) sheet.replaceChildren(canvas);
  } catch (error) {
    if (revision === viewerRevision) sheet.textContent += " · 읽기 실패 (" + error.message + ")";
  } finally {
    viewerRenders.delete(render);
  }
}

const browserBooksReady = saveOrLoadBook().then(saved => {
  for (const book of saved) {
    if (!books.has(book.kind ?? "questions")) showBook(book);
  }
}).catch(() => {});

Promise.all([materialsReady, browserBooksReady]).then(() => {
  for (const picker of sourcePickers) {
    if (!picker.loading) picker.status.textContent = materialError ? "자료 목록 조회 실패" : "";
  }
});

async function indexMaterialFile(file, picker, expectedId) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = await meetingPdfId(bytes);
  if (expectedId && expectedId !== id) throw new Error("회의에 등록된 PDF와 다운로드한 파일이 다릅니다.");
  let kind = materialBooks.get(id)?.kind;
  if (!kind) {
    if (picker.loading) picker.status.textContent = "PDF 분석 중…";
    const {parseMaterialBook} = await import("./question-parser.mjs");
    const task = await loadPdf(file, null, bytes);
    try {
      const book = await parseMaterialBook(await task.promise, picker.key);
      if (!picker.kinds.includes(book.kind)) throw new Error("선택 영역과 PDF 종류가 일치하지 않습니다.");
      const header = JSON.stringify({filename: file.name, id, book}) + "\n";
      const response = await fetch("/api/materials/index", {
        method: "POST",
        body: new Blob([header, file], {type: "application/octet-stream"}),
      });
      if (!response.ok) throw new Error("SQLite 색인 저장 실패");
      const result = await response.json();
      if (result.error) throw new Error(result.error);
      kind = result.kind;
    } finally {
      await task.destroy().catch(console.error);
    }
  }
  if (!picker.kinds.includes(kind)) throw new Error("선택 영역과 PDF 종류가 일치하지 않습니다.");
  return id;
}

for (const picker of sourcePickers) {
  picker.select.addEventListener("change", () => selectSource(picker, picker.select.value));
  picker.input.addEventListener("change", async () => {
    const file = picker.input.files[0];
    if (!file) return;
    for (const source of sourcePickers) source.input.disabled = true;
    picker.loading = true;
    picker.status.title = "";
    picker.status.textContent = "PDF 읽는 중…";
    try {
      await materialsReady;
      const id = await indexMaterialFile(file, picker);
      if (!materialBooks.has(id)) await loadMaterials();
      picker.status.textContent = "";
      selectSource(picker, id);
    } catch (error) {
      picker.status.textContent = error.message;
      picker.status.title = error.message;
    } finally {
      picker.loading = false;
      for (const source of sourcePickers) source.input.disabled = false;
      picker.input.value = "";
    }
  });
}

function showCsvMeeting() {
  modeVersion++;
  clearCaptions();
  const group = csvGroups.get(csvBroadcast.value);
  for (const row of group.rows) renderCaption(row);
  feed.scrollTop = 0;
  statusLabel.textContent = "CSV 테스트 · " + group.rows.length + "줄";
}

document.querySelector("#csv-import").addEventListener("click", () => csvInput.click());
csvInput.addEventListener("change", async () => {
  const file = csvInput.files[0];
  if (!file) return;
  try {
    const groups = readCaptionCsv(await file.text());
    csvGroups = groups;
    csvBroadcast.replaceChildren(...[...groups].map(([id, group]) => new Option(group.title, id)));
    csvMeeting.hidden = false;
    liveButton.hidden = false;
    broadcast.disabled = true;
    showCsvMeeting();
  } catch (error) {
    searchStatus.textContent = error.message;
  } finally {
    csvInput.value = "";
  }
});
csvBroadcast.addEventListener("change", showCsvMeeting);
liveButton.addEventListener("click", () => {
  modeVersion++;
  csvGroups = null;
  csvMeeting.hidden = true;
  liveButton.hidden = true;
  broadcast.disabled = false;
  meetingId = null;
  revision = 0;
  lastActivity = 0;
  clearCaptions();
  statusLabel.textContent = statusText.searching;
});

function searchResultLabel(book, number, title) {
  return [`[${bookKinds[book.kind]}]`, number && `${number}.`, title].filter(Boolean).join(" ");
}

function appendResult(container, label, text, open) {
  const item = document.createElement("article");
  item.className = "result";
  const link = document.createElement("button");
  link.type = "button";
  link.className = "open-page";
  const heading = document.createElement("strong");
  heading.textContent = label;
  link.append(heading);
  link.addEventListener("click", open);
  const preview = document.createElement("p");
  preview.textContent = text;
  item.append(link, preview);
  container.append(item);
}

async function showResults() {
  const revision = ++searchRevision;
  results.replaceChildren();
  const caption = captionQuery?.value === searchInput.value;
  const terms = caption ? captionQuery.terms : searchWords(searchInput.value).slice(0, 12);
  const locations = caption ? captionQuery.locations : [];
  if (!terms.length) {
    searchStatus.textContent = "사업명이나 검색어를 입력하세요.";
    return;
  }
  searchStatus.textContent = "관련 자료 검색 중";
  await Promise.all([materialsReady, browserBooksReady]);
  if (revision !== searchRevision) return;
  const selected = selectedBooks();
  const active = new Map(selected.filter(book => book.id).map(book => [book.id, book]));
  const browserBooks = selected.filter(book => !book.id);
  const candidates = new Map();
  const project = caption ? captionQuery.project : undefined;
  const collect = (key, item, title, hits, pass) => {
    const rank = caption ? captionMatchRank(title, hits, pass, project) : 0;
    if (project && !rank) return;
    if (!candidates.has(key) || rank > candidates.get(key).rank) candidates.set(key, {...item, rank});
  };
  let failed = materialError;
  const passes = caption ? captionSearchPasses(terms, locations) : [{terms, locations}];
  if (caption && captionQuery.fallback?.length && captionQuery.fallback.join(" ") !== terms.join(" ")) {
    const fallback = [...new Set([...locations, ...captionQuery.fallback])];
    passes.push(...captionSearchPasses(fallback, fallback.filter(isCaptionLocation)));
  }
  if (project) passes.push(...captionProjectPasses(project));
  else if (caption && !locations.length && terms.length > 1) {
    passes.push(...terms.map(term => ({terms: [term], locations: []})));
  }
  const tried = new Set();
  for (const pass of passes) {
    const signature = JSON.stringify(pass);
    if (tried.has(signature)) continue;
    tried.add(signature);
    if (active.size && !failed) {
      const query = new URLSearchParams();
      for (const id of active.keys()) query.append("document", id);
      if (caption) query.set("mode", "caption");
      for (const term of pass.terms) query.append("term", term);
      for (const location of pass.locations) query.append("location", location);
      try {
        const response = await fetch("/api/materials/search?" + query);
        if (!response.ok) throw new Error("검색 오류");
        const indexed = (await response.json()).results;
        if (revision !== searchRevision) return;
        for (const match of indexed) {
          const book = active.get(match.documentId);
          if (!book) continue;
          const key = JSON.stringify([book.id, match.startPage || match.page, match.number, match.title]);
          collect(key, {book, match}, match.title, match.hits, pass);
        }
      } catch {
        failed = true;
      }
    }
    if (revision !== searchRevision) return;
    for (const book of browserBooks) {
      for (const match of findQuestions(book.index, pass.terms, {caption, locations: pass.locations})) {
        const {question, best} = match;
        collect(question, {book, question, best}, question.title, best?.hits ?? [], pass);
      }
    }
    if (!caption || [...candidates.values()].some(item => item.rank === 100)) break;
  }
  if (!browserBooks.length && !active.size) {
    searchStatus.textContent = failed ? "로컬 색인을 읽지 못했습니다." : "검색에 사용할 PDF를 선택하세요.";
    return;
  }
  const ranked = [...candidates.values()].sort((a, b) => b.rank - a.rank);
  const count = ranked.length;
  searchStatus.textContent = (count ? count + "개 후보" : "일치하는 자료가 없습니다. 검색어를 수정해 보세요.") +
    (failed ? " · 로컬 색인 조회 실패" : "");
  const questionResults = document.createDocumentFragment();
  for (const {question, best, book, match} of ranked) {
    if (question) {
      const label = searchResultLabel(book, question.number, question.title);
      const endPage = question.page + Math.max(0, question.pages.length - 1);
      const body = question.pages[best?.i ?? 0] || "";
      const offset = body.toLowerCase().indexOf(best?.hits[0] ?? "");
      const start = Math.max(0, offset - 45);
      const preview = (start ? "…" : "") + body.slice(start, start + 100) +
        (body.length > start + 100 ? "…" : "");
      appendResult(book.kind === "questions" ? questionResults : results, label, preview, () => openViewer(book, question.page, endPage, question.page, question.title));
      continue;
    }
    const label = searchResultLabel(book, match.number, match.title);
    const {start, end} = match.startPage && match.endPage
      ? {start: match.startPage, end: match.endPage}
      : containingPageRange(book, match.page);
    appendResult(book.kind === "questions" ? questionResults : results, label, match.hits.join(", ") + " · " + match.preview,
      () => openViewer(book, start, end, match.page, match.title));
  }
  results.prepend(questionResults);
}

searchForm.addEventListener("submit", event => {
  event.preventDefault();
  if (openPageReference(searchInput.value, {fromSearch: true})) return;
  showResults();
});
searchInput.addEventListener("input", () => {
  captionAnalysis?.abort();
  captionQuery = null;
});

function openViewer(book, start, end = start, focus = start, title = "") {
  const current = {book, start, end, title};
  const relatedBooks = new Map(selectedBooks().map(item => [item.kind, item]));
  relatedBooks.set(book.kind, book);
  const entries = new Map();
  for (const item of [current, ...relatedBudgetPages(relatedBooks, current)]) {
    const key = [item.book.kind, item.start, item.end, item.book.kind === "questions" ? item.title : ""].join(":");
    entries.set(key, entries.has(key) && !item.title ? entries.get(key) : item);
  }
  const order = ["budget", "bill", "questions", "receipt"];
  const links = [...entries.values()].sort((a, b) => order.indexOf(a.book.kind) - order.indexOf(b.book.kind) || a.start - b.start);
  const questionLinks = links.filter(item => item.book.kind === "questions");
  const isCurrent = item => item.book === book && item.start === start && item.end === end &&
    (book.kind !== "questions" || item.title === title);
  const selectLink = item => showPdfRange(item.book, item.start, item.end, isCurrent(item) ? focus : item.start, item.title);
  viewerTabs.replaceChildren();
  let questionPicker = null;
  if (questionLinks.length > 1) {
    questionPicker = document.createElement("select");
    questionPicker.className = "viewer-question-picker";
    questionPicker.setAttribute("aria-label", "관련 예상질의 선택");
    const prompt = new Option("예상질의 " + questionLinks.length + "건", "");
    prompt.disabled = true;
    questionPicker.append(prompt, ...questionLinks.map((item, index) =>
      new Option((item.title || "예상질의") + " (PDF " + item.start + "쪽)", String(index))
    ));
    const selected = questionLinks.findIndex(isCurrent);
    questionPicker.value = selected < 0 ? "" : String(selected);
    questionPicker.addEventListener("change", () => {
      for (const tab of viewerTabs.querySelectorAll("button")) tab.setAttribute("aria-pressed", "false");
      selectLink(questionLinks[Number(questionPicker.value)]);
    });
  }
  for (const item of links) {
    if (questionPicker && item.book.kind === "questions") continue;
    const button = document.createElement("button");
    button.type = "button";
    const multiple = links.some(other => other !== item && other.book.kind === item.book.kind);
    button.textContent = bookKinds[item.book.kind] + (multiple ? " · " + (item.title || item.start + "쪽") : "");
    button.setAttribute("aria-pressed", String(isCurrent(item)));
    button.addEventListener("click", () => {
      for (const tab of viewerTabs.querySelectorAll("button")) tab.setAttribute("aria-pressed", String(tab === button));
      if (questionPicker) questionPicker.value = "";
      selectLink(item);
    });
    viewerTabs.append(button);
  }
  if (questionPicker) viewerTabs.append(questionPicker);
  viewerTabs.hidden = links.length < 2;
  showPdfRange(book, start, end, focus, title);
  if (window.matchMedia("(max-width: 1000px)").matches) viewerPage.scrollIntoView({block: "nearest"});
}

function openPageReference(text, options) {
  const reference = pageReference(text, options);
  if (!reference) return false;
  const revision = ++searchRevision;
  results.replaceChildren();
  searchStatus.textContent = "원문 쪽 확인 중";
  Promise.all([materialsReady, browserBooksReady]).then(() => {
    if (revision === searchRevision) showPageReference(reference);
  });
  return true;
}

function showPageReference(reference) {
  const {printed, kind, physical} = reference;
  const sources = selectedBooks()
    .filter(book => !kind || book.kind === kind)
    .sort((a, b) => Number(b.kind === "questions") - Number(a.kind === "questions"));
  const matches = sources.flatMap(book => (physical ? [printed] : locatePrintedPage(book, printed))
    .filter(page => !book.pageCount || page <= book.pageCount).map(page => ({
    book, page, ...containingPageRange(book, page),
  })));
  if (!matches.length) {
    searchStatus.textContent = !sources.length ? "해당 종류의 PDF를 등록하세요." :
      "등록한 자료에서 " + printed + "쪽을 확인하지 못했습니다. 기존 PDF는 다시 등록해 보세요.";
    return true;
  }
  searchStatus.textContent = matches.length === 1 ? printed + "쪽을 열었습니다." :
    printed + "쪽이 여러 곳에 있습니다. 자료를 선택하세요.";
  for (const {book, page, start, end} of matches) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "open-page";
    button.textContent = bookKinds[book.kind] + " · PDF " + formatRange(start, end) + "쪽";
    button.addEventListener("click", () => openViewer(book, start, end, page));
    const row = document.createElement("div");
    row.append(button);
    results.append(row);
  }
  if (matches.length === 1) {
    const {book, start, end, page} = matches[0];
    openViewer(book, start, end, page);
  }
  return true;
}

async function searchCaption(id) {
  captionAnalysis?.abort();
  rowsById.get(selectedId)?.text.setAttribute("aria-pressed", "false");
  selectedId = id;
  rowsById.get(id)?.text.setAttribute("aria-pressed", "true");
  const rows = [...rowsById.values()].map(row => row.subtitle);
  const clicked = rowsById.get(id)?.subtitle.message ?? "";
  captionQuery = null;
  if (pageReference(clicked)) {
    searchInput.value = clicked;
    openPageReference(clicked);
    return;
  }
  const index = rows.findIndex(row => row.id === id);
  if (index < 0) return;
  const controller = new AbortController();
  captionAnalysis = controller;
  const revision = ++searchRevision;
  results.replaceChildren();
  searchStatus.textContent = "한국어 자막 분석 중";
  const clickedRow = rows[index];
  const time = Date.parse(clickedRow.received_at);
  const next = rows[index + 1];
  const project = captionProjectName(clicked) || (/(?:^|\s)소관\s*$/u.test(clicked) && next &&
    Math.abs(Date.parse(next.received_at) - time) <= 30000
    ? captionProjectName(clicked + " " + next.message) : "");
  if (project) {
    captionAnalysis = null;
    searchInput.value = project;
    captionQuery = {value: project, project, terms: [project.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase()], locations: []};
    return showResults();
  }
  const context = [rows[index], ...rows.slice(Math.max(0, index - 2), index).reverse()
    .filter(row => Math.abs(time - Date.parse(row.received_at)) <= 30000)];
  const fallback = captionTerms(rows, id);
  let terms = fallback;
  try {
    const response = await fetch("/api/caption-keywords", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(context.map(row => row.message.slice(0, 1200))),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    });
    if (response.ok) {
      const {keywords} = await response.json();
      const extracted = morphologyCaptionTerms(context, keywords);
      if (extracted.length) terms = extracted;
    }
  } catch {
    // Keep the original search available even when the optional model cannot load.
  }
  if (controller.signal.aborted || revision !== searchRevision) return;
  captionAnalysis = null;
  searchInput.value = terms.join(" ");
  captionQuery = {
    value: searchInput.value,
    terms,
    locations: terms.filter(isCaptionLocation),
    fallback,
  };
  showResults();
}

broadcast.addEventListener("change", () => {
  choice = broadcast.value;
  clearCaptions();
  meetingId = null;
  revision = 0;
  lastActivity = 0;
});

function updateBroadcasts(available, meeting) {
  const options = [{id: "", title: !choice && meeting ? meeting.title + " (자동 선택)" : "자동 선택 (교육위원회 우선)"}, ...available];
  if (choice && !available.some((item) => item.id === choice)) {
    options.push({id: choice, title: (meeting?.title ?? "선택한 회의") + " · 방송 종료 또는 대기"});
  }
  const signature = JSON.stringify(options);
  if (signature === optionSignature) return;
  optionSignature = signature;
  broadcast.replaceChildren(...options.map((item) => new Option(item.title, item.id)));
  broadcast.value = choice;
}

function renderMarks(marks) {
  const signature = JSON.stringify(marks);
  if (markSignature === signature) return;
  markSignature = signature;
  const clearIds = new Set(marks.map((mark) => mark.clear_id));
  for (const [id, row] of rowsById) {
    const clear = clearIds.has(id);
    row.item.classList.toggle("question", marks.some((mark) => id >= mark.start_id && id <= mark.end_id));
    row.item.classList.toggle("clear-point", clear);
    row.marker.textContent = clear ? "답변 요구 확인" : "";
  }
}

function clearCaptions() {
  captionAnalysis?.abort();
  searchRevision++;
  captionQuery = null;
  rowsById.clear();
  captions.replaceChildren();
  empty.hidden = false;
  markSignature = "";
  selectedId = null;
  searchInput.value = "";
  results.replaceChildren();
  searchStatus.textContent = "";
}

function renderCaption(subtitle) {
  let row = rowsById.get(subtitle.id);
  if (!row) {
    const item = document.createElement("li");
    const label = document.createElement("small");
    const text = document.createElement("button");
    text.type = "button";
    text.className = "caption-search";
    text.setAttribute("aria-pressed", "false");
    text.addEventListener("click", () => searchCaption(subtitle.id));
    const marker = document.createElement("small");
    const left = document.createElement("div");
    left.append(label, document.createElement("br"), marker);
    item.append(left, text);
    captions.append(item);
    row = {item, label, text, marker};
    rowsById.set(subtitle.id, row);
  }

  row.subtitle = subtitle;
  row.text.textContent = subtitle.message;
  row.item.classList.toggle("pending", subtitle.completed === 0);
  const received = new Date(subtitle.received_at);
  const suffix = subtitle.completed === 0 ? "\n갱신 중" : "";
  row.label.textContent = timeFormat.format(received) + suffix;
  lastActivity = Math.max(lastActivity, received.getTime());
  revision = Math.max(revision, subtitle.revision);
  empty.hidden = true;
}

async function refreshCaptions() {
  try {
    if (csvGroups) return;
    const requestedMode = modeVersion;
    const requested = choice;
    const query = new URLSearchParams({selected: requested, meeting: meetingId ?? "", after: revision});
    const response = await fetch("/api/captions?" + query, {signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error(response.status);
    const update = await response.json();
    if (requested !== choice || requestedMode !== modeVersion) return;
    updateBroadcasts(update.available, update.meeting);
    const nextMeetingId = update.meeting?.id ?? null;
    if (nextMeetingId !== meetingId) {
      clearCaptions();
      meetingId = nextMeetingId;
      revision = 0;
      lastActivity = 0;
    }
    const wasAtBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
    for (const subtitle of update.captions) renderCaption(subtitle);
    renderMarks(update.questionMarks);
    if (wasAtBottom && update.captions.length) feed.scrollTop = feed.scrollHeight;
    const waiting = update.state === "connected" && Date.now() - lastActivity > 20_000;
    const status = waiting ? "연결됨 · 새 자막 대기 중" : statusText[update.state];
    if (statusLabel.textContent !== status) statusLabel.textContent = status;
  } catch {
    if (!csvGroups) statusLabel.textContent = "로컬 서버 연결 지연 · 다시 확인 중";
  } finally {
    setTimeout(refreshCaptions, 1000);
  }
}

refreshCaptions();
