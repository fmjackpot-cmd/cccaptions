"""Local Korean noun and compound extraction for caption search."""

import hashlib
import shutil
import sys
import tarfile
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen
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


MODEL_URL = (
    "https://files.pythonhosted.org/packages/59/f0/"
    "b6f20a1043b540dc4dca0e9555786788c7b7a9ae53a2150a264e15948ac7/"
    "kiwipiepy_model-0.25.0.tar.gz"
)
MODEL_HASH = "a0636ca58dd1b058747dff5199f3e90e21c92822abb805cc0786895896e59bef"
MODEL_SIZE = 87880618
MODEL_FILES = {
    "combiningRule.txt", "cong.mdl", "contraction.dict", "default.dict", "dialect.dict",
    "extract.mdl", "multi.dict", "nounchr.mdl", "sj.morph", "typo.dict",
}


def download_model(storage):
    target = storage / "models" / "kiwi-0.25.0"
    if target.is_dir() and all((target / name).is_file() for name in MODEL_FILES):
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    print("Downloading the Kiwi Korean model (first run, approximately 88 MB)...", flush=True)
    with TemporaryDirectory(dir=target.parent) as temporary:
        archive = Path(temporary) / "model.tar.gz"
        digest = hashlib.sha256()
        size = 0
        with urlopen(MODEL_URL, timeout=30) as response, archive.open("wb") as output:
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > MODEL_SIZE:
                    raise ValueError("Unexpected Kiwi model size")
                digest.update(chunk)
                output.write(chunk)
        if size != MODEL_SIZE or digest.hexdigest() != MODEL_HASH:
            raise ValueError("Kiwi model verification failed")
        staged = Path(temporary) / "model"
        staged.mkdir()
        with tarfile.open(archive, "r:gz") as package:
            for name in MODEL_FILES:
                member = package.getmember("kiwipiepy_model-0.25.0/kiwipiepy_model/" + name)
                with package.extractfile(member) as source, (staged / name).open("wb") as output:
                    shutil.copyfileobj(source, output)
        try:
            staged.rename(target)
        except OSError:
            if not all((target / name).is_file() for name in MODEL_FILES):
                raise
    print("Kiwi Korean model is ready.", flush=True)
    return target


@lru_cache(maxsize=1)
def _analyzer(storage=None):
    from kiwipiepy import Kiwi

    if getattr(sys, "frozen", False) and storage is not None:
        model_path = download_model(storage)
    else:
        from kiwipiepy_model import get_model_path
        model_path = get_model_path()
    return Kiwi(num_workers=1, model_path=str(model_path))


def warm_up(storage):
    if getattr(sys, "frozen", False):
        try:
            with _lock:
                _analyzer(storage)
        except (ImportError, OSError, RuntimeError, ValueError, KeyError, tarfile.TarError) as error:
            print(f"Kiwi model setup failed; caption search will retry: {error}", flush=True)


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


def analyze_captions(texts, storage=None):
    # Use one local model across all request threads.
    with _lock:
        analyzer = _analyzer(storage)
        result = []
        for value in texts:
            text = normalize("NFKC", value)
            result.append(_keywords(text, analyzer.tokenize(text, normalize_coda=True)))
        return result
