# 스튜디오 피아노 (PWA)

모바일과 폴더블 기기에 최적화된 오프라인 스튜디오 가상 피아노 웹앱입니다.

## 설치 방법
- **Android Chrome / 삼성 인터넷**: 브라우저 메뉴 → **홈 화면에 추가 / 앱 설치**
- **iPhone Safari**: 공유 버튼 → **홈 화면에 추가**
- **PC Chrome / Edge**: 주소창 오른쪽 설치 아이콘 클릭

## 구성
- `index.html`: 스튜디오 피아노 앱 전체(HTML + CSS + JS, PIANO MONICA 따라치기 연습 모드 포함)
- `audio-engine.js`: 클릭/클리핑 방지 Web Audio DSP 엔진(독립 릴리즈 게인, 댐핑 리버브, 보이스 스틸링, 마스터 리미터·소프트 클리퍼)
- `practice-engine.js`: 따라치기 스텝 그룹핑, 건반 음역대 자동 맞춤, 미리듣기 스케줄러
- `data/pianomonica-songs.js`: PIANO MONICA 오프라인 연습 곡 데이터셋 (퍼블릭 도메인 22곡)
- `scripts/extract-pianomonica-songs.py`: PIANO MONICA 커리큘럼/MIDI → 경량 연습 곡 변환 스크립트
- `tests/`: Node.js 자동화 단위·무결성 테스트 (`node --test tests/*.test.js`)
- `manifest.webmanifest`: PWA 매니페스트
- `sw.js`: 서비스 워커(오프라인 캐시)
- `icons/`: 앱 아이콘(192, 512, maskable, apple-touch, svg)

## PIANO MONICA 신곡 추가 방법
```powershell
# 1) PIANOMONICA 저장소 커리큘럼 전체 재추출
python scripts/extract-pianomonica-songs.py --pianomonica-dir "C:\Users\yangs\OneDrive\문서\PIANOMONICA"

# 2) 단독 MIDI(.mid) 파일 1곡 추가/갱신
python scripts/extract-pianomonica-songs.py `
  --add-midi "path\to\song.mid" `
  --id "AC_03" `
  --title "Salut d'Amour (사랑의 인사 · 엘가)" `
  --composer "Edward Elgar" `
  --category "classic" `
  --difficulty 2 `
  --key-sig "E Major"

# 3) 자동화 테스트 실행
node --test tests/*.test.js
```

