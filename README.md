# PreciseSearch

Equicord userplugin for precise, Korean-friendly search of Discord channel and DM history. It slowly fetches messages, stores a slim copy on your PC, and finds partial matches (for example `마크` matches `마크했음`). Discord’s built-in search is left unchanged.

채널·DM 기록을 천천히 받아 PC에 저장한 뒤, 한국어 부분 일치(예: `마크`로 `마크했음`)로 찾아 주는 Equicord 유저플러그인입니다. Discord 기본 검색은 그대로 둡니다.

Author: [Monatium-Ai](https://github.com/Monatium-Ai)

## Features / 기능

- **Toolbar button:** Adds a **정밀 검색 (부분 일치)** button to the channel header toolbar, just before Discord’s native search bar. It does not replace native search.
- **툴바 버튼:** 채널 헤더 툴바, Discord 기본 검색창 바로 앞에 **정밀 검색 (부분 일치)** 버튼을 붙입니다. 기본 검색은 바꾸지 않습니다.
- **Local cache:** Message history is requested from Discord’s channel messages API at a limited rate and saved in IndexedDB (`PreciseSearchData`) as a slim record (author, timestamp, content, embed text, attachment names). Opening the window by itself does not start fetching.
- **로컬 캐시:** 채널 메시지 API로 기록을 간격 두고 받아 IndexedDB(`PreciseSearchData`)에 요약본(작성자, 시간, 본문, 임베드 텍스트, 첨부 파일 이름)으로 저장합니다. 창만 열어서는 수집을 시작하지 않습니다.
- **Korean matching:** Substring search (`마크` → `마크했음`), Hangul initial-consonant (chosung) search (`ㅁㅋ` or `마ㅋ` → `마크`), optional **띄어쓰기 무시**, and optional **정규식**. Match ranges are highlighted in the result snippet.
- **한국어 검색:** 부분 문자열(`마크` → `마크했음`), 초성 검색(`ㅁㅋ` 또는 `마ㅋ` → `마크`), 선택적 **띄어쓰기 무시**, 선택적 **정규식**. 결과 미리보기에서 맞은 부분을 강조합니다.
- **Filters:** Author (display name, username, or user ID, with autocomplete from cached authors), start/end dates, **첨부파일** (has an attachment), and whether to also search **임베드** and **파일 이름**. Message content is always searched. Cached text also includes embed title/description/fields, some component text, poll text, sticker names, and forwarded-message snapshot content/filenames.
- **필터:** 보낸 사람(표시 이름·사용자명·사용자 ID, 캐시된 작성자 자동완성), 시작·끝 날짜, **첨부파일**(첨부 있음), **임베드**·**파일 이름** 검색 여부. 본문은 항상 검색합니다. 캐시에는 임베드 제목/설명/필드, 일부 컴포넌트 텍스트, 투표, 스티커 이름, 전달된 메시지 스냅샷의 본문·파일 이름도 들어갑니다.
- **Scope:** Search the current channel or DM, or (in a server) pick another readable text channel, or **서버 전체**. **전체 채널 받기** queues allowed text channels one after another, after a confirmation. Only channels you can view and whose message history you can read are included (text/announcement-style channel types used in the plugin).
- **범위:** 지금 채널·DM, (서버에서는) 다른 읽기 가능한 텍스트 채널, 또는 **서버 전체**. **전체 채널 받기**는 확인 후 허용된 텍스트 채널을 하나씩 차례로 받습니다. 볼 수 있고 메시지 기록을 읽을 권한이 있는 채널만 대상입니다.
- **Results:** Newest first. Click a result (or press Enter on the first hit from the search box) to jump to that message. Mentions and custom emoji markup are shown in a readable form. Long lists paginate 150 at a time (**더 보기**). **더 이전 기록 받기** continues backfilling older history.
- **결과:** 최신순입니다. 결과를 클릭하거나, 검색창에서 Enter로 첫 결과에 해당 메시지로 이동합니다. 멘션·커스텀 이모지 표기는 읽기 쉽게 보여 줍니다. 긴 목록은 150개씩 **더 보기**로 이어지고, **더 이전 기록 받기**로 더 옛 기록을 이어서 받을 수 있습니다.
- **Fetching behaviour:** Requests are spaced by the configured delay plus some random extra time (minimum 500 ms). Rate limits are retried. You can stop a run at any time. After a run, live message edits and deletions in already-cached channels are applied to the cache.
- **수집 동작:** 설정한 간격에 약간의 무작위 대기(최소 500 ms)를 더하고, 요청 제한이 걸리면 재시도합니다. 언제든 중지할 수 있습니다. 한번 받아 둔 채널에서는 이후 메시지 수정·삭제가 캐시에 반영됩니다.
- All stored channel caches can be deleted from plugin settings (**모든 채널 캐시 삭제**).
- 플러그인 설정의 **모든 채널 캐시 삭제**로 저장해 둔 채널 캐시를 전부 지울 수 있습니다.

## Settings / 설정

| Setting | Default | Description |
| --- | --- | --- |
| `autoFetch` | on | When you type a query or filter, automatically collect newer messages and older history as needed. Opening the window alone does not collect. / 검색어나 필터를 입력하면 필요한 만큼 자동 수집. 창만 열어서는 수집하지 않음. |
| `delayMs` | 1000 | Delay between requests, in ms (markers 500–3000). The actual gap is a bit longer at random. Lower is faster but sends requests more often. Minimum 500. / 요청 간격(ms). 실제 간격은 이 값보다 조금 랜덤하게 길어짐. |
| `maxPerRun` | 20000 | Maximum messages to fetch in one run (`0` = until the end). Useful for large channels. / 한 번 수집할 때 최대 메시지 수 (`0` = 끝까지). |
| `ignoreSpacesDefault` | off | Start the search UI with **띄어쓰기 무시** turned on. / 검색 창에서 ‘띄어쓰기 무시’를 기본으로 켬. |
| `clearAllCache` | — | Button that deletes every PreciseSearch channel cache after confirmation. / 확인 후 모든 채널 캐시 삭제. |

## Install / 설치

This is an Equicord **userplugin**. You need a local Equicord source tree, then rebuild and inject.

Equicord **유저플러그인**입니다. Equicord 소스 트리가 있어야 하고, 넣은 뒤 다시 빌드하고 inject 해야 합니다.

```bash
# If you do not already have Equicord / Equicord가 아직 없다면
git clone https://github.com/Equicord/Equicord.git
cd Equicord
pnpm install

# Add this plugin (use this folder name) / 이 폴더 이름으로 넣기
git clone https://github.com/Monatium-Ai/equicord-precise-search.git src/userplugins/preciseSearch

pnpm build
pnpm inject
```

If Equicord is already installed from source, clone into `src/userplugins/preciseSearch` inside that repo, then run `pnpm build` and `pnpm inject` again. Restart Discord if it does not come back on its own.

이미 소스에서 Equicord를 쓰고 있다면 그 저장소의 `src/userplugins/preciseSearch`에 이 레포를 클론한 뒤 `pnpm build`와 `pnpm inject`를 다시 실행하면 됩니다. Discord가 자동으로 안 켜지면 한 번 재시작하세요.

## Compatibility / 호환

Written as a Vencord-style plugin and used with **Equicord**. It has not been tested on upstream Vencord.

Vencord 형식 플러그인으로 작성되었고 **Equicord**에서 쓰는 용도입니다. 업스트림 Vencord에서는 테스트하지 않았습니다.

## License / 라이선스

[GPL-3.0-or-later](LICENSE). Equicord and Vencord are licensed under GPL-3.0, and this plugin uses the same terms (GPL-3.0 or any later version), matching the `SPDX-License-Identifier` in the source.

Equicord와 Vencord는 GPL-3.0이며, 이 플러그인도 같은 계열(GPL-3.0 또는 그 이후 버전)입니다. 소스의 `SPDX-License-Identifier`와 같습니다.
