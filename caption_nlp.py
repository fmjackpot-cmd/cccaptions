"""Local Korean noun and compound extraction for caption search."""

from collections import Counter
from functools import lru_cache
from threading import Lock
from unicodedata import normalize


NOUN_TAGS = {"NNG", "NNP", "SL", "XR"}
STOP_NOUNS = set(
    "말씀 질문 질의 답변 위원 의원 위원장 교육장 교육감 과장 국장 "
    "자료 부분 내용 관련 사항 상황 이유 경우 생각 사람 계획 현황 "
    "이번 작년 올해 내년 당시 지금 요번 정도 일단 하나 거기 여기 우리 "
    "사업 지원 예산 운영 편성 확인 반영 비용 금액 단가 필요 문제 "
    "예외 발생 처리 협의 적극 증가 상대 변화 시기 총괄 담당 예산액 사업비".split()
)
_lock = Lock()


@lru_cache(maxsize=1)
def _analyzer():
    from kiwipiepy import Kiwi
    from kiwipiepy_model import get_model_path

    return Kiwi(num_workers=1, model_path=get_model_path())


def _keywords(text, tokens):
    counts = Counter()
    weights = {}
    units = []
    current = []

    def add(word, weight):
        if len(word) < 2:
            return
        counts[word] += 1
        weights[word] = max(weight, weights.get(word, 0))

    def finish_unit():
        if not current:
            return
        compound = "".join(word for word, _, _ in current)
        if len(current) > 1:
            if len(compound) <= 16:
                add(compound, 11)
            for first, second in zip(current, current[1:]):
                add(first[0] + second[0], 7)
        units.append((compound, current[0][1], current[-1][2]))
        current.clear()

    previous_unit = None
    for token in tokens:
        word = token.form.lower()
        tag = token.tag.split("-", 1)[0]
        if tag not in NOUN_TAGS or word in STOP_NOUNS or not word.isalnum():
            finish_unit()
            # Particles, verbs and punctuation separate noun phrases.
            units.append(None)
            continue
        start, end = token.start, token.start + token.len
        add(word, 5 if tag == "NNP" else 3)
        if current and current[-1][2] != start:
            finish_unit()
        current.append((word, start, end))
    finish_unit()
    for unit in units:
        if unit and previous_unit:
            first, _, first_end = previous_unit
            second, second_start, _ = unit
            if 2 <= len(first) <= 4 and 2 <= len(second) <= 4 and text[first_end:second_start].isspace():
                add(first + second, 8)
        previous_unit = unit
    return sorted(weights, key=lambda word: (-(weights[word] + min(2, counts[word] - 1)), -len(word)))[:16]


def analyze_captions(texts):
    # Use one local model across all request threads.
    with _lock:
        analyzer = _analyzer()
        result = []
        for value in texts:
            text = normalize("NFKC", value)
            result.append(_keywords(text, analyzer.tokenize(text, normalize_coda=True)))
        return result
