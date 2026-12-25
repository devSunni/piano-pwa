#!/usr/bin/env python3
"""
PIANOMONICA -> piano-pwa Lightweight Practice Song Extractor & MIDI Converter

Extracts verified pedagogical 2-hand arrangements (RH/LH note timings, chords,
finger numbers, Korean solfege labels, killer sections, and tips) from the
PIANOMONICA curriculum scripts into a compact, 100%-offline JS dataset for
devSunni/piano-pwa (`data/pianomonica-songs.js`).

Also supports appending any standalone Standard MIDI (.mid) file (Format 0 or 1)
directly into the dataset for future songs.

Usage:
  # Rebuild full curated catalog from PIANOMONICA repo:
  python scripts/extract-pianomonica-songs.py ^
    --pianomonica-dir "C:\\Users\\yangs\\OneDrive\\문서\\PIANOMONICA"

  # Append a new standalone MIDI track to existing data/pianomonica-songs.js:
  python scripts/extract-pianomonica-songs.py ^
    --add-midi "C:\\Users\\yangs\\OneDrive\\문서\\PIANOMONICA\\public\\midi\\concours\\bach-bwv846-prelude.mid" ^
    --id "AC_03" ^
    --title "Prelude in C Major, BWV 846 (바흐 평균율 1번 프렐류드)" ^
    --composer "J. S. Bach" ^
    --category "classic" ^
    --difficulty 2 ^
    --key-sig "C Major" ^
    --split-midi 60
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import struct
import sys
import types
from typing import Any, Dict, List, Optional, Tuple


DEFAULT_PIANOMONICA_DIR = r"C:\Users\yangs\OneDrive\문서\PIANOMONICA"
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT_PATH = os.path.join(REPO_ROOT, "data", "pianomonica-songs.js")

CATEGORIES = [
    {"id": "all", "label": "전체", "icon": "🎹"},
    {"id": "carol", "label": "크리스마스 캐롤", "icon": "🎄"},
    {"id": "classic", "label": "성인 감성 클래식", "icon": "🌙"},
    {"id": "ballad", "label": "발라드·OST", "icon": "❄️"},
    {"id": "elementary", "label": "초등 커리큘럼", "icon": "🏆"},
]

CATEGORY_LABELS = {c["id"]: c["label"] for c in CATEGORIES if c["id"] != "all"}

NOTE_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
SOLFEGE_KO = ["도", "도#", "레", "레#", "미", "파", "파#", "솔", "솔#", "라", "라#", "시"]


def midi_from_name(name: str) -> int:
    s = name.strip()
    base = NOTE_PC[s[0].upper()]
    idx = 1
    if idx < len(s) and s[idx] in "#b":
        base += 1 if s[idx] == "#" else -1
        idx += 1
    octave = int(s[idx:])
    return (octave + 1) * 12 + base


def round_beat(val: float) -> float:
    r = round(float(val), 3)
    return int(r) if abs(r - round(r)) < 1e-6 else r


def pattern_to_events(pattern: List[Tuple[str, float, str]]) -> Tuple[List[List[Any]], float, List[int]]:
    """Convert [(note_or_chord_or_R, beats, label), ...] into compact [[beat, dur, midiOrArr, label], ...]."""
    events: List[List[Any]] = []
    all_midis: List[int] = []
    cursor = 0.0
    for item, beats, label in pattern:
        dur = float(beats)
        if item != "R":
            midis = sorted({midi_from_name(tok) for tok in item.split("+") if tok.strip()})
            if midis:
                all_midis.extend(midis)
                val: Any = midis[0] if len(midis) == 1 else midis
                lbl = (label or "").strip()
                events.append([round_beat(cursor), round_beat(dur), val, lbl])
        cursor += dur
    return events, round_beat(cursor), all_midis


def find_subseq_span(
    full_pat: List[Tuple[str, float, str]],
    sub_pat: List[Tuple[str, float, str]],
) -> Optional[Tuple[float, float]]:
    n = len(sub_pat)
    if n == 0 or n > len(full_pat):
        return None
    for i in range(len(full_pat) - n + 1):
        if full_pat[i : i + n] == sub_pat:
            start = round_beat(sum(b for _, b, _ in full_pat[:i]))
            end = round_beat(sum(b for _, b, _ in full_pat[: i + n]))
            return (start, end)
    return None


def make_song_record(
    *,
    song_id: str,
    category: str,
    title: str,
    composer: str,
    difficulty: int,
    difficulty_label: str,
    key_sig: str,
    time_sig: List[int],
    bpm: int,
    voice: str,
    rh_events: List[List[Any]],
    lh_events: List[List[Any]],
    total_beats: float,
    tips: List[str],
    sections: Optional[List[Dict[str, Any]]] = None,
    source_ref: str = "",
) -> Dict[str, Any]:
    def get_range(evs: List[List[Any]]) -> List[int]:
        ms: List[int] = []
        for ev in evs:
            v = ev[2]
            if isinstance(v, list):
                ms.extend(v)
            else:
                ms.append(int(v))
        return [min(ms), max(ms)] if ms else [60, 72]

    rh_range = get_range(rh_events)
    lh_range = get_range(lh_events)

    if not sections:
        sections = [{"id": "full", "label": "전곡", "startBeat": 0, "endBeat": total_beats}]

    return {
        "id": song_id,
        "code": song_id,
        "category": category,
        "categoryLabel": CATEGORY_LABELS[category],
        "title": title,
        "composer": composer,
        "difficulty": difficulty,
        "difficultyLabel": difficulty_label,
        "keySig": key_sig,
        "timeSig": time_sig,
        "bpm": int(round(bpm)),
        "totalBeats": round_beat(total_beats),
        "voice": voice,
        "rhRange": rh_range,
        "lhRange": lh_range,
        "sections": sections,
        "tips": tips,
        "sourceRef": source_ref,
        "rh": rh_events,
        "lh": lh_events,
    }


def load_py_module(name: str, file_path: str):
    spec = importlib.util.spec_from_file_location(name, file_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load module from {file_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def extract_from_pianomonica(pm_dir: str, include_ballad: bool = False) -> List[Dict[str, Any]]:
    scripts_dir = os.path.join(pm_dir, "scripts")
    if not os.path.isdir(scripts_dir):
        raise FileNotFoundError(f"PIANOMONICA scripts directory not found: {scripts_dir}")

    # Stub optional TTS dependency so script imports stay lightweight & offline
    if "edge_tts" not in sys.modules:
        sys.modules["edge_tts"] = types.ModuleType("edge_tts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)

    cc = load_py_module("pm_carol_base", os.path.join(scripts_dir, "build-carol-curriculum.py"))
    cb = load_py_module("pm_carol_batch", os.path.join(scripts_dir, "build-carol-batch.py"))
    ac1 = load_py_module("pm_ac01", os.path.join(scripts_dir, "build-adult-classic-curriculum.py"))
    ac2 = load_py_module("pm_ac02", os.path.join(scripts_dir, "build-ac02-canon.py"))
    kb1 = load_py_module("pm_kb01", os.path.join(scripts_dir, "build-kb01-snow-flower.py")) if include_ballad else None
    e1 = load_py_module("pm_easy1", os.path.join(scripts_dir, "build-easy-concours-shorts.py"))
    e2 = load_py_module("pm_easy2", os.path.join(scripts_dir, "build-easy-concours-shorts-v2.py"))
    e3 = load_py_module("pm_easy3", os.path.join(scripts_dir, "build-easy-concours-shorts-v3.py"))

    songs: List[Dict[str, Any]] = []

    # ------------------------------------------------------------------
    # 1. Christmas Carols (XM_01 ~ XM_10)
    # ------------------------------------------------------------------
    xm01_score = cc.get_xm01_score()
    rh01, beats01, _ = pattern_to_events(xm01_score["full_rh"])
    lh01, _, _ = pattern_to_events(xm01_score["full_lh"])
    songs.append(
        make_song_record(
            song_id="XM_01",
            category="carol",
            title="Jingle Bells (징글벨 · 흰 눈 사이로)",
            composer="James Lord Pierpont",
            difficulty=1,
            difficulty_label="입문 · C장조",
            key_sig="C Major",
            time_sig=[2, 4],
            bpm=116,
            voice="grand",
            rh_events=rh01,
            lh_events=lh01,
            total_beats=beats01,
            sections=[
                {"id": "full", "label": "전곡 (1절+후렴)", "startBeat": 0, "endBeat": 64},
                {"id": "verse", "label": "1절 (흰 눈 사이로)", "startBeat": 0, "endBeat": 32},
                {"id": "killer", "label": "핵심 (1절→후렴 연결)", "startBeat": 24, "endBeat": 48},
                {"id": "chorus", "label": "후렴 (종소리 울려라)", "startBeat": 32, "endBeat": 64},
            ],
            tips=[
                "오른손 5음 자리(도5·레5·미5·파5·솔5 = 1·2·3·4·5)를 유지하면 쉽게 연결돼요.",
                "1절 끝 '흥겨워서 소리 높여'에서 후렴 '종소리 울려라'로 이어지는 24~48박 구간을 집중 연습해 보세요.",
            ],
            source_ref="scripts/build-carol-curriculum.py (XM_01_Jingle_Bells.mid)",
        )
    )

    carol_meta: Dict[str, Dict[str, Any]] = {
        "XM_02": {
            "title": "We Wish You a Merry Christmas (크리스마스 축하 캐롤)",
            "composer": "Traditional English Carol",
            "difficulty": 1,
            "difficulty_label": "입문 · C장조",
            "key_sig": "C Major",
            "time_sig": [3, 4],
        },
        "XM_03": {
            "title": "Silent Night (고요한 밤 거룩한 밤)",
            "composer": "Franz Xaver Gruber",
            "difficulty": 1,
            "difficulty_label": "입문 · C장조",
            "key_sig": "C Major",
            "time_sig": [3, 4],
        },
        "XM_04": {
            "title": "Joy to the World (기쁘다 구주 오셨네)",
            "composer": "Lowell Mason / G. F. Handel",
            "difficulty": 2,
            "difficulty_label": "초급 · C장조",
            "key_sig": "C Major",
            "time_sig": [2, 4],
        },
        "XM_05": {
            "title": "Deck the Halls (크리스마스 캐롤)",
            "composer": "Traditional Welsh Carol",
            "difficulty": 2,
            "difficulty_label": "초급 · C장조",
            "key_sig": "C Major",
            "time_sig": [4, 4],
        },
        "XM_06": {
            "title": "Angels We Have Heard on High (천사들의 노래가 · 글로리아)",
            "composer": "Traditional French Carol",
            "difficulty": 2,
            "difficulty_label": "초급 · C장조",
            "key_sig": "C Major",
            "time_sig": [4, 4],
        },
        "XM_07": {
            "title": "Carol of the Bells (종소리의 캐롤 · 나 홀로 집에 OST)",
            "composer": "Mykola Leontovych",
            "difficulty": 2,
            "difficulty_label": "초급 · A단조",
            "key_sig": "A Minor",
            "time_sig": [3, 4],
        },
        "XM_08": {
            "title": "The Nutcracker — March (호두까기 인형 행진곡 · 차이콥스키)",
            "composer": "P. I. Tchaikovsky",
            "difficulty": 2,
            "difficulty_label": "초급 · G장조",
            "key_sig": "G Major",
            "time_sig": [4, 4],
        },
        "XM_09": {
            "title": "Dance of the Sugar Plum Fairy (사탕요정의 춤 · 차이콥스키)",
            "composer": "P. I. Tchaikovsky",
            "difficulty": 3,
            "difficulty_label": "초중급 · E단조",
            "key_sig": "E Minor",
            "time_sig": [2, 4],
        },
        "XM_10": {
            "title": "Greensleeves (푸른 옷소매 · 영국 전통 캐롤)",
            "composer": "Traditional English",
            "difficulty": 3,
            "difficulty_label": "초중급 · A단조",
            "key_sig": "A Minor",
            "time_sig": [3, 4],
        },
    }

    carol_cfgs = cb.get_song_configs()
    for code in ["XM_02", "XM_03", "XM_04", "XM_05", "XM_06", "XM_07", "XM_08", "XM_09", "XM_10"]:
        cfg = carol_cfgs[code]
        meta = carol_meta[code]
        rh_ev, total_b, _ = pattern_to_events(cfg["full_rh"])
        lh_ev, _, _ = pattern_to_events(cfg["full_lh"])
        sections = [{"id": "full", "label": "전곡", "startBeat": 0, "endBeat": total_b}]
        killer_span = find_subseq_span(cfg["full_rh"], cfg.get("killer_rh", []))
        if killer_span and (killer_span[0] > 0 or killer_span[1] < total_b):
            killer_label = (cfg.get("killer_name") or "집중 구간").replace("파라랄라라 ", "").replace("파라랄라라", "").strip()
            sections.append(
                {
                    "id": "killer",
                    "label": f"핵심 ({killer_label})",
                    "startBeat": killer_span[0],
                    "endBeat": killer_span[1],
                }
            )
        tips = [desc for _, desc in cfg.get("briefing_points", [])[:3]]
        songs.append(
            make_song_record(
                song_id=code,
                category="carol",
                title=meta["title"],
                composer=meta["composer"],
                difficulty=meta["difficulty"],
                difficulty_label=meta["difficulty_label"],
                key_sig=meta["key_sig"],
                time_sig=meta["time_sig"],
                bpm=cfg["bpm"],
                voice="musicbox" if code == "XM_09" else "grand",
                rh_events=rh_ev,
                lh_events=lh_ev,
                total_beats=total_b,
                sections=sections,
                tips=tips,
                source_ref=f"scripts/build-carol-batch.py ({cfg.get('midi_filename', '')})",
            )
        )

    # ------------------------------------------------------------------
    # 2. Adult Emotional Classics (AC_01 ~ AC_02)
    # ------------------------------------------------------------------
    ac01_cfg = ac1.get_ac01_config()
    rh_ac1, b_ac1, _ = pattern_to_events(ac01_cfg["full_rh"])
    lh_ac1, _, _ = pattern_to_events(ac01_cfg["full_lh"])
    songs.append(
        make_song_record(
            song_id="AC_01",
            category="classic",
            title="Gymnopédie No. 1 (에릭 사티 짐노페디 1번)",
            composer="Erik Satie",
            difficulty=2,
            difficulty_label="성인 초급 · D장조",
            key_sig="D Major",
            time_sig=[3, 4],
            bpm=ac01_cfg["bpm"],
            voice="grand",
            rh_events=rh_ac1,
            lh_events=lh_ac1,
            total_beats=b_ac1,
            sections=[
                {"id": "full", "label": "전곡 (32마디)", "startBeat": 0, "endBeat": b_ac1},
                {"id": "killer", "label": "핵심 (테마 A · GM7↔DM7)", "startBeat": 12, "endBeat": 30},
                {"id": "section_b", "label": "중반부 (모달 B 구간)", "startBeat": 54, "endBeat": 78},
            ],
            tips=[desc for _, desc in ac01_cfg.get("briefing_points", [])[:3]],
            source_ref="scripts/build-adult-classic-curriculum.py (AC_01_Satie_Gymnopedie_No1.mid)",
        )
    )

    ac02_cfg = ac2.get_ac02_config()
    rh_ac2, b_ac2, _ = pattern_to_events(ac02_cfg["full_rh"])
    lh_ac2, _, _ = pattern_to_events(ac02_cfg["full_lh"])
    songs.append(
        make_song_record(
            song_id="AC_02",
            category="classic",
            title="Canon in D (파헬벨 캐논 D장조)",
            composer="Johann Pachelbel",
            difficulty=2,
            difficulty_label="성인 초급 · D장조",
            key_sig="D Major",
            time_sig=[4, 4],
            bpm=ac02_cfg["bpm"],
            voice="grand",
            rh_events=rh_ac2,
            lh_events=lh_ac2,
            total_beats=b_ac2,
            sections=[
                {"id": "full", "label": "전곡 (5개 변주)", "startBeat": 0, "endBeat": b_ac2},
                {"id": "theme", "label": "1변주 (기본 선율)", "startBeat": 0, "endBeat": 16},
                {"id": "killer", "label": "핵심 (8분음표 캐스케이드)", "startBeat": 32, "endBeat": 48},
            ],
            tips=[desc for _, desc in ac02_cfg.get("briefing_points", [])[:3]],
            source_ref="scripts/build-ac02-canon.py (AC_02_Pachelbel_Canon_in_D.mid)",
        )
    )

    # ------------------------------------------------------------------
    # 3. Optional Emotional Ballad / OST (opt-in via --include-ballad;
    #    excluded from public GitHub Pages default for 100% Public Domain safety)
    # ------------------------------------------------------------------
    if include_ballad and kb1 is not None:
        kb01_cfg = kb1.get_kb01_config()
        rh_kb1, b_kb1, _ = pattern_to_events(kb01_cfg["full_rh"])
        lh_kb1, _, _ = pattern_to_events(kb01_cfg["full_lh"])
        songs.append(
            make_song_record(
                song_id="KB_01",
                category="ballad",
                title="Snow Flower (눈의 꽃 · 박효신 / C장조 편곡)",
                composer="Ryoki Matsumoto / PIANO MONICA Arr.",
                difficulty=2,
                difficulty_label="성인 초급 · C장조",
                key_sig="C Major",
                time_sig=[4, 4],
                bpm=kb01_cfg["bpm"],
                voice="grand",
                rh_events=rh_kb1,
                lh_events=lh_kb1,
                total_beats=b_kb1,
                sections=[
                    {"id": "full", "label": "전곡 (인트로+1절+후렴)", "startBeat": 0, "endBeat": b_kb1},
                    {"id": "intro", "label": "인트로 (4마디)", "startBeat": 0, "endBeat": 16},
                    {"id": "killer", "label": "핵심 (후렴 하이라이트)", "startBeat": 48, "endBeat": 80},
                ],
                tips=[desc for _, desc in kb01_cfg.get("briefing_points", [])[:3]],
                source_ref="scripts/build-kb01-snow-flower.py (KB_01_Snow_Flower_C_Major.mid)",
            )
        )

    # ------------------------------------------------------------------
    # 4. Elementary Concours Curriculum (EL_01 ~ EL_10)
    #    Uses the verified easy-concours-shorts v1/v2/v3 full-piece segments
    #    (skipping 08-canon & 11-satie which have fuller 32-bar versions in AC_01/AC_02)
    # ------------------------------------------------------------------
    easy_meta: Dict[str, Dict[str, Any]] = {
        "01-easy-fur-elise": {
            "id": "EL_01",
            "title": "Für Elise, WoO 59 (엘리제를 위하여 · 베토벤)",
            "composer": "L. v. Beethoven",
            "difficulty": 1,
            "difficulty_label": "초등 입문 · A단조",
            "key_sig": "A Minor",
            "time_sig": [3, 8],
        },
        "02-easy-mozart-k545": {
            "id": "EL_02",
            "title": "Piano Sonata No. 16, K. 545 (모차르트 소나타 K.545)",
            "composer": "W. A. Mozart",
            "difficulty": 2,
            "difficulty_label": "초등 초급 · C장조",
            "key_sig": "C Major",
            "time_sig": [4, 4],
        },
        "03-easy-bach-minuet-g": {
            "id": "EL_03",
            "title": "Minuet in G Major, BWV Anh. 114 (바흐 미뉴에트 G장조)",
            "composer": "Christian Petzold (J. S. Bach)",
            "difficulty": 1,
            "difficulty_label": "초등 입문 · G장조",
            "key_sig": "G Major",
            "time_sig": [3, 4],
        },
        "04-easy-burgmuller-arabesque": {
            "id": "EL_04",
            "title": "Arabesque, Op. 100 No. 2 (부르크뮐러 아라베스크)",
            "composer": "J. F. F. Burgmüller",
            "difficulty": 2,
            "difficulty_label": "초등 초급 · A단조",
            "key_sig": "A Minor",
            "time_sig": [2, 4],
        },
        "05-easy-clementi-op36-1": {
            "id": "EL_05",
            "title": "Sonatina Op. 36 No. 1 (클레멘티 소나티네 1번)",
            "composer": "Muzio Clementi",
            "difficulty": 2,
            "difficulty_label": "초등 초급 · C장조",
            "key_sig": "C Major",
            "time_sig": [4, 4],
        },
        "06-easy-schumann-happy-farmer": {
            "id": "EL_06",
            "title": "The Happy Farmer, Op. 68 No. 10 (슈만 즐거운 농부)",
            "composer": "Robert Schumann",
            "difficulty": 2,
            "difficulty_label": "초등 초급 · F장조",
            "key_sig": "F Major",
            "time_sig": [4, 4],
        },
        "07-easy-mozart-turkish-march": {
            "id": "EL_07",
            "title": "Turkish March, K. 331 (모차르트 터키 행진곡)",
            "composer": "W. A. Mozart",
            "difficulty": 3,
            "difficulty_label": "초등 중급 · A단조",
            "key_sig": "A Minor",
            "time_sig": [2, 4],
        },
        "09-easy-chopin-minute-waltz": {
            "id": "EL_08",
            "title": "Minute Waltz, Op. 64 No. 1 (쇼팽 강아지 왈츠 · 쉬운 C장조)",
            "composer": "Frédéric Chopin",
            "difficulty": 2,
            "difficulty_label": "초등 초급 · C장조",
            "key_sig": "C Major",
            "time_sig": [3, 4],
        },
        "10-easy-beethoven-moonlight": {
            "id": "EL_09",
            "title": "Moonlight Sonata 1st Mov., Op. 27 No. 2 (베토벤 월광 소나타 1악장)",
            "composer": "L. v. Beethoven",
            "difficulty": 3,
            "difficulty_label": "초중급 · C#단조",
            "key_sig": "C# Minor",
            "time_sig": [4, 4],
        },
        "12-easy-mozart-twinkle": {
            "id": "EL_10",
            "title": "Twinkle Variations, K. 265 (모차르트 작은 별 변주곡)",
            "composer": "W. A. Mozart",
            "difficulty": 1,
            "difficulty_label": "초등 입문 · C장조",
            "key_sig": "C Major",
            "time_sig": [2, 4],
        },
    }

    all_easy_eps = e1.build_episodes() + e2.build_vol2_episodes() + e3.build_vol3_episodes()
    for ep in all_easy_eps:
        slug = ep["slug"]
        if slug not in easy_meta:
            continue
        meta = easy_meta[slug]
        seg_full = ep["segments"][-1]
        rh_ev, rh_b, _ = pattern_to_events(seg_full.rh_pattern)
        lh_ev, lh_b, _ = pattern_to_events(seg_full.lh_pattern)
        total_b = max(rh_b, lh_b)
        half_b = round_beat(total_b / 2.0)
        tips = [t for t in [ep.get("intro_sub", ""), ep["segments"][0].subtitle, ep["segments"][1].subtitle] if t]
        songs.append(
            make_song_record(
                song_id=meta["id"],
                category="elementary",
                title=meta["title"],
                composer=meta["composer"],
                difficulty=meta["difficulty"],
                difficulty_label=meta["difficulty_label"],
                key_sig=meta["key_sig"],
                time_sig=meta["time_sig"],
                bpm=int(round(seg_full.tempo_bpm)),
                voice="grand",
                rh_events=rh_ev,
                lh_events=lh_ev,
                total_beats=total_b,
                sections=[
                    {"id": "full", "label": "전곡 (핵심 테마)", "startBeat": 0, "endBeat": total_b},
                    {"id": "part1", "label": "전반부 집중", "startBeat": 0, "endBeat": half_b},
                    {"id": "part2", "label": "후반부 집중", "startBeat": half_b, "endBeat": total_b},
                ],
                tips=tips,
                source_ref=f"scripts/build-easy-concours-shorts ({slug})",
            )
        )

    return songs


# ---------------------------------------------------------------------------
# Generic Standard MIDI (Format 0 / Format 1) Parser for Future New Songs
# ---------------------------------------------------------------------------
def _read_vlq(data: bytes, offset: int) -> Tuple[int, int]:
    val = 0
    while True:
        b = data[offset]
        offset += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            break
    return val, offset


def parse_midi_file(
    midi_path: str,
    split_midi: int = 60,
) -> Dict[str, Any]:
    """Pure-Python SMF Format 0/1 parser returning quantized RH & LH events + tempo/timeSig."""
    with open(midi_path, "rb") as f:
        raw = f.read()

    if raw[:4] != b"MThd":
        raise ValueError(f"Not a valid MIDI file: {midi_path}")
    _, fmt, num_tracks, division = struct.unpack(">IHHH", raw[4:14])
    if division & 0x8000:
        raise ValueError("SMPTE MIDI time division is not supported")
    ppq = division

    pos = 14
    bpm = 100
    time_sig = [4, 4]
    raw_tracks: List[Tuple[str, List[Tuple[int, int, int]]]] = []  # (name, [(startTick, durTick, midi)])

    for _ in range(num_tracks):
        if raw[pos : pos + 4] != b"MTrk":
            raise ValueError("Malformed MIDI track header")
        trk_len = struct.unpack(">I", raw[pos + 4 : pos + 8])[0]
        pos += 8
        end_pos = pos + trk_len

        tick = 0
        running_status = 0
        track_name = ""
        active: Dict[Tuple[int, int], int] = {}
        notes: List[Tuple[int, int, int]] = []

        while pos < end_pos:
            dt, pos = _read_vlq(raw, pos)
            tick += dt
            status = raw[pos]
            if status & 0x80:
                pos += 1
                if status < 0xF0:
                    running_status = status
            else:
                status = running_status

            if status == 0xFF:
                meta_type = raw[pos]
                pos += 1
                meta_len, pos = _read_vlq(raw, pos)
                meta_data = raw[pos : pos + meta_len]
                pos += meta_len
                if meta_type == 0x03 and not track_name:
                    track_name = meta_data.decode("utf-8", errors="ignore").strip()
                elif meta_type == 0x51 and meta_len == 3:
                    tempo_us = int.from_bytes(meta_data, "big")
                    if tempo_us > 0:
                        bpm = int(round(60_000_000 / tempo_us))
                elif meta_type == 0x58 and meta_len >= 2:
                    time_sig = [meta_data[0], 2 ** meta_data[1]]
            elif status in (0xF0, 0xF7):
                sys_len, pos = _read_vlq(raw, pos)
                pos += sys_len
            else:
                msg_type = status & 0xF0
                ch = status & 0x0F
                if msg_type in (0xC0, 0xD0):
                    pos += 1
                else:
                    d1, d2 = raw[pos], raw[pos + 1]
                    pos += 2
                    if msg_type == 0x90 and d2 > 0:
                        active[(ch, d1)] = tick
                    elif msg_type == 0x80 or (msg_type == 0x90 and d2 == 0):
                        st = active.pop((ch, d1), None)
                        if st is not None:
                            notes.append((st, max(1, tick - st), d1))

        if notes:
            raw_tracks.append((track_name, notes))
        pos = end_pos

    rh_raw: List[Tuple[float, float, int]] = []
    lh_raw: List[Tuple[float, float, int]] = []

    if len(raw_tracks) >= 2:
        # Sort tracks by average pitch (higher -> RH, lower -> LH)
        ranked = sorted(
            raw_tracks,
            key=lambda item: sum(n[2] for n in item[1]) / max(1, len(item[1])),
            reverse=True,
        )
        for st, dur, m in ranked[0][1]:
            rh_raw.append((st / ppq, dur / ppq, m))
        for _, trk_notes in ranked[1:]:
            for st, dur, m in trk_notes:
                lh_raw.append((st / ppq, dur / ppq, m))
    elif len(raw_tracks) == 1:
        for st, dur, m in raw_tracks[0][1]:
            target = rh_raw if m >= split_midi else lh_raw
            target.append((st / ppq, dur / ppq, m))

    def group_chords(items: List[Tuple[float, float, int]]) -> List[List[Any]]:
        items.sort(key=lambda x: (x[0], x[2]))
        grouped: List[List[Any]] = []
        for beat, dur, m in items:
            qb = round_beat(beat)
            qd = max(0.125, round_beat(dur))
            if grouped and abs(grouped[-1][0] - qb) < 0.03:
                cur = grouped[-1][2]
                arr = cur if isinstance(cur, list) else [cur]
                if m not in arr:
                    arr.append(m)
                    arr.sort()
                grouped[-1][2] = arr if len(arr) > 1 else arr[0]
                grouped[-1][1] = max(grouped[-1][1], qd)
            else:
                grouped.append([qb, qd, m, SOLFEGE_KO[m % 12]])
        return grouped

    rh_ev = group_chords(rh_raw)
    lh_ev = group_chords(lh_raw)
    max_end = 0.0
    for ev in rh_ev + lh_ev:
        max_end = max(max_end, float(ev[0]) + float(ev[1]))

    return {
        "bpm": bpm,
        "time_sig": time_sig,
        "total_beats": round_beat(max_end),
        "rh": rh_ev,
        "lh": lh_ev,
    }


def write_js_dataset(songs: List[Dict[str, Any]], out_path: str) -> None:
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    # Validate integrity before writing
    seen_ids = set()
    for s in songs:
        assert s["id"] not in seen_ids, f"Duplicate song id: {s['id']}"
        seen_ids.add(s["id"])
        assert s["category"] in CATEGORY_LABELS, f"Invalid category: {s['category']}"
        assert s["bpm"] > 0 and s["totalBeats"] > 0, f"Invalid tempo/length: {s['id']}"
        assert len(s["rh"]) > 0 or len(s["lh"]) > 0, f"Empty song: {s['id']}"
        for hand_key in ("rh", "lh"):
            prev_beat = -1.0
            for ev in s[hand_key]:
                beat, dur, val, _ = ev
                assert beat >= prev_beat - 1e-6, f"Unsorted beats in {s['id']} {hand_key}"
                prev_beat = beat
                assert dur > 0, f"Non-positive duration in {s['id']} {hand_key}"
                midis = val if isinstance(val, list) else [val]
                for m in midis:
                    assert 21 <= int(m) <= 108, f"Out-of-range MIDI {m} in {s['id']}"

    used_cats = {s["category"] for s in songs}
    active_categories = [c for c in CATEGORIES if c["id"] == "all" or c["id"] in used_cats]

    header = (
        "/* Auto-generated by scripts/extract-pianomonica-songs.py — DO NOT EDIT MANUALLY.\n"
        " * Source: PIANO MONICA (devSunni/piano-monica) pedagogical piano curriculum.\n"
        " * Offline zero-dependency dataset for Studio Piano PWA practice mode.\n"
        " */\n"
        "(function (root) {\n"
        "  'use strict';\n"
    )
    cats_json = json.dumps(active_categories, ensure_ascii=False, indent=2)
    songs_json = json.dumps(songs, ensure_ascii=False, separators=(",", ":"))
    footer = (
        f"  const PIANOMONICA_CATEGORIES = {cats_json};\n"
        f"  const PIANOMONICA_SONGS = {songs_json};\n"
        "  if (typeof module !== 'undefined' && module.exports) {\n"
        "    module.exports = { PIANOMONICA_CATEGORIES, PIANOMONICA_SONGS };\n"
        "  }\n"
        "  if (root) {\n"
        "    root.PIANOMONICA_CATEGORIES = PIANOMONICA_CATEGORIES;\n"
        "    root.PIANOMONICA_SONGS = PIANOMONICA_SONGS;\n"
        "  }\n"
        "})(typeof window !== 'undefined' ? window : globalThis);\n"
    )
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(header + footer)


def load_existing_songs(js_path: str) -> List[Dict[str, Any]]:
    if not os.path.exists(js_path):
        return []
    with open(js_path, "r", encoding="utf-8") as f:
        text = f.read()
    marker = "const PIANOMONICA_SONGS = "
    idx = text.find(marker)
    if idx < 0:
        return []
    start = idx + len(marker)
    end = text.find(";\n", start)
    return json.loads(text[start:end])


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract PIANOMONICA songs for piano-pwa")
    parser.add_argument("--pianomonica-dir", default=DEFAULT_PIANOMONICA_DIR)
    parser.add_argument("--out", default=DEFAULT_OUT_PATH)
    parser.add_argument(
        "--include-ballad",
        action="store_true",
        help="Opt-in: include non-public-domain ballad arrangements (e.g. KB_01)",
    )
    parser.add_argument("--add-midi", default="", help="Optional standalone .mid file to append/update")
    parser.add_argument("--id", default="", help="Song ID when using --add-midi (e.g. AC_03)")
    parser.add_argument("--title", default="", help="Song title: 'English Title (한국어 설명)'")
    parser.add_argument("--composer", default="PIANO MONICA", help="Composer name")
    parser.add_argument("--category", default="classic", choices=list(CATEGORY_LABELS.keys()))
    parser.add_argument("--difficulty", type=int, default=2, choices=[1, 2, 3])
    parser.add_argument("--key-sig", default="C Major")
    parser.add_argument("--split-midi", type=int, default=60)
    args = parser.parse_args()

    if args.add_midi:
        if not args.id or not args.title:
            raise SystemExit("--add-midi requires --id and --title")
        songs = load_existing_songs(args.out)
        parsed = parse_midi_file(args.add_midi, split_midi=args.split_midi)
        diff_map = {1: "입문", 2: "초급", 3: "초중급"}
        rec = make_song_record(
            song_id=args.id,
            category=args.category,
            title=args.title,
            composer=args.composer,
            difficulty=args.difficulty,
            difficulty_label=f"{diff_map[args.difficulty]} · {args.key_sig}",
            key_sig=args.key_sig,
            time_sig=parsed["time_sig"],
            bpm=parsed["bpm"],
            voice="grand",
            rh_events=parsed["rh"],
            lh_events=parsed["lh"],
            total_beats=parsed["total_beats"],
            tips=["MIDI에서 자동 추출된 곡입니다. 느린 템포(75%)로 오른손·왼손을 나누어 연습해 보세요."],
            source_ref=os.path.basename(args.add_midi),
        )
        songs = [s for s in songs if s["id"] != args.id] + [rec]
        write_js_dataset(songs, args.out)
        print(f"Added/updated {args.id} from {args.add_midi} -> {args.out} ({len(songs)} songs total)")
        return

    songs = extract_from_pianomonica(args.pianomonica_dir, include_ballad=args.include_ballad)
    write_js_dataset(songs, args.out)
    size_kb = os.path.getsize(args.out) / 1024.0
    print(f"Generated {args.out}: {len(songs)} songs ({size_kb:.1f} KB)")
    for s in songs:
        print(
            f"  [{s['id']}] {s['category']:10s} | {s['title']} | "
            f"{s['bpm']} BPM | RH:{len(s['rh'])} ({s['rhRange'][0]}-{s['rhRange'][1]}) | "
            f"LH:{len(s['lh'])} ({s['lhRange'][0]}-{s['lhRange'][1]})"
        )


if __name__ == "__main__":
    main()
