# 语伴 LinguaMate

在 YouTube 和 Amazon Prime Video 上看双语字幕、查词、收藏例句，用视频原声练习英语和日语跟读。

Study with bilingual subtitles, look up words, save lines and practise English or Japanese shadowing on YouTube and Amazon Prime Video.

[中文](#中文) · [English](#english) · [本地检查 / Local checks](#local-checks)

## 中文

### 1.19.0 更新

- **悬停看简释，点击看详情**。英语和日语的简卡支持朗读和收藏。点击单词或「详细释义」可查看原句、义项和例句。日语词典缺少译文时，先显示本地读音，再补上原词直译。
- **提前识别搭配**。字幕显示时就在本地匹配常见表达，例如 `took care of` 和「薬を飲んだ」。悬停在其中一个词上即可看到搭配，点击搭配可整组查询和收藏。搭配的本地中文提示取决于词库覆盖范围。
- **词义和原句分开缓存**。不同句子可以复用同一词的基础释义，当前句的搭配、例句和译文单独处理。日语会区分词形和读音。
- **整句分批翻译**。优先处理播放位置附近的缺失译文。语伴核对每批的行号，无法对齐时单独重试，避免把译文放到相邻行。
- **长字幕按需显示**。两个平台只在可见区域和附近展开完整的字幕行。跳转、查找原文和回到当前句时再载入对应部分。

**日语读音**优先使用字幕自带的结构化注音。例如「この赤石はエイジャといって―」中的「せきせき」应显示在「赤石」上方，正文只保留「赤石」。若 Prime 先提供混有假名的正文，稍后才提供注音，语伴会在同一时间段核对原文，匹配后再修正并更新译文。纯文本里没有注音标记时，语伴根据本地词典和上下文判断，例如「わたくしの館」读「やかた」，「図書館」读「としょかん」。专有名词和作品特有的读法仍可能需要对照原声。

### 安装与更新

需要 Chrome 116 或更新版本。直接下载 ZIP 即可，无需安装 Git 或注册 GitHub 账号。

1. 打开 [LinguaMate 仓库](https://github.com/Miso-Soup98/LinguaMate)，选择 **Code → Download ZIP**。
2. 解压 `LinguaMate-main.zip`。Windows 可右键选择「全部解压缩」，macOS 双击即可。找到能直接看到 `manifest.json` 的文件夹。
3. 在 Chrome 地址栏输入 `chrome://extensions`，打开右上角的**开发者模式**。点击**加载已解压的扩展程序**，选中上一步的文件夹。
4. 从 Chrome 工具栏的拼图菜单固定语伴。打开语伴，设置「学习语言」和「母语 / 译文」，再打开或刷新视频页。

**更新已安装的语伴**需要把新版文件覆盖到 Chrome 原先加载的目录，在 `chrome://extensions` 点击语伴的重新加载按钮，核对版本号，再刷新视频页。另存到新文件夹不会自动更新原目录。换电脑前可先做[完整备份](#收藏与备份)。

### 字幕与播放

| 操作 | YouTube | Prime Video |
| --- | --- | --- |
| 开始学习 | 播放有字幕的视频。没有读到正文时，可切换一次播放器的 CC | 在 Prime 播放器里打开与学习语言一致的字幕 |
| 查看译文 | 优先读取母语字幕或平台翻译轨，再分批补译缺失的行 | 分批翻译已读取的字幕，优先处理当前播放位置附近的内容 |
| 回到正在播放的句子 | 在侧栏点击「回到当前字幕」 | 手动浏览完整字幕时暂停跟随，点击「继续跟随」恢复 |
| 给侧栏留出空间 | 全屏时在右侧分栏，进出全屏保留字幕列表位置 | 窗口和全屏模式下，画面按原比例缩放到左侧。点击「收起」恢复原宽，点击「语伴」重新展开 |

点击字幕行的时间戳可跳转播放。按 **A / S / D** 分别跳到上一句、重播当前句、跳到下一句，按住可暂停预览，松开继续。打开「逐句暂停」可在每句结束时停下。打开「听写模式」后，画面上的字幕默认隐藏，悬停时显示。

**连续观看与回放（1.16.0–1.17.5）**

- **Prime 连播**时，语伴识别到新一集后会清空上一集的字幕和译文，并忽略稍后才返回的旧字幕。语伴还会过滤预告片、预加载场景、重复字幕层和其他语言的字幕，减少混入无关台词的情况。
- **在 Prime 上回看**时，语伴按时间戳复用已读字幕和译文，把漏读的句子按时间插回原处。从旧字幕行收藏单词时，保存该行的时间。识别到插播广告后，语伴暂停正片字幕和跟随，广告结束后重新对齐正片时间。
- 播放**长视频**时，语伴优先为 Prime 侧栏里看得见的字幕和相邻行启用查词，减少内存占用。两个平台都会合并重复请求，译文返回时只更新相应字幕行。
- 在 **YouTube 切换视频**后，语伴忽略旧字幕，临时重读失败时保留同一视频已有的字幕。在同一标签页刷新普通视频时，如果播放器从头开始，语伴会尝试恢复上次进度。带起播时间的链接和直播除外。

### 在 Prime Video 保存字幕文档

在侧栏打开「字幕」，**换集或刷新前**点击列表上方的保存按钮。根据播放器提供的字幕，按钮会显示以下两种状态。

| 按钮 | 保存范围 |
| --- | --- |
| 保存整集字幕 | 已识别到该集正片字幕轨，可以包含尚未播放的台词 |
| 保存已读取字幕 | 仅保存本次已读到的内容，跳过或尚未加载的片段可能缺失 |

下载的 HTML 文档包含标题、来源链接、时间戳和按时间排列的学习语言原文，可在浏览器离线阅读。日语文档会在汉字上方加注假名，即使播放时关闭了注音。未能注音的汉字保留原文。想单独保留某一句及其译文，可用「保存句子」。

### 英语和日语影子跟读

1. 在 YouTube 或 Prime Video 播放英语或日语音轨，选择同语言字幕。打开侧栏的「跟读」并点击「用播放位置选句」，也可以直接点字幕行上的「跟读」。
2. 选择 1–3 句，片段总长最多 18 秒。点击「听原声」熟悉节奏，再设置速度、轮数和字幕提示。日语可显示假名。
3. 选**同步跟读**，跟着原声开口。选**听后复述**，听完原声后在画面暂停时复述，可点「说完了」提前结束本轮。
4. 需要录音时勾选「录制我的声音」，首次使用按提示授权麦克风。可逐轮回听、与原声对比、下载或删除。录音留在当前视频页，换视频或刷新前请下载要保留的录音。

点「字幕」可停止跟读并回到字幕列表，按 **Esc** 也可停止练习。遇到广告时当前轮次会中断，正片恢复后可点「重练中断的一轮」。

### 单词卡和日语学习

**日语词卡**支持简体和繁体中文。在「母语 / 译文」中选择中文后，查「岩石」会直接显示「岩石；岩」。查词时不再把孤立的英文 `rock` 交给机器翻译，英文原义仍可展开核对。

- **本地释义**按日语词形、读音、词性和词典义项匹配。简体和繁体词库各有 216,872 个词条、250,839 条义项，来自 [Tomoshi (Y1Z)](https://github.com/tomoshi-app/tomoshi-dict-data) 基于 JMdict 制作的中文数据。词库制作使用了语言模型，释义可能有误。缺少对应中文首义时，语伴直接请求日语原词的中文翻译。未对齐的英文释义单独标注。
- **本句搭配**会检查当前词前面的日语和活用后的辞书形。例如「電話をかけた」中的「かけた」会提示「打电话」。点「查搭配」可查看整个表达并单独收藏。译文中与某个义项一致的用词只作参考，专名、俚语和多义词仍可能误判。
- **连续查词**时，命中词卡缓存可立即切换。语伴只为当前句和下一句各预查最多 3 个词。画面字幕已有预查释义时悬停约 100 毫秒展开，其余新词约 200 毫秒。侧栏的等待时间更短。日译中预查在本地完成，词卡优先复用同一句已载入的字幕译文。
- 在详细词卡中对照原句和多个词典义项，也可在卡片底部查询整段表达或校正查询文字。
- **英语**支持查看原形、音标、美式或英式发音、词性与词典例句。可翻译例句，或打开 Cambridge 和 Wiktionary 核对。
- **日语分词与活用**在本机处理。可以查看「食べませんでした」对应的辞书形「食べる」，在词组与组成部分之间切换，或在一行内划选词组后点击「查询所选内容」。卡片提供 Jisho 和 Weblio 入口。
- **假名**可设为全部显示、仅未掌握、悬停时显示或关闭。语伴结合邻近词和活用判断读音，例如「すり減った後に」的「後」读作「あと」。有明确词典依据时，还会校验动词、形容词的原形与活用读音，例如「預けました」读作「あずけました」。专名、同形异读词及自动字幕仍需结合原声核对。
- **日语重音图**根据词典数据展示东京式辞书形重音。`[0]` 表示接助词也不降调，`[1]` 表示第一拍后降调。可听真人录音，没有录音时使用合成朗读。点击「回听视频原句」可对照实际语调。

### YouTube 日语原声校对

日语字幕行可用「校正原文」和「整句重译」。即使全局关闭译文，手动重译也会单独显示这一句。校正只保留在当前页面，可查看并恢复原字幕。

要用音轨核对，请播放日语音轨，点击字幕栏顶部的「开启原声校对」。播放过目标句后，点该行的「原声校对本句」。音频不足时可点「重播本句并校对」。单句最长 18 秒。

面板可回听本句，对照字幕、日文听写和识别出的假名。确认听写后可选择「采用听写并重译」。读音能唯一匹配词典候选时，语伴才提供注音替换。听写与原文一致且假名识别置信度高时会自动更新该句注音，可点「恢复词典注音」撤销。

### 收藏与备份

- 右键单词或在词卡里点击**加入生词本**，再次点击卡片里的收藏按钮可移除。点「收藏此义项」可指定释义，更新已有词条时保留复习进度。
- 在字幕行点击**保存句子**，在「打开生词本 / 闪卡」→「收藏的句子」中查看原文、已加载的译文、视频标题和时间戳。
- 用生词本中的**间隔重复闪卡**复习。日语按辞书形和读音关联活用，可以搜索假名、词形和例句，练习看汉字回忆读音或看活用回忆辞书形。
- **换电脑**前，在「生词本」展开「完整备份与恢复」，下载 JSON 保存生词、收藏的句子、例句、掌握记录和复习进度。在另一台电脑导入时先预览数量，默认合并并保留已有同词的复习进度。替换全部需要再次确认。CSV / Anki 适合导入其他学习工具。

### 权限和数据

- `storage` 用于保存设置和学习记录。设置使用 Chrome 同步存储，生词和句子保存在本机。
- `contextMenus`、`activeTab` 和 `scripting` 用于在普通网页右键选择「用语伴查阅」或「用语伴阅读」。
- `offscreen` 用于本机处理日语原声和跟读录音。YouTube 原声校对默认关闭，开启后在内存保留最近约 30 秒的播放器音频。首次校对需从 Hugging Face 下载约 440 MB 模型并缓存在本机。
- 语伴从视频平台读取字幕。在线翻译、英语词典和在线朗读会向相应服务发送要处理的文字或查询词。日语分词和 JMdict 查询使用本地数据。详见[第三方数据与许可证](THIRD_PARTY_NOTICES.md)。

## English

### What's new in 1.19.0

- **Hover for a short definition, click for details.** English and Japanese hover cards offer pronunciation and saving. Click the word or **详细释义** to compare meanings and examples. Japanese readings can appear while a missing translation loads.
- **Spot common expressions.** LinguaMate matches phrases such as `took care of` and 「薬を飲んだ」 locally while rendering the line. Click a match to look up or save the whole phrase. Local Chinese hints depend on dictionary coverage.
- **Reuse word meanings across lines.** The cache keeps basic definitions separate from sentence translations and contextual expressions. Japanese lookups distinguish word forms and readings.
- **Translate missing lines in batches.** Nearby lines get priority. LinguaMate checks line markers and retries uncertain matches individually to keep translations aligned.
- **Browse long transcripts.** Both players render detailed rows near the viewport and load other sections when you scroll, search the source text or jump to a line.

**Japanese readings** use the track's own furigana when available. In 「この赤石はエイジャといって―」, the reading 「せきせき」 belongs above 「赤石」. If Prime provides a structured reading after a line has loaded, LinguaMate checks the text and timing before repairing any duplicated kana and updating the translation. For plain text, local dictionary and context rules distinguish readings such as 「館」 in 「わたくしの館」 (やかた) and 「図書館」 (としょかん). Names and story-specific readings can still require checking against the audio.

### Install and update

Use Chrome 116 or later. You can install from a ZIP without Git or a GitHub account.

1. Open the [LinguaMate repository](https://github.com/Miso-Soup98/LinguaMate) and select **Code → Download ZIP**.
2. Extract `LinguaMate-main.zip` with **Extract All** on Windows or double-click it on macOS. Locate the folder that directly contains `manifest.json`.
3. Open `chrome://extensions`, turn on **Developer mode** and click **Load unpacked**. Select the folder from step 2.
4. Pin LinguaMate from the extensions menu. Open it, set your learning and native languages, then open or reload the video page.

**To update**, copy the new files over the contents of the folder Chrome originally loaded. Reload LinguaMate on `chrome://extensions`, check its version and refresh the video page. Extracting a new folder elsewhere leaves the old version in place. Before changing computers, [back up your study records](#save-and-review).

### Subtitles and playback

| Action | YouTube | Prime Video |
| --- | --- | --- |
| Get started | Play a captioned video. If the track is empty, try toggling CC | Turn on Prime's subtitles in your learning language |
| Read translations | LinguaMate prefers a native-language track, then YouTube's translated track. It fills gaps in batches | LinguaMate batches the selected subtitles, prioritising lines near playback |
| Find the current line | Click **回到当前字幕** in the transcript | Scroll through a complete transcript to pause following, then click **继续跟随** to resume |
| Make room for the transcript | Fullscreen reserves a right column and preserves your place when you exit | Windowed and fullscreen playback both fit the picture to the left at its original aspect ratio. Click **收起** to restore full width and **语伴** to reopen the panel |

Click a timestamp to play from that line. Press **A / S / D** for the previous line, replay or the next line. Hold to pause and preview, then release to play. Enable auto-pause to stop at the end of each line. In listening mode, hover over the on-screen subtitles to reveal them.

**Continuous playback and replay in 1.16.0–1.17.5**

- **Prime Video autoplay** clears the previous transcript and translations when LinguaMate detects an episode change. It filters out late responses, previews, duplicate subtitle layers and unrelated languages.
- **Rewinding on Prime Video** reuses lines and translations by timestamp and inserts missed lines in order. Selecting a word from an earlier line saves that line's time. During detected ads, programme captions and following pause until playback resumes.
- **Long transcripts** on Prime Video make words interactive near the visible part of the list to limit memory use. Both platforms share repeated requests and update translated lines individually.
- **YouTube navigation** discards late captions from the previous video and retains usable captions if a same-video refresh fails. If a regular video starts over on a same-tab reload, LinguaMate tries to restore your position. Live streams and links with an explicit starting time are excluded.

### Save a Prime Video transcript

Open the **字幕** tab and click the save button above the list **before changing episodes or refreshing**. The button tells you what is available.

| Button | What the file includes |
| --- | --- |
| 保存整集字幕 | A detected episode subtitle track, which can include lines you have yet to play |
| 保存已读取字幕 | Only lines loaded in this session. Skipped or unloaded sections may be missing |

Read the downloaded HTML file offline in a browser. It contains the title, a source link, timestamps and the original lines in chronological order. Japanese files add furigana above kanji even when on-screen readings are off. Kanji with missing readings stay in the text. To keep an individual line with its translation, use **保存句子** instead.

### English and Japanese shadowing

1. Play English or Japanese audio with matching subtitles on either platform. Open **跟读** in the sidebar to choose a line at the playhead or click **跟读** on a subtitle row.
2. Select one to three lines, up to 18 seconds in total. Listen to the original first, then choose speed, rounds, caption hints and optional Japanese readings.
3. Use **同步跟读** to speak along with the original. With **听后复述**, playback pauses after the clip so you can repeat it. Click **说完了** to end the round early.
4. For optional recording, check **录制我的声音** and grant microphone access when prompted. Replay each attempt, compare it with the original, download it or delete it. Recordings stay on the current page. Download any you want to keep before refreshing or changing videos.

Click **字幕** to stop and return to the transcript, or press **Esc** to stop practice. If an ad interrupts a round, you can retry it when the programme resumes.

### Word cards and Japanese study

**Japanese cards** support Simplified and Traditional Chinese. For example, 「岩石」 displays 「岩石；岩」. The card no longer sends the isolated English word `rock` for machine translation. You can still expand the English gloss to check the original.

- **Local Chinese meanings** match the Japanese dictionary form, reading, part of speech and sense. LinguaMate includes 216,872 entries and 250,839 senses per locale from [Tomoshi (Y1Z)](https://github.com/tomoshi-app/tomoshi-dict-data), derived from JMdict. The translations were created with language-model assistance and can contain errors. When the first sense lacks a Chinese match, LinguaMate requests a direct translation of the original Japanese. Unmatched English definitions stay labelled separately.
- **Expressions in context** combine adjacent Japanese words with the dictionary form. For example, 「かけた」 in 「電話をかけた」 shows 「打电话」. Use **查搭配** to look up and save the whole expression. Wording shared with a translated subtitle is only a hint. Names, slang and ambiguous words may still be misinterpreted.
- **Faster switching** shows cached cards immediately. Previews cover at most three words each from the current line and the next one. On the video, hover for about 100 ms with a preview or 200 ms for a new word. The sidebar uses a shorter delay. Japanese-to-Chinese previews run locally. Cards reuse the matching subtitle translation when available.
- In the full card, compare dictionary senses with the original line or edit the query to look up a longer phrase.
- **English cards** include available base forms, IPA, American or British pronunciation, parts of speech and examples. Translate an example or check Cambridge and Wiktionary.
- **Japanese analysis** runs locally. Inspect the dictionary form of an inflection such as 「食べませんでした」 → 「食べる」, switch between a group and its parts, or select a phrase within one line. Cards link to Jisho and Weblio.
- **Furigana** can appear on all words, unmastered words only, on hover or never. Nearby words help resolve readings such as 「後」 → 「あと」 in 「すり減った後に」. Dictionary checks also cover written verbs and adjectives and their inflected forms. Names, ambiguous readings and automatic captions can still need checking against the audio.
- **Tokyo pitch diagrams** show the dictionary form when data is available. `[0]` indicates no drop through the following particle and `[1]` a drop after the first mora. Listen to a native recording where available, use speech synthesis otherwise, or click **回听视频原句** to hear the word in the original line.

### Check Japanese subtitles against YouTube audio

Correct Japanese text or request a fresh translation on an individual subtitle row. A manual translation appears even when translations are off globally. You can restore the original text. Edits last for the current page session.

With Japanese audio playing, click **开启原声校对** at the top of the transcript. Once the line has played, click **原声校对本句**. If the clip is incomplete, use **重播本句并校对** to replay and capture it. Clips can be up to 18 seconds long.

Listen back and compare the subtitle with the local transcription and recognised kana. You can adopt the transcript and retranslate it. Reading changes require a unique dictionary match. When the transcript agrees with the subtitle and kana confidence is high, readings update automatically. Click **恢复词典注音** to undo the change.

### Save and review

- **Save words** by right-clicking or using the card's save button. Click the button again to remove the word. **收藏此义项** saves a specific sense and preserves existing review progress.
- **Save a line** with **保存句子**. Open the notebook and select **收藏的句子** to see the text, available translation, video title and timestamp.
- **Review** with spaced-repetition flashcards. Japanese entries group inflections by dictionary form and reading. Search by kana, inflection or example, and practise recalling readings and base forms.
- **Move study records** between computers using the notebook's JSON backup. It includes words, saved lines, examples, mastery records and review progress. Preview counts before importing. Merging preserves your progress for existing words. Replacing everything requires confirmation. Use CSV or Anki to import vocabulary into other study tools.

### Permissions and data

- `storage` uses Chrome's sync storage for preferences and local storage for vocabulary and saved lines.
- `contextMenus`, `activeTab` and `scripting` support looking up a selection or reading an ordinary web page from the context menu.
- `offscreen` supports local audio review and practice recordings. YouTube audio review is off by default. When enabled, it buffers about 30 seconds of player audio in memory. The first review downloads and caches about 440 MB of model data from Hugging Face.
- LinguaMate reads captions from the video platforms. Online translation, English dictionary and speech services receive the text or terms needed for the requested feature. Japanese tokenisation and JMdict lookups run locally. See [data sources and licences](THIRD_PARTY_NOTICES.md).

## Local checks

使用 Node.js 运行回归测试。Run the regression suite with Node.js.

```sh
node --test tests/*.test.cjs
```

Browser integration tests use an installed Chrome in an isolated temporary profile. Set `CHROME_PATH` if Chrome is installed elsewhere. Tests that require Chrome are skipped when it is unavailable.
