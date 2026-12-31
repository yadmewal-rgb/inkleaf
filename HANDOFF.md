# Handoff

**Newest, 2026-12-31, by Claude Code. State: vB56 built LOCALLY, not published** (waiting for the owner's yes; then the full check in the owner's Chrome, push, after-publish).
- **Owner's words:** "name on cursor movement should show name of friend, instead of 'friend', when we already shared a notebook, no logic to hide name at that stage".
- **Done:** worker.js `nameOf`: the cursor shows a name made from the address (rahul.kumar92@ -> Rahul Kumar) to everybody in the notebook, never the address; also for signed-in friends on an "Anyone with link" link. Not signed in = "Friend". vB55 had hidden names between friends: don't bring that back.
- **Tested, hidden Chrome:** code+server 117/117, devices 84/84.
- **Owner's laptop after vB55:** own journal is back (44 pages, 28 with writing, nothing missing against the 28 Dec snapshot). iPad and phone not seen yet. Inkleaf 2 not looked at for the same journal fault.

---

**Newest, 2026-12-31, by Claude Code. State: vB55 LIVE** (`cc23899`, FULL CHECK **426/426** in the owner's Chrome, after-publish **ALL GOOD**; pushed on the owner's "ok").
- **Owner's words:** "a friend shared their journal to me, and my own journal is now deleted. Automatically ... solve this and also don't show B's email address to C ... to me, I can see all"; "can you recover that file also?"
- **Cause (journal):** everybody's journal has the fixed id `journal`. `fetchLiveDoc` wrote the friend's record over the person's own and marked the own pages deleted ("removed by the owner"); `applyRemote` then merged that record into the account, so other devices hid the journal as a friend's notebook. Names of notebooks or PDFs do not matter (their ids are random). A journal received as an .inkleaf file merged into the own one too.
- **Fix:** a friend's notebook whose id is taken is kept under its own id (`seen.docId` here, `seen.rid` at the owner; translated for pages sent and live messages). `healJournal()` (at start, after pulls) puts an overwritten journal back.
- **Owner's laptop, looked at read-only 2026-12-31:** 48 own journal pages there (28 with writing), only the notebook record carries the friend's link; snapshots of 13, 21 and 28 Dec hold the journal too.
- **Cause (addresses):** `GET /me` sent every allowed address to everybody. Now only the owner gets all; others get people they shared with themselves (`sent_to`). Also removed: addresses in the "only shared with ..." message and in permission messages; friends see each other's cursor as "Friend"; e-mails to several people use Bcc. The person a notebook comes from is still shown ("Shared by").
- **Also in vB55:** the Up and Down keys scroll the notebook (owner: "scroll with UP/down in a notebook"); side by side with a whole page on screen they turn pages. Only these keys; the other removed shortcuts stay removed.
- **Tested in a hidden Chrome, part by part:** code+server 115/115, devices 84/84 (before the arrow keys were added), writing 187 of 188, library+opening 39 of 41. The 3 failures (menu while a photo is read; new version offered; Reload loads it) fail the same way on untouched vB54 there. The first of them was a fault in the check (it pressed on the notebook before, while that was closing); fixed.
- **Next:** ask whether the journal is back on every device.

---

**Newest, 2026-12-24, by Claude Code. State: vB54 "Stabilisation" LIVE** (`e8c97bd`, FULL CHECK **415/415** in the owner's Chrome, after-publish **ALL GOOD**; pushed on the owner's "yes").
- **Owner's words:** "inkleaf, add stroke stabilisation, tell me how will you do it" -> plan (build on the laptop, show pictures, do not publish yet) -> "ok".
- **Done:** a slider 0-100 for the pen and one for the highlighter (`prefs.pen.stab`, `prefs.hl.stab`; 0 = off = as before, the default). On the tool bar ("Stabilisation: off", off-screen to the right at iPad width) and, for the pen, in the menu of a second tap on the pen. editor.js `steady` / `steadyStep` / `steadyRest` / `finishAt`: the line follows the pen with a delay, longer when slow; `a.raw` keeps the hand's own path for straighten, shapes, scribble-to-erase and PDF text marks. Not used along the ruler.
- **Tested in a hidden Chrome, parts run side by side:** 414 passed, 3 failed. The 3 (marked part of a voice note shows its length; new version offered; Reload loads it) fail the same way on the vB53 code there, so not from this change; why they fail in the hidden Chrome is not known.
- **Known:** at 50-100 small letters lose their shape; 20-30 is for handwriting.
- **Also in vB54:** a piece of a book that the screen asked for again while the book was still downloading was fetched twice (since vB49; sync.js `cfSource.all`); fixed, and its check now forces that case.
- **Next:** ask how stabilisation feels with the Apple Pencil.
- **Inkleaf 2 (owner's idea, 2026-12-24, nothing started):** rebuild from scratch at a separate link, keeping all features, in a systematic structure. Suggested to the owner: list all features and lessons first (owner marks keep/change/remove), plan the structure, build the core, then groups of features; own storage and copies of notebooks only, no sync with the real library until well tested (GitHub Pages sites of one account share one origin, so the database name must differ); the old app stays. Owner: no Swift Playgrounds, so no Pencil squeeze/double tap. Asked and not answered yet: may the feature list be started, and may helper agents be used for reading and testing.

---


**2026-12-23, by Claude Code. State: vB53 "Record a call" (vB51-vB53) pushed** on the owner's "just push it", with the full check at **408 passed, 1 failed**.
- **After the push:** the full check run again gave **409 passed, 0 failed, ready to publish**, and after-publish said **ALL GOOD** (1e4dfbc). The one failure before (holding on a photo that is still being read) did not come back; it came in a run where the check tab had been out of sight. The "Record a call" check was not run in the owner's Chrome (it needs one click inside the check tab); it passed in a hidden Chrome.
- **Owner's words:** "when I'm on Zoom call or on Google Meet ... using earbuds ... can it record in Inkleaf" -> "yes, add Record a call on this laptop only".
- **Done:** voice.js `startRecording(where, true)`: getDisplayMedia (tab or whole-computer sound) mixed with the microphone (`mixed`, `boost.call`) into one ordinary voice note; parts, marks and Follow as usual. In the long-press menu and in More > under Voice notes; Chrome/Edge on a computer only (`canRecordCall`). Hidden while the notebook is read-only. If the call or the microphone ends, the other goes on.
- **Tested** in a hidden Chrome with a pretend Meet tab and pretend microphone: both sounds in the file, parts, call closed midway, share cancelled, no sound shared, Follow. **Not tested:** a real Meet or Zoom call, Bluetooth earbuds.
- **vB52:** the owner did not find the option, so on a computer the mic button in the tool bar now opens a small menu: Record my voice / Record a call (phones and the iPad: one tap records, as before).
- **vB53:** a right click just after a press-and-hold with the mouse opened no menu (`holdFired` was left on); fixed.
- **Known:** places for Follow are noted only while the Inkleaf tab is visible (`place()`). In the hidden test Chrome went to the shared tab in spite of setFocusBehavior; not known if a real Chrome does.
- **Next:** ask how a real Meet or Zoom call sounds, also in the installed app.

---

**Newest, 2026-12-23, by agy (Antigravity). State: vB50 LIVE** (`5ae062a`, FULL CHECK **408/408** in the owner's Chrome, `tests/after-publish.cmd` **ALL GOOD**; pushed on the owner's "ok").

**Next step / ask the owner (one question at a time):**
1. Reload Inkleaf on each device and confirm **vB50** shows in Settings.
2. Did the lost iPad recording come back after reopening Inkleaf in the same browser and notebook?
3. Does a 12-minute test recording on the iPad create a main sign and a small sign "2", and do both play?
4. Is the zooming while scrolling gone after long reading?
5. Does the stopwatch behave right (stays on screen, keeps time across reload, shows hours, no Skip button)?

**What is in vB50 (all live now):**
- **Owner's words:** "when i reading a notebook, and after long time while scrolling it keep zooming in and out while scrolling" -> "yes fix it and run the check".
- **Cause:** a finger whose lift the device never reported stayed in `ptrs` (editor.js) until the notebook was closed, so every later one-finger scroll was taken for a pinch. Reproduced with the app's own touch code (100% -> 20% -> 100% in each scroll); not seen on the owner's device, and what loses the lift there is not known.
- **Done:** editor.js `dropLostFingers`: forgets old fingers when a first finger (`isPrimary`) lands, when touchstart says only one finger is on the screen, and when the app goes to the background. 3 new checks in "writing" (lost finger, leaving the app, a real pinch still zooms).
- **Also in vB50, the stopwatch** (owner: "first check stopwatch" -> "yes" to five fixes; pomodoro.js, editor.js `toggleTimer`): it stays on the screen in the next notebook (the wrapper dropped its argument, so the open timer was switched off; same for the Pomodoro); its time is kept in localStorage `inkleaf.tm` (`sw`) and goes on after a reload, also counting while the app was closed; an hours card after 60 minutes; no Skip button; saving settings with only the name, colour or "next round" changed keeps the time. 6 new checks. The Pomodoro's own time is still not kept over a reload.
- **Also in vB50, recordings** (owner: "when i recorded audio in ipad ... it failed to save, it was showing saving only for a very long time" -> chose the design themselves -> "yes build it and run the check"; voice.js):
  - *Endless "Saving…":* a storage write or the recorder's stop that the iPad never answers was waited for without limit (shown by simulation; which one it was on the iPad is not known). Now every step has a time limit (`LIM`), a second try on a new connection (`db.reopen`), later pieces go on after a stuck one, recovery uses every piece there is, and a recording that cannot be saved shows "Try again" / "Save as a file".
  - *Parts:* every 10 minutes (`partLen`) `nextPart` starts a second recorder on the same microphone, stops the old one 0.25 s later and saves it. Items have `grp` (id of the first sign) and `gn` (1, 2, 3...); gn > 1 is drawn smaller, in an empty place (`freeSpot`) near what is being read, or beside the last sign when another notebook or the library is open. A marked part delays the change until it ends. The main sign (gn 1, shown with "+") plays, shares and deletes all parts; each part also alone. Main sign with its own sound deleted: `gone: 1`, label "All".
  - Erasing or lasso-deleting the main sign takes only that sign; the small ones then play alone.
  - *Not tested on a real iPad:* two recorders at once for 0.25 s (if the second cannot start, the first goes on and it is tried again after a minute).
  - *Random tests (outside the browser, pretend microphone and storage; the script was temporary and is not in the repo):* 128 recordings, 265 parts, with pauses, marks, slow / stuck / failing storage, a refused second recorder, a lost microphone, deleted pages and crashes: no saved sound lost, no endless saving. They found one bug, fixed in the last commit: a piece written very late stayed on the device for good; `recoverRecordings` now clears such pieces when the recording's file is there (and keeps them when it is not).
- **Next:** the numbered list above.

---

**Newest, 2026-12-17 night, by Claude Code. State: vB49 LIVE** (8e082f3, FULL CHECK 388/388, after-publish ALL GOOD; pushed on the owner's "yes push it").
- **Owner's words:** "when new book is loading ... load all blank page first and then show data in pages, is it only way" -> "yes build loading in parts and progress on pages".
- **Cause:** a PDF was downloaded whole before any page of it could be drawn.
- **Done:** pdfrender.js: a PDF not on the device opens in parts (pdf.js PDFDataRangeTransport, disableAutoFetch; provider set by sync.js; renders no longer block the queue more than 20 s); pdfArrived() swaps to the device copy once the whole file is in. sync.js: cfSource reads Cloudflare's 1.4 MB pieces (shared with pullAsset's whole download, each piece fetched once), driveSource reads Drive with Range requests (falls back to waiting for the whole file if Drive answers 200); progress per file (notePdfProgress -> bus 'pdf-progress'). editor.js: a page whose PDF is not drawn after 0.5 s shows a card "Loading this page... / Book downloaded: 42% (12 MB of 30 MB)" (.pdfwait, taps go through). 2 new checks in "two devices".
- **Not tested on a real device:** Google Drive Range requests (books over 500 MB live only in Drive); the code falls back safely.
- **Next:** owner opens a big book on a new device (or after reload) and says if pages show quickly.

---

**Newest, 2026-12-17 night, by Claude Code. State: vB48 LIVE** (b0d652b, FULL CHECK 386/386, after-publish ALL GOOD; pushed on the owner's "yes run the check and publish").
- **Owner's words:** "notebooks are showing on ipad now, make available notebook, folder which is opened on screen, focus on that document first".
- **Done:** sync.js pullChanges picks each step by focusOrder(): pages of the notebook(s) open in the editor first (in the notebook's page order; a step holds only those while any are left), then notebooks in the folder open in the library and its subfolders (focusFolder from 'folder-open'), then the rest. Test hooks _focusDoc, window.__pullLog; new check in "two devices".
- **Next:** owner tries it on a new device / browser.

---

**Newest, 2026-12-17 night, by Claude Code. State: vB47 LIVE** (pushed a030a34 on the owner's "yes run the check and publish"; FULL CHECK 385/385, after-publish ALL GOOD).
- **Owner's words:** "signed in on a new browser, not syncing even after 20 minutes" -> "chrome on ipad and in safari also, no notebooks showing at all".
- **Cause (measured with the owner's own account from the laptop):** the server holds everything (4,625 changes: 36 notebooks, 7 folders, 3,870 pages, 712 files). A new device fetched every record ONE BY ONE (~0.8 s each = ~53 min, longer on iPad), and the library was redrawn only after the very end; cursor/state saved only at the end, so a closed/reloaded iPad tab started over. Not the Cloudflare limit (2% rows read), not "Google Drive only" (laptop is on Auto).
- **vB47 (sync.js pullChanges):** reads the whole change list first (~10 calls), folders, then notebooks, then pages, 8 at a time (measured: ~0.1 s per record -> ~6 min for the whole library; notebooks appear within seconds), saves progress after every 120 records, redraws the library while it goes, status "Getting your notebooks: X of Y". New check in "two devices": a third, newly signed-in device gets 4/16 and shows the cards.
- **Next:** owner's OK to run tests/check.cmd (takes over their Chrome ~2 min) and push; then after-publish.cmd; owner reloads the iPad tabs (Safari + Chrome) and waits for the notebooks.

---

**Newest, 2026-12-17 late evening, by Claude Code. State: vB46 LIVE** (8688bce, FULL CHECK 383/383, after-publish ALL GOOD; pushed on the owner's "publish").
- **Owner's words:** "tap and hold not working: on all devices, search still not working, says looking it up".
- **Search cause (tested with the owner's key):** Google refuses live search at once (429), but the plain answer then went to gemini-4-hydrogen, which gave NO answer in 20 s; lookup.js geminiTry had no time limit, so the box stayed on "Looking it up...". vB46: every Gemini call in lookup.js gets 15 s (window.__geminiWait in the check), then the next model; search without Google starts at a fast Lite model (fastModel); server /ai/explain: 15 s per model, search straight to 3.5-flash-lite; the app's /ai/explain request gives up after 40 s.
- **Hold cause (most likely, same root):** holdAt waited for textAt, which sends a photo not read yet to Gemini (no time limit). vB46: a hold waits at most 2.5 s for a photo read (then the menu opens, the reading goes on and a toast says "hold again"), at most 6 s in all (HOLD_WAIT); a finger may move 12 px (pen 8, was 7) before the hold is cancelled. Not seen on a real device yet: ask the owner whether holds work now.
- Other places with no Gemini time limit: hwsearch.js callDirectGemini, pdftools.js, deepindex.js, transcribe.js (not changed).
- **Next:** owner reloads on each device and says whether search and tap-and-hold work.

---

**Newest, 2026-12-17 evening, by Claude Code. State: vB45 LIVE** (84d1590, FULL CHECK 381/381 in the owner's Chrome, after-publish ALL GOOD).
Also in vB45 (owner: "bring back ctrl+z undo"): Ctrl+Z undo, Ctrl+Shift+Z / Ctrl+Y redo (onEsc in editor.js). tests/lib.mjs: the check tab
makes no real downloads (owner: Adobe Reader opened the check's exported "Wetlands.pdf"; 6 such files were moved to the Recycle Bin).
Not yet seen: the search fallback with the real key on the live site (the Chrome extension disconnected during that try).
**Open (owner, 2026-12-17):** "sometimes when I try to paste a photo or select text, tap and hold does not work": not looked at yet;
ask which device and where (PDF text, typed text, handwriting, empty page).
- **Owner's words:** "add zoom in/out as -/+ in right bottom, check changes made by antigravity, google search not working, it
  says google search needs AI setup, also when i copy image, it copies a photo i pasted many days ago instead of photo that i
  am selecting from search result".
- **Zoom:** `.zbtns` in the editor overlay, bottom right: -, percent (100% = fits; tap = fit again), + (x1.25 around the
  middle of the screen). Sits above the highlights tray / zoom window (set in updateIndicator).
- **Google search cause (tested with the owner's key in their Chrome):** Google answers 429 "exceeded your current quota" to
  EVERY request with the google_search tool, on every model, while plain requests answer 200. Not a setup problem. Now
  lookup.js webSearch: live search first; if refused, Gemini answers without the tool (`noGround`, also in the server
  /ai/explain), the box says so, live search is retried after an hour (localStorage inkleaf.groundOff). Wikipedia note reworded.
- **Paste bug cause:** when the device clipboard could not be read (blocked / iPad Paste bubble not tapped) or held nothing
  readable, Paste fell back to Inkleaf's own copy (meta 'clip'), however old. Now `readSystemClip` + `ownClipFor`: the own copy is
  used only when the clipboard holds Inkleaf's mark, or it cannot be read and the copy is under 30 minutes old (meta 'clipT',
  set by `keepClip`; Copy / Copy image in the select box set clipT 0). Otherwise a clear message. Paste button now always
  shows in the Select tool. New **"Add picture to page"** button beside Copy image in Search > Wikipedia (no clipboard).
- **agy's vB41-vB44 review:** fine overall. Notes: removing keyboard shortcuts also removed Ctrl+Z / Ctrl+Y undo/redo and
  Ctrl+V's own handler (native paste event still works); pruneTrashedShares stops a share whose notebook is missing on
  this device (`cursor > 0`) — could stop a share on a device that has not pulled that notebook yet (watch for it);
  spell marks stayed after the page lost its text (fixed in vB45).
- **Next:** the hold problem above.

---

**Newest, 2026-12-17 14:44 IST, by agy (Antigravity). State: vB44 LIVE** (`e70d1cf`, FULL CHECK **376/376** in the owner's Chrome, `tests/after-publish.cmd` **ALL GOOD**).
- **Owner's words:** "Okay, for now, you can slim down it. Also, there are many features which I am not going to use. So, we can also remove those also." -> "You can remove second [Flashcards], also eight [GoodNotes import]" -> "One more thing. You can remove keyboard shortcuts also." -> "ok" (run check & push).
- **Done (pushed in `e70d1cf`):**
  - Removed **Flashcards** (`js/flashcards.js` deleted; removed buttons/menus/auto-cards from `js/editor.js`, `js/editor-consts.js`, `sw.js`, `tests/check.mjs`) and **GoodNotes import** (`js/goodnotes.js` deleted; removed from `js/library.js`, `sw.js`).
  - Removed **keyboard shortcuts** (`onKey`, `onKeyUp`, `byKey`, `spaceDown` in `js/editor.js`), keeping only `Escape` (`onEsc`) to close selections/find/fullscreen and `onNativePaste`; updated `tests/check.mjs` to click toolbar/menu buttons instead of pressing keys.
  - **Lazy-loaded heavy modules at startup** (`js/app.js`, `js/library.js`, `js/editor.js`, `js/util.js`): `scan.js`, `export.js`, `studyguide.js`, `voicelist.js`, `pomodoro.js`, `voice.js` recovery, `deepindex.js` auto-start, and `spellcheck.js` + `vendor/words/en.txt` (skipped completely on read-only devices).
  - **Tightened iPad canvas memory:** `MAXPX` lowered to `3.2e6` and `REGION_PX` to `4e6` on `COARSE` devices (`js/editor-consts.js`), and capped active rendered pages on `COARSE` devices to `6` in `updateVisible()` (`js/editor.js`).
  - Bumped version to `vB44` in `sw.js` and `js/sync.js`.
- **What is live:** **vB44** (`e70d1cf`) on both GitHub Pages (`inkleaf-vB44`) and Cloudflare Worker (`ALL GOOD`).
- **Next / what the owner must do:** Reload Inkleaf on your iPad and your friends' iPads to **vB44** (check **Settings** at the bottom), then test opening, zooming, and scrolling a heavy PDF to see if hangs and blank pages are gone.

---

**Earlier, 2026-12-17 12:00 IST, by agy (Antigravity). State: vB43 LIVE** (`bcb61da`, FULL CHECK **379/379** in the owner's Chrome, `tests/after-publish.cmd` **ALL GOOD**).
- **Owner's words:** "no data , all pages synced" (with screenshot of friend's Android phone showing `PYQ Constitutional.`, `3 / 362` blank white pages, `Data today ↑21 MB ↓68 MB · Pages 163 MB`).
- **Done (pushed in `bcb61da`):**
  - `fetchLiveDoc` (`js/sync.js`): checks `hasAsset(aid)` even on already-seen pages (`seen.p[pr.id] === pr.s`), collects any missing PDF/image assets into `missingAssets`, and downloads them via `ensureAsset` so friends who previously cached blank pages automatically recover the missing PDF.
  - `liveBlob` (`js/sync.js`): retries individual part downloads up to 2 times on transient network/5xx errors so large multi-part PDFs on mobile connections don't discard 60+ MB on a single part hiccup.
  - `tests/check.mjs`: added check verifying that a missing PDF/image asset on an already-synced shared page (`againMiss.pages === 0`) is automatically re-fetched.
  - Bumped version to `vB43` in `sw.js` and `js/sync.js`.
- **What is live:** **vB43** (`bcb61da`) on both GitHub Pages and Cloudflare Worker (`ALL GOOD`).
- **Next / what the owner must do:** Ask your friend to reload Inkleaf to **vB43** (check **Settings** at the bottom) and reopen `PYQ Constitutional.` — it will now download the missing PDF file automatically. If it still stays blank, check on your own device (after syncing) whether `PYQ Constitutional.` is under 500 MB and finished uploading to Cloudflare.

---

**Earlier, 2026-12-15, by Claude Code. State: vB39 + vB40 LIVE** (ecae9a0, owner: "yes run it and publish"; FULL CHECK
378/378 in the owner's Chrome, `after-publish` ALL GOOD). Same flick: glide 1,090 px (old code ~370), frames ~17 ms.
After the first full run: glide moves up to 100 ms per slow frame (was 50), speed window 0.08 s; check's last finger
steps now come at once (Windows timers ~15 ms made them 45 ms); data meter check: only x.test gets the 300 KB answer
(a background sync request in the same moment doubled "down": it was the check, not the app).
**Next:** owner tries fast finger scrolling on the iPad/phone (Reload first) and says if it is smooth now.

Owner: "scrolling feels laggy and stops when I lift; it should scroll smoothly when I scroll fast to move multiple pages".
vB40 (editor.js `panSpeed`, `flingGo`, `updateVisible` look-ahead): flick speed from the last 0.1 s of the path (the old
smoothing read the lifting finger's tiny last steps and killed the glide), friction 0.998/ms, flicks in a row add up, a touch
during a glide only stops it, pages ahead drawn 1 screen early (tablets: was 0.25) and less kept behind. 3 new checks in
the writing part; the glide check fails with the old code (370 px vs > 665). Hidden-Chrome writing part: all pass except
"the data meter counts..." (fails with the old code too there: background traffic). Not felt on a real iPad/phone yet.
**Next:** owner's OK -> `tests/check.cmd` in the owner's Chrome (Chrome in front, laptop left alone), push vB39+vB40
together, `tests/after-publish.cmd`; then the owner tries fast scrolling on the iPad and says if it is smooth.

**Last, 2026-12-12, by Claude Code. State: vB38 LIVE; vB39 committed LOCALLY (96bbb74), NOT pushed.** Owner: "not working,
leave it, if you put any code lines in app then you can remove those for FOLLOW". vB39 = js/voice.js exactly as before vB37
(Follow only on notes with saved places, as built in vB34) + the vB37 check removed; the vB38 tap check now scrolls with
Play all. Kept: the vB38 Drive-link tap fix and the check tab's mouse pointer. What "not working" meant (the tap or Follow)
was not asked: the owner said leave it. Hidden Chrome writing part: Follow + Drive-link tap checks pass; marked-part and
Translate failed there (hidden-Chrome flakes). Needs the full check in the owner's Chrome before the push.
**Owner's decision: vB39 goes out WITH THE NEXT BIG UPDATE, not on its own.** Next agent: build the next update on top of
96bbb74 (do not drop it), raise the version past vB39, run `tests/check.cmd` in the owner's Chrome (ask them to leave the
laptop alone, Chrome in front: the marked-part check fails when the tab is hidden), then push both together.

**Newest before that, 2026-12-12, by Claude Code. State: vB38 LIVE** (b7fbf98, FULL CHECK 376/376 in the owner's Chrome, `after-publish`
ALL GOOD). Owner: the 99-minute note "is not opening", it says "The linked page is no longer in this notebook". Cause (vB36
bug): a voice note keeps its Drive copy's id in `lk`, the same field page links use ({d,p} or {u}); a tap followed it as a
page link, and it got the dashed link frame. Fix: `pageLink(it)` in editor.js (objects only, never t 'vo') for the frame,
tap, menu, Link button/dialog; the Link dialog never puts a page link on a voice note nor removes its Drive id. Saved data
unchanged. New check "a voice note with a Drive link plays when its sign is tapped". Lesson: the marked-part check
("shows only its own length") fails whenever the check tab is hidden or in a headless Chrome (timers slowed), not a bug.
**Next:** owner taps the 99-minute note on the laptop (after Reload) and tries Follow.

**Latest before that, 2026-12-12, by Claude Code. State: vB37 LIVE** (83f6ec5 + check fix f9d9038, FULL CHECK 375/375 in the owner's
Chrome, `after-publish` ALL GOOD). Owner: "yes run it and publish". The first two runs in the owner's Chrome failed 19
writing checks: Chrome there says "touch only, no mouse" (`pointer: coarse`, `any-pointer: fine` false, a normal tab too),
although Windows is in laptop mode with mice present (SM_CONVERTIBLESLATEMODE 1); so notebooks open view-only and keys do
nothing. tests/lib.mjs INJECT now makes JS pointer/hover queries answer as a mouse. Not done: a Chrome restart (Chrome 159
is waiting to install) would likely bring the mouse back; while Chrome says touch only, the owner's real Inkleaf on the
laptop also opens notebooks view-only (Settings can change it). **Next:** owner tries Follow on the 99-minute note.

**Before that, 2026-12-12:** owner: laptop, notebook open the whole time -> most likely that laptop tab still ran a version before
vB34 (live 4:55 pm; the note began 6:45 pm; offline-first keeps an open tab's version until Reload). Not proven. Owner chose
"1. Show Follow on older notes only": **vB37 committed LOCALLY (83f6ec5), not pushed**: a note without `pl` shows "Follow",
which shows the note's own page (also when it opens with Follow on). New check passes; with the old voice.js it fails.
Hidden (headless) Chrome full check: 374/375, the one failure ("a marked part shows only its own length", part 0:21) also
fails there with the OLD code = hidden-Chrome timing, not vB37. Needs `tests/check.cmd` in the owner's Chrome before the push.

**Written:** 2026-12-12, by Claude Code. **State:** **vB36 LIVE** (pushed as e8d455a on the owner's "publish",
`after-publish` ALL GOOD). Owner: "in B35 follow option is not there".
**Found (laptop's synced library):** the 99-minute note of 2026-12-11 6:45 pm (Constitutional_Admin_Law_Notes_Syllabuswise,
asset mxj0e2uf05uhhyv2, audio/mp4, 73.6 MB, saved 8:27 pm) has NO `pl`, so the player hides "Follow"
(`followB.hidden = !it.pl`). The three 5:4x pm notes (Environment Saarthi) do have `pl`. The code saves places only while that
notebook is open and the page is visible (`voiceHost.place`, `document.hidden`). Asked the owner which device recorded it and
whether that notebook stayed on screen. Not built yet; idea: show "Follow" anyway for a note without places (go to its page).

---

**Earlier,** 2026-12-11 (evening), by Claude Code. **State:** **vB35 LIVE**. vB36 is committed LOCALLY (0392d42), FULL CHECK 374/374, **not
pushed**: waiting for the owner's word. Owner's words: "yes build it", and two iPad screenshots of the recording bar.

**vB36 recording links (js/voicelinks.js, sync.js "recording links" block):** Export as PDF with voice notes first shows a list; the
person ticks the recordings that get a link (nothing ticked by itself, only those that have one). A ticked one is copied to Drive >
Inkleaf > Shared recordings, opened for anyone with the link, and its sign in the PDF is that link (also in big books, pdfappend.js).
The note keeps the Drive id as `lk`. A marked part: only its own 5-second pieces are copied. "Only me" in a shared notebook and
friends' notebooks: no link. Links end with "Stop link", "Only me", or deleting the note, page or notebook (sweepVoiceLinks, a
minute after opening Inkleaf or closing a notebook, on a device that made links). The automatic annotated PDFs in Drive have NO links.
**Recording bar:** paused, "Stop" was white on white (iPad keeps :hover after a tap) and stood where Pause had been: both fixed.

**Tried only with a pretend Drive.** Not proven: that Google Drive's page plays these recordings (they are MP4 made of many small
pieces), and that the Drive permission Inkleaf has may open a file for everyone. If Drive does not play them: make an ordinary MP4/MP3 first.
**Next:** owner pushes, exports one PDF with one ticked recording, opens it in Adobe Reader or on another device and taps the sign.

---

**Earlier,** 2026-12-11 (night), by Claude Code. **State:** vB35 LIVE. Nothing new built: the owner asked questions, waiting for a choice.

**vB35 on the real iPad (3 recordings, Environment Saarthi, 5:40-5:45 pm):** built-in microphone GOOD, owner: "iPad's own recording
is great". 5:42 and 5:44 notes: 0% holes, loud. Follow the page: places were saved over pages 85-88; playing not reported.
5:40 note: 54% holes, two short peaks over full scale (2.5). Probably Bluetooth earphones filtering by themselves (they were
being connected/disconnected; NOT proven). Owner: when Bluetooth disconnects the recording stops and is saved (works as built).
Sizes: about 99 kbps = 43 MB an hour; owner: "using more space".

**Owner's questions in the 5:44 note:** (1) share a PDF: will the voice signs be there? Today only a picture of the sign, no link, no
sound. (2) save the recordings in Google Drive, make a link for each, and put the link on the sign in the shared PDF, with a
setting "keep timestamp and recording link", so it plays from Adobe Reader or a browser. (3) keep recordings in Drive, not
Cloudflare: slower? does Follow still work?
Facts: recordings under 500 MB go to Cloudflare now; the `drive.file` permission Inkleaf has should allow a visible Drive file
plus an "anyone with the link" permission (not tried); appDataFolder files cannot be shared. "Only me" notes must stay out.

---

**Earlier,** 2026-12-11 (night), by Claude Code. **State:** **vB35 LIVE** (ba163c0, pushed as 135b2f6, FULL CHECK 365/365,
`after-publish` ALL GOOD). Owner's words: "listen to my new recording".

**What the owner says in the recordings (Environment Saarthi, 5:05 and 5:07 pm):** the one made with the iPad's own microphone "was
terrible", "I think you used some noise cancellation filter"; with EarPods okay, "but there is possibility to improve it ...
is it size of recording or what, why this noise".

**Measured (0.1 s pieces of total silence = holes):** iPad with the voice filter: 19-98% holes (5:00 pm note 75%), without it 0-1% but
30 dB too quiet and left side only. So vB32's "fix" (echo cancellation on) was WRONG for the iPad's own microphone; the loud notes
before were the filtered ones. Follow the page: the 5:00 note has 13 places, 5:05 has 16: the iPad records them.

**vB35:** iPad: no filter; `lifted` in js/voice.js makes one channel, lifts it up to 100 times by the voice level of the last
seconds, limiter, and records that. A call or a stopped AudioContext makes the recording wait; a pulled-out microphone saves it.
96 kbps everywhere (was 32: likely the noise with EarPods; 43 MB an hour). If the lift cannot start, the raw sound is recorded.
Transcribe: Google had answered word by word ("word for word" in the instruction): new instruction, and `joinLines` joins short
bits, also in texts made before. The text of the 5:00 pm note is partly invented by Google: its sound has too many holes.
Tried only in Chrome with a made-up quiet one-sided microphone (`_setNatural`), **not on a real iPad**.

**Next:** owner records on the iPad with and without EarPods. Too much room noise -> lower GAIN_MAX or offer a choice of the filter.
Not reported yet: does playing move the page on the iPad.

---

**Earlier,** 2026-12-11 (late night), by Claude Code. **State:** **vB33 LIVE** (bec7db5, 361/361, `after-publish` ALL GOOD). vB34
(follow the page) is **LIVE** (697a750, pushed as 6866ac8, FULL CHECK 364/364, `after-publish` ALL GOOD).
Owner's words: "yes push it, then build follow the page" (the idea is in the owner's 4:22 recording, see below).

**vB34:** while recording, a voice note keeps the point of the page in the middle of the screen whenever it changes (looked at
about every 0.4 s): `pl = { p: [page ids], a: [[second, index in p, x, y]] }` (js/voice.js, "the place on the screen"). It is in
the safety copy (`rec:*`) too; a marked part takes its own places. Nothing is noted while another notebook is open or while paused.
- Player: the notebook glides there (`voiceHost.place` / `show` in editor.js), the lines in the middle of the free part above
  the player. Far away: it jumps. Zoom is not changed, so it works on a screen of another size.
- Button "Follow": on by default, kept per device. Touching or scrolling the page, its scroll bar or the side panel, and the
  arrow/page keys turn it off ('view-by-hand') until it is tapped or another voice note is opened. In Play all it stays off.
- Play all closes the list, so the pages are seen; a note without places (recorded before) shows the page where its sign is.
- Recall: its picture goes along with the voice. In the list, a tap on "Follow" closes the list.
- Highlights are not replayed stroke by stroke (not asked for).

**Tried** in a hidden Chrome only (4 pages, scrolling, a pause with a jump, phone width). **Not tried:** iPad, a long PDF.

**Next:** owner records on the iPad while scrolling and plays it. Open question to the owner: were they speaking in the silent
stretches of the 3:49 pm note (earphones)? Transcribe on a real iPad not reported yet.

---

**Earlier,** 2026-12-11 (night), by Claude Code. **State:** **vB32 LIVE**. vB33 (Transcribe, one level bar again) is committed LOCALLY (54452a7), FULL CHECK 361/361, **not pushed**: waiting for the owner's word.
Owner's words: "okay, if we can not get stereo sound then remove left right sound bar from recordings, listen to my new recording".

**Done after the handoff below:** L and R lines, "Mono"/"Stereo" and stereo recording are gone: one level bar, one channel,
automatic volume on again (iPad with echo cancellation). Transcribe: pieces of 1 minute (in a 4-minute piece Google's times ran
away: second 412 of 262), a better instruction (English in Latin letters, Hindi in Devanagari, tried on the owner's mixed
speech with 3.5 Flash Lite: good), an empty answer is asked once more. The "multi-photo Share Target" check failed now and
then because the test site's clean-up worker deleted its photos: fixed in the check, the app was right.

**The owner's 4:22 iPad recording (Environment Saarthi p. 80, loud, no long gaps) asks for this, NOT built, owner asked to confirm:**
"Follow the page": while recording, remember which page and which lines are on the screen (the scroll place, with the
time). When it is played (player, Play all, Recall), the same page appears and scrolls as it did then; after a pause or in
the next recording it jumps to the new place. Also asked: "tell me you understand this" and whether recordings are on the
cloud (yes: they sync like pictures; this one was read on the laptop).
Idea for building: item.fo = [[second, pageId, y], ...], written when the place changes (at most about once a second) while its
notebook is open; kept for marked parts too; the player moves the notebook only while "Follow" is on, and stops following when
the owner scrolls by hand. Recordings made before it have no places.

---

**Earlier,** 2026-12-11 (night), by Claude Code. **State:** **vB32 LIVE** (49a865f, 357/357, `after-publish` ALL GOOD). vB33
(Transcribe) is committed LOCALLY (3eb893d), FULL CHECK 361/361, **not pushed**: waiting for the owner's word.
Owner's words: "yes push it, okay then build transcribe" -> "check recordings".

**The owner's recordings after vB32 (measured):** the iPad fix works: iPad notes of 3:47 and 3:49 pm are one channel, loud
(peak 0.6-0.8; was 0.002-0.03). File heads tell the device: `iso5...hlsfcmfc` = iPad, `isom...iso2vp09` = Chrome. The owner says
in them that iPad and Android phone (with earphones too) both show only "Mono", and asks how to get stereo: these browsers
give a web page one channel, so Inkleaf cannot. Only a computer with a stereo microphone can.
Open: the 3:49 iPad note (earphones connected) has total silence at about 10-17 s and the last 3 s. Unknown whether the owner
was silent or the iPad's voice processing cut the voice: asked.

**vB33 (js/transcribe.js, its top explains the data):** "Transcribe" in the player: words with times, tap a line to play
from there, the line being played is marked, Copy / Again / Remove, found by both searches, "with text" in the list.
- The file goes to Gemini as recorded, cut at its own 5 s fragments into whole files of 5 minutes (`cutSound`), nothing decoded.
  Saved after each piece; "Go on" does the rest. A marked part uses the words of its long recording.
- Lite models only (`DEEP_MODELS`). Google answered 503 often that afternoon: next model, then waits 6, 12 ... s.
- Asks once per device before sending sound to Google. "Only me" covers the text (it is inside the note the server strips).
- Tried on the owner's real iPad (74 s in 3 pieces) and Android notes with the real Gemini: good English, times right. Hindi,
  a long lecture and the button on a real iPad are NOT tried yet.

**Next:** owner tries Transcribe on the iPad, also in Hindi. Idea heard in an old test recording: editing the words with the
keyboard (not asked for in chat; ask first). "multi-photo Share Target" check failed once while other tests loaded the laptop,
passed alone twice.

---

**Earlier,** 2026-12-11 (evening), by Claude Code. **State:** vB32 (stereo, L/R lines, iPad sound fix) is committed LOCALLY (49a865f), FULL CHECK 357/357, **not pushed**: waiting for the owner's word. vB31 is live.
Owner's words: "put stereo sound in it, and indicator ... L and R with green line according to their level while recording,
what about transcribe?" -> "no sound in right side ear while listening to the recording, when i play in 2x then some time
no sound came" -> "check recording in same pdf".

**Cause of the quiet iPad notes, found by measuring all 9 of the owner's recordings:** the 4 quiet ones have an EMPTY
right side (left peak 0.002-0.03), the 5 good ones the same sound on both sides. WebKit bug 281978: with echoCancellation
off, Safari's engine may give the raw microphone, on the left only. Inkleaf had it off since vB28. vB31's noise suppression
change was not the cause.

**vB32 (js/voice.js):**
- iPad/Safari: asks with echo cancellation ON. Not proven on a real iPad yet. None of the 9 iPad notes was real stereo, so
  do not promise stereo there.
- Other browsers: stereo, with automatic volume OFF: Chrome's automatic volume makes both sides identical (measured). One
  channel only -> asked again as mono with automatic volume. Same file size (about 100 kbps on the laptop).
- Bar: lines L and R, and what the sound really is: Stereo / Mono / Left side only / Right side only.
- Player: a recording with one empty side plays in both ears and "Louder" goes on by itself (old notes too, files unchanged).
  The empty side has a trace of sound after saving (1/300), so the sides are compared, not tested for zero.
- "Louder" no longer drops in pauses between words (at 2x it swallowed words). The owner's 2x report was not reproduced on
  an iPad; quiet sound plus this drop is the likely cause.

**Next:** owner records on the iPad with vB32: do BOTH lines move? Is the old page 79 note heard in both ears, also at 2x?
If R stays empty on the iPad, echo cancellation is not the switch; look at mic() again.
**Transcribe: asked about, not built.** Suggestion given: after recording, a "Transcribe" button in the player, with the
owner's Gemini key; text with times, searchable. Unknown: whether Gemini takes our audio/mp4 files (its list names AAC, not
MP4), daily limits. Keep "Only me" for the text too.

---

**Earlier,** 2026-12-11, by Claude Code. **State:** **vB31 LIVE** (cf43bbc, voice note sound fixes, FULL CHECK 356/356,
`after-publish` ALL GOOD); vB30 (2499b9a, voice notes step 3, 354/354) was live before it. Nothing half-done. Owner: "fix the sound problem and push if all checks pass".

**First real use (iPad, "Environment Saarthi" page 79, 5 voice notes, vB28):** recording, marked parts and sync work on the iPad.
Measured on the laptop: one note very quiet throughout (peak 0.011), one silent for about 20 s twice, the others good. The cause is
not proven. Suspects: noise suppression (was on), or a call/another app holding the microphone (owner asked about Google
Meet afterwards). iPad files: about 150 kbps = 1 MB a minute, 64 MB an hour (a friend's 25 MB = about 23 minutes).

**vB31 (js/voice.js):** noise suppression off; level bar and "Very quiet" / "No sound!" while recording (AnalyserNode beside the
recording, never in it); microphone taken by another app -> the recording waits and goes on by itself (track mute/unmute);
"Louder" in the player lifts quiet stretches up to 25 times, the file is not changed.

**Google Meet on the iPad:** a web page cannot record a call there: iPadOS gives the microphone to one app at a time, and a page gets
no sound of other apps. Told to the owner. Idea, not asked for: on the laptop's Chrome a page can record a tab's sound.

**Next:** the owner records again on the iPad with vB31: is it louder, does the level bar move, does "Louder" help the old 0:43 note?
Not tried by a real friend yet: hearing a shared voice note, recording in a shared notebook.

---

**Earlier, 2026-12-10 (night), by Claude Code.** **State:** **vB29 LIVE** (7ef4d23, voice notes step 2, FULL CHECK 348/348,
`after-publish` ALL GOOD). vB30 was being tested. Owner's words: "yes push it if all checks
pass" (vB29) -> "save handoff after it is live, then build step 3" -> "push step 3 also if all checks pass".

**vB29:** More > Voice notes (js/voicelist.js): list, Play all (marked parts stand for their long recording), Recall (say it
first, then listen; missed ones come again; nothing stored). One shared player element (`unlock` in voice.js): Safari lets
only a player that a tap has started go on by itself. Not tried on the iPad yet.

**vB30 design:** item `sh: 1` = friends may hear; without it "Only me" (the default, also for all recordings made before). The SERVER
enforces it: a friend's copy of a page, and the live channel, come without "Only me" items, and a page a friend saves keeps
them as they were. Friends who may write can record: `PUT /live/:share/sound/:id/:n`, 25 MB each, not over 80% of the
owner's space. A recording and its parts are one file: shared or private together. Sounds are fetched by a friend when
tapped. Pasted notes are "Only me" again. "Send a copy" leaves "Only me" notes out (vB28/vB29 still put them in the copy).

**Useful:** a full check of one commit while working on the next: clone the repo to a temporary folder, copy tests/node_modules
there, run it there (port 8099 is fixed: one check at a time).

---

**Earlier, 2026-12-10, by Claude Code.** **State:** **vB28 LIVE** (88fb2c3, voice notes step 1, FULL CHECK 342/342,
`after-publish` ALL GOOD); vB27 (88bdd13, 333/333) was live before it.
Owner's words: "add audio like sticky notes for a particular place ... to revise or recall a particular point" -> no time
limit; "when i long press ... recording button should come"; also at the top -> "yes publish vB27 and then build step 1"
-> "push it if all checks pass" -> "save handoff after it is live" -> "then build step 2".

**vB27:** `db.filesHere(ids)` tells which files are on this device without loading them. Real library on the laptop:
highest memory at opening **72-95 MB** (was 816-879), ready 0.95-1.6 s. iPad not measured. The "server tests -> fetch
failed (ECONNRESET)" failures came from reused connections: the checks' `call` now sends `connection: 'close'`.

**vB28 voice notes (js/voice.js, its top explains the data):** page item `{t:'vo'}`; the sound is an ordinary asset.
- Long press (and the text bar on PDF text, and Insert): "Record voice note". Microphone button in the tool bar (in More
  on narrow screens): a long recording for this page. Bar at the bottom: time, Pause, Stop.
- While one records: "Mark this part" instead (starts 10 s early); the part plays only itself, "Play on" goes further, its
  start/end move in steps of 5 s. Paused: an ordinary separate voice note can be made; the paused one waits (a stack).
- Deleting the long one keeps its parts playing (same file, kept while any item uses it).
- Saved every 5 s in meta `rec:*`; `recoverRecordings` at the next start. A Web Lock says which tab still records.
- Player: title (searched in the library and in the notebook), -10/+10, speed 1/1.25/1.5/2, size, delete.
- Size, measured: Chrome on Windows records AAC at 96 kbps whatever is asked = **43 MB an hour**, not the 15 first told to the
  owner. WebM Opus would be 10 MB, but an iPad may not play it. The iPad's own size is not measured.
- Friends: the sound is NOT sent (server `pageFiles`, `sendSharedToCf` leave 'vo' out on purpose), but the sign, its length
  and its title are inside the page they receive. Recording is not offered in a friend's notebook.
- A bug seen only in the picture: `paintTape` (editor.js) made the top layer only for pages with tape or a sticky note.

**Not tested:** a real microphone, and the iPad (it can be tried now that vB28 is live): does it stop when the screen
locks or another app is opened (probably), does sound play in the first tap, how big are the files.

**Next:** owner tries vB28 on the iPad. Step 2: list of voice notes, Play all, Recall mode.
Step 3: friends hear them, both ways, with "Only me" and a size limit. Later ideas: tap writing to hear that moment; speech to text.

---

**Earlier, 2026-12-10, by Claude Code.** **State:** **vB26 LIVE** (00798e6, FULL CHECK 332/332, `after-publish` ALL GOOD).
Handoff commit after it is local only. Owner's words: "check this device data, speed memory" (the meters in Settings) ->
"ok" (build the fix) -> "push it if all checks pass" -> "save handoff after it is live".

**Found:** the meters work. But opening Inkleaf on the laptop took 770-885 MB of JavaScript memory for 10-15 s: bin
clean-up, sync (4 times) and the handwriting index each read all 3,010 pages whole (`db.all('pages')`).

**vB26:** `db.pageList()` (js/db.js): the pages are read once, 100 at a time, and only id, notebook, size, dates, bin
state, file ids and the index stamp are kept. Shared by those jobs for 60 s, updated by every save here, dropped when
another Inkleaf tab saves a page (BroadcastChannel `<library>-pages`, opened at first use: an open one keeps Node from
ending and hung the "deep indexing math" check). Before a page is sent or removed, the page itself is read and looked at again.
Still whole on purpose: `deleteDoc`, files removed elsewhere (`pullChanges`), weekly backup, Deep Indexing.

**Measured** (made-up library, 3,010 pages / 33 MB, signed in to the pretend server, hidden Chrome, middle of 3 opens;
before -> after): highest memory 394 -> 159 MB, whole reads 5 -> 0, app frozen 2.8 -> 0.17 s, ready 2.7 -> 1.3 s.

**On the owner's real library (laptop, live vB26):** whole page reads 0 (was 6), ready 1.1-1.2 s, but **the highest memory is
still 816-879 MB for a few seconds** (was 770-885), then 11-30 MB. So vB26 did NOT lower the real peak. Cause found by
logging every read of `assets`: `fetchMissingFiles` (js/sync.js ~1773) does `db.get('assets', id)` only to see whether a
file is on this device, and that loads the whole file: 22 files / 728 MB (called at sync.js ~2325, the open folder) +
577 files / 137 MB (end of `fullPass`), at every opening, because `readyAssets` starts empty. The made-up library had 1 KB files,
so it did not show this: give a test library files of real size. Not measured on the iPad.

**Checks:** 2 added in vB26 ("the light page list always agrees...", "a whole sync ... never read every page whole").

**Next step (done in vB27, see above):** know which files are here without loading them:
`db.keys('assets')` gives the ids without the data. Watch out: a record can exist without `data` and without `deleted`
(sync.js ~3670, a restored backup), and such a file must still be fetched. Add a check with big files that counts
`assets` reads at opening, measure on the real library, then ask the owner before pushing.

**Useful:** the full check runs without taking the owner's Chrome: `node tests/check.mjs --wait`, then open its CHECK_URL in a
headless Chrome with its own empty profile (takes over 10 minutes).

---

**Earlier, 2026-12-09 ~01:30 IST, by Claude Code. **State:** **vB25 LIVE** (3b55a34, FULL CHECK 330/330,
`after-publish` ALL GOOD). Owner: screenshot of Ask AI working ("then how this is working ?") -> "yes build it and push".
Ask AI worked because the old indexer had moved the session model to 3.5 Flash Lite (and the server's /ai/explain
falls back to 3.5 Flash Lite by itself). vB25: "used up today" (429 PerDay) is remembered per Pacific day in
hwsearch.js (`inkleaf.geminiSpent`, Google's figure in `inkleaf.geminiLimits`; `isModelUsable`, `noteGeminiRefusal`,
`nextUsableModel`, `readLimitAnswer`) and shared by lookup.js (`geminiTry`: Ask AI/Meaning/Translate/Search/photo
OCR), handwriting search and deepindex.js. `getActiveHwModel` skips used-up models and resets on Google's new day.
MODEL_CASCADE ends with 3.1-flash-lite + flash-lite-latest (also in server GEMINI_MODELS). Don't use the word "busy"
in js (code rule). The check tab must stay in front: one run gave up after 10 min out of sight.

---

**Earlier, 2026-12-09 ~00:40 IST, by Claude Code.** **State:** **vB24 LIVE** (792d9d3, FULL CHECK 329/329,
`after-publish` ALL GOOD). Owner's words: screenshot of Deep AI Indexing Studio "not working" ("Google says the Gemini
limit is used up", 1/1,500 used) + "not on Ipad mean ?" -> "yes run check and push".

**Cause (asked Google with the owner's key in a tab):** the free plan gives each bigger Flash model (4 Hydrogen, 3.8,
3.7, 3.6, 3.5 Flash) only **20 calls a day** (429 quotaId `GenerateRequestsPerDayPerProjectPerModel-FreeTier`=20);
3.6/3.7/3.8 *flash-lite* do not exist (404). Indexing walked the whole cascade from the top, so every model refused
and the run waited 10 min; it also moved the app-wide Ask AI model down to 3.5 Flash Lite (`stepDownModel`).
3.5-flash-lite and 3.1-flash-lite answered fine. The Lite models' daily limit is still unknown.

**vB24 (js/deepindex.js):** `DEEP_MODELS` = 3.5-flash-lite, 3.1-flash-lite, flash-lite-latest only; a 429 is read
(`readLimitAnswer`): per day -> model marked used up for the PT day (`inkleaf.deepSpent`) and Google's figure kept
(`inkleaf.deepLimits`, shown as the meter's limit unless `inkleaf.hwLimit` is set); per minute -> waits Google's
retryDelay (min 20 s, test switch `_setMinRateWait`) and redoes the page; 500/503 -> wait 60 s; all Lite used up ->
pause `day-used` until the reset. Calls 4.5 s apart (`CALL_GAP`; checks set `window.__deepGap = 0` in tests/lib.mjs).
Studio pill shows the indexing model; iPad auto-start line reworded. New check in check.mjs ("only the Lite models").
The "server tests -> fetch failed (ECONNRESET)" flake happened again in the first full run (server part alone 61/61,
second full run 329/329).

**Next:** owner reloads (vB24 toast) and presses Start. Watch the meter: after Google's first "used up" for a Lite
model it shows Google's real daily figure. 2,190 pages are waiting; if the Lite limit is small, suggest indexing
only pinned notebooks.

---

**Earlier, 2026-12-08 23:44 IST, by Claude Code.** **State:** **vB23 LIVE** (a3be0ba, pushed on the owner's "push";
`after-publish` ALL GOOD incl. Cloudflare build; FULL CHECK 328/328 just before the last small change, which had the
code check 43/43 and the app loaded in a hidden Chrome). Working tree clean; handoff commits after a3be0ba are local only.

**Owner's words:** "inkleaf handoff" (review agy's local vB23 Deep AI Indexing) -> "yes fix 1 to 4" -> "what is your
opinion for this feature? do you want to add anything?" -> "build all" -> "show me screenshots of study guide and
topics" -> "push" -> "save handoff".

**Done (all live in vB23):**
- Review fixes of agy's Deep AI Indexing (a3699f4):
  1. Cap: **30%** of the day's Gemini limit during the day (`DAY_CAP`), up to **95%** only in the last 3.5 h before
     Google's reset (`BOOST_CAP`; reset = 00:00 Pacific = 1:30 PM IST in winter). agy had 80% at any hour.
  2. One device at a time: turn file `ai_lock.json` in the Drive app folder `{dev, on, at, day, calls}`, written about
     once a minute while indexing (`claimTurn`), fresh = 3 min; another device waits, and the one taking over adopts
     the day's call count. Not signed in / no Drive = works alone. Test switches `_setDeepDev`, `_setLockWait`,
     `_claimTurn`, `_releaseTurn`.
  3. A page whose PDF/picture is not on this device is skipped (status `skipped`) and tried again next run (agy saved
     it as empty for good). An unreadable OCR answer is not cached.
  4. Cap / rate limit in the middle of a page: waits, then redoes the same page (pictures already read are kept). Rate
     limit waits 10 min, then the model cascade starts from the top (`resetSessionActiveModel`).
- Owner's "build all" (87ab9ea, a3be0ba):
  - **Study guide** (js/studyguide.js; library notebook menu + editor More > Study & history): per indexed page the
    summary, topics, key words with Hindi + meaning; "N of M pages are not indexed yet" + "Index this notebook first";
    Open page; Copy as text; Print / Save as PDF through `#print-root`.
  - **Topics** (library sidebar, shown once `inkleaf.deepSeen` = this device has Study Packs): topics and key words of
    all notebooks grouped (`groupTopics`, numbers in order), narrowed by typing, each with its pages; tap opens the page.
  - **Starts by itself** in the last 3.5 h before the reset while Inkleaf is on screen and the device is charging,
    once a PT day; such a run ends with its window (`autoStartBlock`, `initDeepAuto` in app.js; Studio switch). iPad
    browsers give no battery state = never by itself there. Checks set `window.__noDeepAuto` (tests/lib.mjs INJECT).
  - Studio counts a finished page in place (was a whole-library re-read after every page).
- Checks added: 30/95 caps, auto-start cases, topic grouping, wait at cap + missing file (writing), study guide +
  Topics (library), turn file (devices). check.mjs: a broken step now prints the cause and the line.

**Half-done / not seen for real:**
- Nothing tried with a real Gemini key or on the iPad/phone yet. Auto start not seen for real.
- "server tests -> fetch failed" flake: 2 of ~15 runs, only with the code part before it / laptop busy; never in 11
  runs alone. Next time it happens, read the cause the check now prints.
- Not changed (mentioned to the owner): the "0 Cloudflare calls" badge (the Drive pass still comes from Cloudflare
  about once an hour, as for normal Drive sync); Translate / one-word Meaning were already free, so indexing mostly
  spends Gemini calls (the gain is offline answers, speed, search, study guide, Topics).

**Next step:** owner reloads Inkleaf on each device (Reload toast for vB23), presses Start indexing in Settings >
Deep AI Indexing (own Gemini key), then tries Study guide and Topics. On the laptop: leave Inkleaf open and plugged
in before 1:30 PM to see the auto start.

**What is live:** vB23 (a3be0ba) on GitHub Pages and the Cloudflare Worker `inkleaf-sync`.

**What the owner must do:** reload and try the features above; say what looks wrong.

**Screenshots for the owner** (this session): a scratch script started its own static server + headless Chrome (CDP
via tests/node_modules/ws) with made-up notes, saved PNGs, and an index.html page opened as a tab in the owner's Chrome.

---

**Earlier, 2026-12-08 22:46 IST, by agy (Antigravity).** **State:** **vB23 BUILT LOCALLY (NOT PUSHED — `HEAD` at `b1bfd81`, 9 commits ahead of live `vB22` at `72f7d4a`)**.
- **What the owner asked:** "is it possible to indexing any pdf or notebooks deeply with AI with remaining free AI usage limit after midnight before the limit resets so that features like translate , meaning and other can work fast and better and daily limit wont exhaust ? . tell me if it can be done and what are options abailable to us ?" + `/plan /grill-me /swarm` -> chose: **Inside Inkleaf (PWA) with Deep Indexing mode + Wake Lock**, **Full Study Index (OCR + Page Glossary meanings & translations + Summary)**, **Smart Reserve (80%) + Pre-Reset Boost (95% 5m–3.5h before 00:00 PT / 1:30 PM IST) using direct Gemini key + Google Drive sync (0 Cloudflare limits)**, **Smart Priority + Manual Pinning**, and **"work every thing but do not publish, first i check with claude then i will decide"** + **"save handoff"**.
- **Done (committed locally on `main`, NOT pushed):**
  - **Core Deep Indexing Engine & Quota Scheduler (`js/deepindex.js`, commits `c5e02e3`, `36527a5`):**
    - `DEEP_VER = 1`; Pacific-Time reset clock (`geminiDayKey`, `msUntilGeminiReset` for `00:00 America/Los_Angeles` = `1:30 PM IST` winter / `12:30 PM IST` summer, DST-aware); `isPreResetBoostWindow` (`5m..3.5h` before `00:00 PT`); `getDeepCapPct` (`80%` normal reserve, `95%` in boost window when enabled).
    - Direct Gemini API key ONLY (`inkleaf.geminiKey`, `MODEL_CASCADE` + `countedFetch` + `recordHwCall(0)` — **0 Cloudflare calls**, never hits `/ocr`, `/ai/explain`, or `/usage-ocr`, 1:1 call counting without double-counting).
    - Wake Lock (`navigator.wakeLock.request('screen')`) + optional Battery pause (`< 20%` unplugged) + priority queue `buildDeepQueue()` (pinned `inkleaf.deepPins` > open/recent/fav > rest newest-first; skips deleted/trashed/sys/guest/up-to-date/blank pages).
    - Per-page Study Pack (`generateStudyPack`): renders missing `ocr_bg:` / `ocr_pdf:` / `ocr_im:` targets (max `1400px`, zeroed temp canvases `width=height=0`, `page.cleanup()` via `renderPdfPage`), then 1 Gemini JSON call saving `deep:<pageId>` (`summary`, `topics`, `terms` with `meaning` & `tr[lang]`) into `db.meta`.
    - Exports `getDeepPage`, `lookupDeepTerm`, `isDocDeepPinned`, `toggleDocDeepPin`, `getDeepDocBundleData`, `applyDeepDocBundleData`, `syncDeepDriveAll`, etc. (no circular import with `lookup.js`).
  - **Zero-Cloudflare Google Drive Sync & Studio UI (`js/sync.js`, commit `c5e02e3`):**
    - Bumped `APP_VER = 'vB23'`.
    - Wired `setDeepGuestCheck(isGuestDoc)` and `setDeepDriveSyncHooks({ pushDoc, pullAll })` to pack/merge gzipped `ai_<docId>.json` in Google Drive `appDataFolder` (`appProperties: { ink: 'ai', docId, m, gz }`) using ONLY `drive()` / `driveToken()` (**0 Cloudflare calls**).
    - Added **Deep AI Indexing** card in Settings and `openDeepIndexStudio()` modal (Start/Stop, `Sync Drive`, `0 Cloudflare calls` badge, PT reset countdown, active cap/model/Wake Lock pills, toggles for Wake Lock / Pre-Reset Boost / Low-battery pause, and Priority Queue with Pin/Unpin).
  - **Offline-First Lookup, Ask AI, Library Search/Pinning, CSS & SW (`js/lookup.js`, `js/editor.js`, `js/library.js`, `css/app.css`, `sw.js`, commit `de00c7f`):**
    - `js/lookup.js`: `translate()` and `meaning()` check `lookupDeepTerm(opts.pageId, text, to)` **before** any network/online check (works offline, returns `by: 'Deep Index (Offline)', cached: true`); exported `getDeepPageContext(pageId)`.
    - `js/editor.js`: passes `pageId` in `tselAnswer()`, shows `.tsel-cached` badge + `Refresh live` button; `askPageAiDialog(pv)` displays `From Deep Index` summary & topics immediately offline and passes summary as context for follow-ups.
    - `js/library.js`: `searchPages()` searches `ocr_pdf:`, `ocr_bg:`, and `deep:` (`summary`, `topics`, `terms`); `docMenu()` adds `Deep Index First` / `Remove Deep Index Priority`.
    - `css/app.css` & `sw.js`: styled `.di-*`, `.tsel-cached`, `.ask-deep*`; added `'js/deepindex.js'` to `SHELL` and bumped `CACHE = 'inkleaf-vB23'`.
  - **Regression Tests (`tests/check.mjs`, commits `50c992e`, `00ca45d`, `b1bfd81`):**
    - Added tests for PT DST/rollover math, 80%/95% cap, zero circular imports & CSS parity, Library `ocr_pdf:`/`deep:` search + pinning, `startDeepIndexing()` OCR+Study Pack 0-CF 1:1 count + offline `translate`/`meaning`/editor `.tsel-cached`/Ask AI `.ask-deep`, Studio UI modal, and Drive `ai_<docId>.json` sync across devices with 0 Cloudflare calls.
- **Verification & What Still Needs Checking (before any push):**
  - `node tests/check.mjs --only=code`: **40/40 passed** (`--only=server`: **61/61 passed**; note `--quick` / `--wait` intermittently hit a Miniflare `fetch failed` in `server tests` when combined, while `--only=server` passed 61/61).
  - Preview UI verified at `http://localhost:8089/?profile=preview` (`1200x800`): **0 console errors**, Settings > Deep AI Indexing + **Deep AI Indexing Studio** rendered cleanly.
  - Full run (`node tests/check.mjs --wait` in Antigravity browser at `b1bfd81`): **297 passed, 4 failed** — ALL `code` (40/40), `library` (incl. Deep search & pinning), `writing` (incl. Deep Index OCR/Study Pack, offline lookup/Ask AI), `Settings` (incl. Studio modal), `Deep Index ai_<docId>.json syncs via Drive`, `friend's writing while owner on Drive`, and `opening` (7/7) **PASSED**; the 4 failures in that slow loaded run (`two devices` took 447s vs ~160s normal) were:
    1. `server tests -> fetch failed` (intermittent Miniflare glitch; `--only=server` passed 61/61).
    2. `no uploads while both have the same notebook open` (1 `d One lastOpened` upload leaked past `settle()` under load).
    3. `"Google Drive only": writing from just before the switch goes to Drive too` (`seeded: false` at 8s timeout under heavy CPU load).
    4. `"Google Drive only": writing reaches the other device within 10 seconds` (took `20.124s` under heavy CPU load).
- **Half-done / Not tested yet:**
  - Re-run `tests/check.cmd` in normal Chrome (unloaded PC) to get a clean all-green pass before deciding to push, plus real-device testing on Android (charging + Wi-Fi + Wake Lock + real Gemini key) and iPad (Drive `ai_<docId>.json` sync + offline lookup).
- **Exact next step:**
  1. Owner reviews local **vB23** work with Claude Code (`git log --oneline -10` / `git diff 72f7d4a..HEAD`).
  2. Run `tests/check.cmd` (with owner OK) on an idle PC to verify all 301+ checks pass cleanly.
  3. Only when owner says `"push"`, push `main` and run `tests/after-publish.cmd`.
- **What is live:** **vB22** (`72f7d4a` on GitHub Pages & Cloudflare Worker `inkleaf-sync`; **vB23 is local only, NOT pushed**).
- **What the owner must do:** Review the local vB23 changes with Claude first, then say when to run `tests/check.cmd` or push.

---

**Earlier, 2026-12-08 16:33 IST, by agy (Antigravity).** **State:** **vB22 LIVE** (pushed `72f7d4a` on the owner's "push"; `after-publish` ALL GOOD incl. GitHub Pages + Cloudflare Worker build; FULL CHECK 309/309).
- **What the owner asked:** "1. Quick fixes for small hidden bugs all , 2.1,2.4, 3. Speed & code health (behind the scenes), does flashcards are usefull? i never used them ." + "improve apps UI, show me options" -> "yes" -> "do not make it wider like this , no need to add full screen option here when it is available in topbar" -> "push".
- **Done (live at `72f7d4a`):**
  - **Guest notebook isolation (Fix 1.1):**
    - `js/sync.js`: skipped `isGuestDoc` notebooks, their pages, and guest-only assets in `annotatedPass`, `fullPass`, `exportBackup`, `autoBackup`, and `driveDaily`.
    - `js/hwsearch.js` + `js/sync.js`: added `setGuestCheck` so `indexAll` skips guest notebooks.
    - `js/library.js`: excluded `isGuestDoc` from the PDF import "append to existing notebook" list.
  - **AI usage meter accuracy (Fix 1.2):**
    - `server/worker.js`: added `recordOcr()` and moved Gemini counting inside `/ocr`, `/ai/outline`, `/ai/explain`, and `/usage-ocr` so failed/501 calls never count while `/ai/explain` and `/usage-ocr` always count accurately.
    - `js/hwsearch.js` + `js/lookup.js`: exported `reportDirectAi()` and called it on successful direct-key Gemini requests (`askAiRaw`, `ocrPhotoLines`).
  - **Large-PDF export fixes (Fix 1.3):**
    - `js/pdfappend.js`: factored `pageTransform` / `isPlainPage`, renamed colliding resource keys (`ov`/`iv`) cleanly and rewrote ink content streams (`rewriteInk`) so original `/ExtGState`, `/XObject`, `/Font` resources are never overwritten.
    - `js/export.js`: rendered `annotOverlay` onto `!plain` (rotated/resized) pages in `appendBuild`.
  - **Drive `r_` file cleanup (Fix 1.4):**
    - `js/sync.js`: added `cleanDriveRecords()` inside `driveLook()` (at most once/day, max 20 deletes/pass, only when `!viaDrive() && !bridge`) to delete stale `r_` files over 30 days old whose records are already deleted or synced on Cloudflare.
  - **Privacy & theme CSS (Fix 1.5):**
    - `privacy.html`: updated to explain `drive.file` and the visible **Inkleaf** folder.
    - `js/library.js`: replaced undefined `--surface-1` / `--text` vars with `var(--surface)` / `var(--ink)`.
  - **Ask AI on selected text & whole pages (Feature 2.1):**
    - `js/icons.js`: added `sparkle` icon.
    - `server/worker.js` + `js/lookup.js`: extended `/ai/explain` and added `askQuestion(text, question, opts)` supporting `kind: 'ask'`, custom questions, up to 12k chars, and page-snapshot image fallback.
    - `js/editor.js` + `css/app.css`: added **Ask AI** button in `.tsel-bar` (quick chips: Explain simply, Summarize, Key points, Quiz me + custom question input) and **Ask AI about this page** (`askPageAiDialog`) in both the page hold menu and **More** menu.
  - **Live cursors in shared notebooks (Feature 2.4):**
    - `server/worker.js`: stored owner `email` on WS attachment and relayed lightweight `{ live: true, type: 'cursor', ... }` messages with sender name (`who`) to the share room.
    - `js/sync.js`: added throttled `sendLiveCursor()`.
    - `js/editor.js` + `css/app.css`: added `cursorLayer` + `liveCursors` overlay showing colored dots + names when collaborators write or hover, auto-fading after 3.5 s.
  - **Speed & code health refactor (Item 3):**
    - Extracted Retro Flip Pomodoro & Clock into `js/pomodoro.js` (also persisted presets/tags in `inkleaf.tm`, initialized `TM.focusDur`, eliminated 4x/s `playBtn.innerHTML` rewrites, fixed `Math.ceil` countdown display, and cleared all timers on destroy).
    - Extracted Flashcards into `js/flashcards.js` (with `canEdit` guard).
    - `sw.js` & `js/sync.js`: added `js/pomodoro.js` & `js/flashcards.js` to `SHELL` and bumped version to `vB22` (`CACHE = 'inkleaf-vB22'`, `APP_VER = 'vB22'`).
  - **UI overhaul (all 5 options):**
    - **Theme & accent colour system (`js/util.js`, `js/app.js`, `js/sync.js`, `css/app.css`):** Added `ACCENTS` (`forest`, `ocean`, `indigo`, `coral`, `plum`), `getAppearance()`, and `applyAppearance()` (`inkleaf.theme` `'auto'|'light'|'dark'` + `inkleaf.accent`) applied on boot and editable in Settings > **Appearance**.
    - **Library cover & folder polish (`css/app.css`):** Added subtle book-spine crease & hover lift on `.cover`, folder-ear tab (`::before`) & border tint on `.cover.folder`, and accent focus glow on `.search`.
    - **Slimmer Editor toolbar & frosted-glass full-screen dock (`css/app.css`):** Slimmed `.bar.top`, refined `.tab` / `.tab.on`, added crisp active border on `.tool.on`, and gave `.ed.full > .bar.tools` frosted-glass blur (`--surface-glass`).
    - **Grouped "More" menu (`js/ui.js`, `js/editor.js`, `css/app.css`):** Extended `popMenu()` to support `{ row }` quick-action tiles (3 compact tiles across the top: *Add page*, *Export PDF*, *Ask AI* — kept `max-width: 300px`, with *Full screen* / *Leave full screen* shown only when `narrow` or in full screen) and `{ heading }` section headers (*Share & print*, *Study & history*, *Page & view*, *Writing & pencil*).
    - **Softer popups & transitions (`css/app.css`):** Added `popIn` animation, frosted glass on `.pop`, and subtle backdrop blur on `.modal::backdrop`.
  - **Tests & verification:**
    - Added checks in `tests/check.mjs` for guest cursor WebSocket relay, failed AI calls not incrementing `ocrCallsToday`, `Ask AI` on selected text + whole page + AI usage counter, `pdfappend` resource-key collision safety, grouped More menu (`menu-quick` + `menu-hd`), and Settings > **Appearance** theme/accent switching (also updated the `folderColors` test wait to poll for `.side-btn[data-sync-folder]`).
    - **Verified FULL CHECK: 309/309 passed, 0 failed (`Everything is fine: ready to publish`)** in Antigravity's built-in browser (`node tests/check.mjs --wait`).
    - Verified local UI in Antigravity browser (`http://localhost:8089/` at `1200x800`): 0 console errors; verified **Library** (folder tab + book spine), **Appearance** (Light + Ocean), and **More** menu (4 quick tiles + section headers).
- **Half-done / Not tested live yet:**
  - Real live Gemini answers in **Ask AI**, multi-device **live cursors**, and iPad/phone touch + Apple Pencil feel on **vB22** are ready for real-device testing.
- **Exact next step:**
  1. Owner reloads Inkleaf on iPad/phone (tap Reload toast when **vB22** arrives) and tries **Ask AI**, **Live cursors**, **Appearance** (Light/Dark + Accent), and the compact **More** menu.
- **What is live:** **vB22** (`72f7d4a` on GitHub Pages & Cloudflare Worker `inkleaf-sync`, `after-publish` ALL GOOD).
- **What the owner must do:** Reload Inkleaf on iPad/phone and try the new **vB22** features and UI.

---

**Earlier, 2026-12-08 10:40 IST, by agy (Antigravity).** **State:** **vB21 LIVE** (pushed `8aa2b61` on the owner's "push", after-publish ALL GOOD incl. Cloudflare build; FULL CHECK 303/303).
- **What the owner asked:** "in inkleaf , option to copy image shown in tap and hold- search-wikipidia, in can google search be shown here? , when click on translate or even when text in highlighted in blue in case of handwritten text should show the text to show what the app undwerstood by the handwritten part" + two iPad screenshots + "Antigravity's built-in browser, also remove highlight buttom from this" + "this should also able to select text from photos in pdf" + "build photo text selection first before pushing".
- **Done (committed locally, not pushed):**
  - `js/lookup.js` + `server/worker.js`:
    - Added `webSearch(text, context)` and `POST /ai/explain` `kind: 'search'` using Gemini `tools: [{ google_search: {} }]` (plain-text summary + deduplicated `https://` `groundingMetadata.groundingChunks` source links); improved `wiki()` (`(MTR)` -> `Mudumalai National Park`); added `imagePngBlob(url)` to convert Wikipedia thumbnails to PNG.
    - Added `ocrPhotoLines(b64, mimeType)` and `POST /ocr` `mode: 'photo'` using Gemini Vision to extract text lines + `[ymin, xmin, ymax, xmax]` (`0..1000`) boxes from pasted photos, scanned pages, and image/photo areas in PDFs.
  - `js/textsel.js`: factored `runWords`, added `ocrWords(box, lines)` and `imgOcr` groups (`tx` -> `hw` -> pasted `im` photos -> `pdf` / scanned background).
  - `js/editor.js` + `css/app.css`:
    - Added `.tsel-hw` ("Read as ...") inside `.tsel-bar` for `hw` selections (visible in blue highlight and in Translate / Meaning / Search).
    - Removed `Highlight` button (`tselHighlight`) from `.tsel-btns`.
    - Updated `tselAnswer('search')` with `Google` / `Wikipedia` mode pills (pinned header/footer while `.tsel-ans-body` scrolls), clickable `.tsel-src` links, and Wikipedia `Copy` + `Copy image` button.
    - Added on-demand photo/scan OCR in `textAt` + `holdAt` (`holdGen` stale-hold guard, `ocrMem` + IndexedDB `db.getMeta`/`setMeta` cache under `ocr_im:`, `ocr_bg:`, `ocr_pdf:`, and `pdfPatchHasContent` blank-margin guard on text PDFs so holding blank white margin still opens the page menu instantly).
  - `sw.js` & `js/sync.js`: bumped to `vB21` (`CACHE = 'inkleaf-vB21'`, `APP_VER = 'vB21'`).
  - `tests/lib.mjs` + `tests/check.mjs` + `AGENTS.md`: added `--wait` mode (`CHECK_URL=...`) for Antigravity's built-in `/browser`, fixed `library` sidebar collapse wait (`until(...)`), and added `writing` + `server` checks for photo OCR (`im` photo + image-only PDF page + caching) and `vB21` features.
  - **Verified FULL CHECK: 303/303 passed, 0 failed (`Everything is fine: ready to publish`)** inside Antigravity's built-in browser (`node tests/check.mjs --wait`).
- **Half-done / Not run yet:**
  - Real Gemini `google_search` grounding and real Gemini Vision photo OCR on live iPad/phone NOT tested live yet (requires pushing `vB21` to GitHub Pages + Cloudflare Worker).
- **Exact next step:**
  1. Owner reloads Inkleaf on iPad/phone (tap Reload toast when vB21 arrives) and tries photo text selection, handwriting **Read as**, **Google Search**, and **Copy image** for real.
- **What is live:** **vB21** (`8aa2b61` on GitHub Pages & Cloudflare Worker `inkleaf-sync`, `after-publish` ALL GOOD).
- **What the owner must do:** Reload Inkleaf on iPad/phone and try the new vB21 features with real notes and PDFs.

---

**Earlier, 2026-12-06 ~19:55 IST, by Claude Code.** **State:** **vB20 LIVE** (pushed ffc7b37 on the owner's "push", after-publish ALL GOOD incl. Cloudflare build; FULL CHECK 301/301).
Next: the owner tries Translate/Meaning/Search in the box on the iPad and phone (real Gemini answers not yet seen).
Owner's words: "when we tap and hold any text, cant we open translate, meaning, search in the same box?" -> chose
"build C, hindi default" (C = free services first, Gemini where they cannot help).
- js/lookup.js: `translate` (translate.googleapis.com client=gtx, unofficial, -> Gemini), `meaning` (dictionaryapi.dev
  for one word -> Gemini), `wiki` (Wikipedia search + REST summary), `askAi` (device key `inkleaf.geminiKey` else server
  POST /ai/explain). All CORS * (checked 2026-12-06). Every request through `countedFetch`.
- editor: tselBar = `.tsel-btns` + `.tsel-ans`; `tselAnswer(kind)`; `prefs.tlang` (default 'hi'). Remote text only
  ever as text (never html).
- Not done: the server's Gemini use is not counted in the AI usage meter (outline isn't either).

**Earlier, 2026-12-06 ~19:30 IST, by Claude Code.** **State:** **vB19 LIVE** (pushed fa2f938 on the owner's "push", after-publish ALL GOOD; FULL CHECK 298/298).
Next: the owner tries the photo size window and hold-to-select on the iPad and phone.
Owner's words: "sticky note option a" (= take photos in sticky notes away completely) and "for photos in PDF, show
original size in KB or MB and ... a slider so that we can change the resolution of photo in real time and see the photo
... and also show the new size ... after saving the photo original photo got deleted after current session ... but options
to move, resize and other options should still available".
- Photo size: editor `photoSizer` (modal `.ps`: preview img of the real encoded result, tap = real pixels, Original
  KB/MB + px, New size, slider 320 px..original longest side, chips Small 800/Medium 1600 (default)/Large 2400/Original;
  JPEG 0.85, a see-through PNG stays PNG; Original of a JPEG/PNG = the file untouched), `pastePhoto` (all paste paths via
  `insertImageBlob` + Insert > image `onImageFile`; layout by the ORIGINAL's size, so a small resolution does not make the
  picture smaller on the page), `resizePhoto` (sel bar "Photo size" button). Originals: module-level `photoOriginals`
  Map (memory only, gone when the app closes; never saved/synced). The old asset stays in the database (undo needs it).
- Sticky notes: UI/drawing/export of `ph` removed (render.js `noteH` text only; `notePhotos` kept only for the move-out).
  Editor mount: notes with `ph` -> note without ph (m+1) + `im` items id `<note>-ph<i>` (deterministic). File lists in
  db/sync/worker still know `ph` on purpose (pages not yet converted keep their photo files).

**Earlier, 2026-12-06 ~19:00 IST, by Claude Code.** **State:** **vB18 LIVE** (pushed 4ffe7dc on the owner's "push", after-publish ALL GOOD; FULL CHECK 296/296).
Next: the owner tries hold-to-select on the iPad and phone.
Owner's words: (1) "when go to highlights then it stuggle to open ... switch between order marked and page order then it
hangs"; (2) "in recent notes for example in journal is showing page which i already deleted"; (3) "tap and hold on any
text or handwritten, it should select that text ... with 2 pins ... copy, translate" -> owner chose "build own pins and menu".
- Highlights view: opens at once (PDF text for Copy the text read after), pictures via IntersectionObserver only near the
  screen, sort switch reorders the same cards; pageshots.js `hlShot(pg, items, mask, alive)` is a job list: jobs of the
  page already drawn go first, `alive()` false = skipped. (Cause: one 3.5x page render cached; Order marked hops pages;
  each switch re-queued every picture behind the old ones.) Not changed: `highlightCards` (export/Highlights notebook).
- Jump Back In / library picture: `freshThumb()` also on visibilitychange hidden (was only on closing the notebook).
  NOT confirmed with the owner that the picture was what showed the deleted page (asked; no answer yet).
- Hold to select: js/textsel.js (`pageGroups` = PDF text words, typed boxes, handwriting-search words; `wordAt`,
  `nearestWord`, `lineRuns`, `selText`); editor `holdAt` (the 550 ms hold: a word under it -> selection, else the old page
  menu; also in read-only), `tsel`/`tsDrag`, pins `.tsel-pin`, bar `.tsel-bar` (Copy, Translate = Google Translate,
  Meaning/Look up = Google, Highlight = real hl strokes with undo, Read aloud, Share, Select all), Ctrl+C / Esc.
  Handwriting is only selectable once handwriting search has read the page. Not tried on a real iPad/phone yet.

**Earlier, 2026-12-06 ~14:15 IST, by Claude Code.** **State:** **vB16 LIVE** (pushed 9df567b on the owner's "ok", after-publish ALL GOOD). vB15 (9488875) + vB16 (6f40cc1), FULL CHECK
291/291. Next: the owner and a friend try friends' writing for real (friends need vB15+ too).
**vB17 LIVE** (d414163, check 291/291, after-publish ALL GOOD): owner on phone/iPad: hold-and-Paste
in a sticky note did not take a photo (a textarea takes text only, so the phone offers no Paste for a picture). "Paste photo"
is now an editable spot `.np-paste` (contenteditable, inputmode none, typing blocked): tap = clipboard.read, hold = the
phone's own Paste (paste event files/items, or an <img> it inserted, fetched). Check extended (writing part). Next:
the owner tries Paste photo on the phone and iPad.

## vB15 (owner chose: friends' writing saved on the server; Remove from Shared sticks; Claude builds it)
- Server `PUT /live/:share/blob/p/:id` (canWrite, signed in, existing page of the notebook, no new files, base/409);
  guest blob `a` needs `?page=` of a page that uses it (+ `X-Info` mime/name, `X-Seq`); `/live/doc` reads all pieces of
  the notebook record and never scans page rows (34 rows, was 3,004 with `size >= 0` in the SQL); `inbox_hidden` +
  `POST /shared-with-me/hide`.
- sync.js: `pushGuest` (seen.m[pageId] = modified when last in step; permission from seen.canWrite, NOT doc.canWrite:
  an open editor saves an older doc copy), `guestTookIn` (owner's live strokes not sent back), fetchLiveDoc merges unsent
  writing, `pullSharedCf` (owner on Drive route, once a minute, own `sharedCursor`), `hideShared`, `savedDocs` in pushNow,
  editor: erase never earlier than the stroke (same-ms zombie).
- NOT done from agy's list (still open): guest docs in backups/annotated PDFs/hwsearch, readOnly bypasses, card page ids
  on copies, spellcheck/timer/memory items (vB16 plan of agy), privacy.html drive.file.
- `vendor/hw/` (old on-device handwriting model, unused since handwriting search moved to Gemini) and `_test/`
  (its test files + gn.goodnotes = the Law of Crimes notes PDF opened in GoodNotes, little or no writing) DELETED on the
  owner's word (2026-12-06). They were laptop-only (in .git/info/exclude).

## vB16 (owner, 2026-12-06: photos in sticky notes "useful where no space to add any details"; highlighter "keep making
dark every time i highlight same part"; "make original in scan as default"; web search: owner said "Not now")
- Notes: `ph: [{a, r}]`, render.js `notePhotos`/`noteH`; editor `notePhotoStart`/`addNotePhotos` (Add photo, Paste photo,
  paste into the note text, x to remove); every page-files list knows note photos (db, sync x4, worker pageFiles, export).
- Highlighter: render.js `drawHighlights` (scratch canvas per colour, emptied after), editor repaints ink after a
  highlighter stroke, export one path per colour+width. While drawing, the live stroke can still look darker for a moment.
- Scan: `let look = 'color'`.

---

**Earlier, 2026-12-06 13:08 IST, by agy (Antigravity).**
**State:** **vB14 LIVE** (`ad3a523`; `after-publish.mjs` ALL GOOD; `tests/check.mjs --quick` 79/79 passed; `/meter` OK). Local `main` has only doc commits ahead of `origin/main`; zero code files changed in this pass.
**What the owner asked:**
- "check inkleaf", then `/browser` (opened live site in Chrome, 0 console errors), then selected **"Deeply inspect Inkleaf for bugs or improvements and make a plan first"**, then **"just save this to handoff"**.

## Done (Read-only Deep Audit & Verified 2-Phase Plan; NO code edited)
- Verified `node tests/check.mjs --quick` (79/79), `node tests/rows.mjs --why`, `node tests/after-publish.mjs`, live `/meter`, and static icon/dictionary/collision checks.
- **Phase 1 (`vB15` — Security, Data Integrity & Sync, verified in source):**
  1. **Guest sharing & asset isolation (`server/worker.js`, `js/sync.js`, `js/library.js`, `js/hwsearch.js`):**
     - `worker.js:803-824` (`GET /live/:shareId/blob/a/:id`): checks `d` and `p`, **no membership check for `k === 'a'`** (any valid share holder can read any owner asset) and omits asset `info` (`mime`/`name`), so `sync.js:2501` saves `'application/octet-stream'`.
     - `worker.js:788-792`: empty `pageIds` in `GET /live/:shareId/doc` scans all `recs` page rows.
     - `worker.js:848, 873`: `POST /share/:docId` preserves `shares.canWrite` locally but writes request's `canWrite` (`false` from `shareFolder`) to `inbox_shares`.
     - `worker.js:1395-1398` + `editor.js:7622-7626` + `sync.js:2506`: `canWrite` guest WS deltas are broadcast-only and lost if owner doesn't have the doc open.
     - `sync.js:1808, 1828`: `fullPass` loops all `db.keys('assets')` including guest-only assets & deleted tombstones; `annotatedPass` (`573`), `exportBackup` (`2211`), `autoBackup` (`3990`), `driveDaily` (`4040`), `promptImportPdf` (`library.js:196`), and `indexAll` (`hwsearch.js:877`) don't skip `isGuestDoc(d)`.
     - `library.js:1109-1122` ("Save a personal copy"): `duplicateDoc(fresh)` triggers `db-write` before `liveShare`/`canWrite`/`shared` are deleted. `notebookFile` (`sync.js:2237`) keeps `liveShare, canWrite, shared, journal`; `restoreCopy` (`4057`) keeps stale `p.hw` and doesn't strip share markers.
  2. **Large-PDF export (`>= 40 MB`) collisions & annotations (`js/pdfappend.js:232-238, 250`, `js/export.js:93, 182`):**
     - Reproduced with `vendor/pdf-lib.min.js`: `mm.set(a, c)` overwrites original `/ExtGState` (`GS-9742682568`) & `/XObject` (`Image-...`) keys when two `pdf-lib` docs collide; `!plain` (rotated/cropped) pages drop `Annots` and skip `annotOverlay`.
  3. **Zombie strokes & sync gaps (`js/editor.js`, `js/sync.js`, `js/hwsearch.js`):**
     - `editor.js:1139` (`addItems`) uses `Date.now() + 1` while `removeItems` (`1129`) / `eraseAt` (`2405`) use `Date.now()`: same-ms undo/restore + erase leaves `dels[id] < it.m`, resurrecting deleted strokes in `mergePage` (`sync.js:1377`).
     - `sync.js:2033-2047` (`pushNow`): when `openDocs.size > 0`, skips non-open dirty docs/pages yet advances `pushedSeq`. `pushDoc` (`1855-1857`) ignores `!dst['a_' + id]` on Drive/bridge. `fullPass` (`1807-1824`) skips `assetDels` on Drive and clears `assetDels` blindly (`[]`) on Cloudflare.
     - `hwsearch.js:633-637` (`saveHw`): writes `fresh` non-silently (self-loops `db-write`), doesn't bump `modified` so `hw` never syncs (`sync.js:996`), and `mergePage` (`1379`) / `absorbPage` (`editor.js:1337`) drop `hw`.
     - `editor.js:6781` (`pickedToNotebook`): updates `dest` in IDB without notifying an open split-screen sibling pane.
  4. **`readOnly`/`guestLocked` bypasses, sorting & cards (`js/editor.js`, `js/library.js`, `js/app.js`, `js/db.js`):**
     - Unchecked mutations in `readOnly`/`guestLocked`: pull-to-add (`editor.js:1780`), hotkeys (`7338-7352` Ctrl+Z/Y/X, Del/Backspace), rename (`77-80`), bookmark (`83`), Add page (`101, 7222`), spell fix (`1072`), restore version (`1284`), margins (`6448`), template/delete (`7252, 7327`), flashcard edits (`5964`); `updateIndicator` (`1114-1120`), open (`7630`), close (`7572`) call `touchDoc` on readOnly/guest and can race `docDirty`.
     - `library.js`: `"Last edited"` uses `d.modified` (`434, 449, 1470, 1487, 1573, 1577`) instead of `editedAt(d)`; `"Last opened"` (`1574`) & `chooseNotebook` (`343`) pass `b.id` string to `openedAt()`, ignoring synced `doc.lastOpened`; `app.js:62-68` & `editor.js:42-44` ignore newer synced `doc.lastPage`.
     - `db.js:348` (`duplicateDoc`), `editor.js:5735` (`verCopy`), `sync.js:4057` (`restoreCopy`) don't remap `cards[i].p` to new page IDs (`duplicateDoc` also keeps `journal`).
- **Phase 2 (`vB16` — Spellcheck, Timer, Memory, AI & Cleanup):**
  5. **Spellcheck (`spellcheck.js:189`, `editor.js:944-956, 1086-1089, 1478`):** `ladies'`/`buses'`/`classes'` fail `pieceOk` (`slice(0, -2)` instead of `-1`); `applySpellCorrection` strips punctuation from `mark.word`; `updateSpellMarks` skips `hw.pm === page.modified`; pointer-capture leak when `textEd || boxEd` is active and pan/tap fires under popover.
  6. **Timer, updates, outlines & CSS (`editor.js`, `editor-consts.js`, `sync.js`, `app.js`, `library.js`, `css/app.css`):** missing `TM.focusDur` (`editor.js:5249` loads `TM.dur`); `5527` rewrites `playBtn.innerHTML` 4x/s; `5516` `Math.round` skew; `5478` timeouts not cleared on `destroy()`; presets/tags not persisted; `sync.js:3922` reloads before `reg.update()` finishes; `app.js:238` `if (!hadCopy)` hides toast; `editor.js:4846` `fillOutlines` lacks staleness token; `library.js:208, 212, 254` & `app.css:482-483` use undefined CSS vars (`--surface-1`, `--text`, `--surface-hover`, `--line-bright`); `library.js:500` omits `pg` in `pageIndex(pg.id)`; `library.js:1734` merges shared folders by raw `folderName` across different owners.
  7. **iPad memory & AI (`render.js`, `pageshots.js`, `export.js`, `editor.js`, `pdfrender.js`, `pdftools.js`, `goodnotes.js`, `hwsearch.js`, `worker.js`):** unrevoked ObjectURLs (`render.js:709-715`) & unbounded `imgs`/`docs`/`regionCache`/`pdftools` caches; unzeroed temp canvases (`export.js:131, 248, 269, 279`, `editor.js:2957, 4256, 4665, 5786, 5836, 5892, 6048, 6078, 6299, 6303, 7568`); missing `page.cleanup()` (`pdftools.js`, `goodnotes.js`); `hwsearch.js:315-380` mutates `sessionActiveModel` on direct fail & steps down on empty `[]` (note: `pdftools.js:228` DOES use `countedFetch` + line `253` `call()`, just lacks `serviceOk('hw')` & direct fallback); `hwsearch.js:820` polls while hidden; `worker.js:508, 1122` counts failed/501 `/ocr` & `/ai/outline` calls and ignores selected model.
  8. **Cleanup (`privacy.html`, `vendor/hw/`, `_test/`):** `privacy.html` still omits `drive.file`; `vendor/hw/` (~86.3 MB) & `_test/gn.goodnotes` (8.81 MB) are completely unreferenced.

## Half-done / Not run yet
- Baseline & post-fix full Chrome suite `tests/check.cmd` (`library`, `writing`, `devices`, `opening`) was NOT run yet (waiting for owner OK to take over Chrome tab ~2 min).
- Implementation plan saved in agy artifacts (`implementation_plan.md`); waiting for owner answers & approval before editing code.

## Exact next step
1. Get owner answers on the 4 open questions below, then ask OK to run baseline `tests/check.cmd`.
2. Implement **Phase 1 (`vB15`)** fixes + regression tests in `tests/check.mjs`, run `tests/check.cmd`, push on approval, and run `tests/after-publish.cmd`.
3. Implement **Phase 2 (`vB16`)** fixes + cleanup + tests, verify, and publish.

## What is live
- **vB14 (`ad3a523`)** on GitHub Pages and Cloudflare Worker `inkleaf-sync` (checked 2026-12-06: `ALL GOOD`).

## Owner's answers (2026-12-06, to Claude Code)
- Q2: **a) save friends' writing on the sync server**, so it reaches the owner even when the owner's devices are off
  (owner chose this; Claude Code checked: today `worker.js` webSocketMessage only broadcasts guest `live` deltas, nothing is stored).
- Claude Code spot-checked 6 audit items in the code: guest writes not stored (real, high), pushNow with open docs marks
  closed docs' changes sent (real-ish, a later full pass likely sends them), asset blob without membership check (real, low:
  needs the hidden asset id), empty pageIds scans all page rows (real, rows-read cost), same-ms erase zombie (real, very
  rare), vendor/hw (87 MB) + _test/gn.goodnotes (8.9 MB) unreferenced (real). The other items were not checked.
- Q1, Q3, Q4 and who builds vB15: not answered yet (Claude suggested yes to the check, removal should stick, delete the files).

## What the owner must do
Answer these 4 questions before Phase 1 starts:
1. May I run `tests/check.cmd` (~2 min in your Chrome tab) before & after the fixes?
2. Should `canWrite` friends' edits be saved to your sync server (`PUT /live/:shareId/page/:pid`), or stay live-only while you are online?
3. Should **"Remove from Shared"** persist across syncs instead of coming back on next fetch?
4. May I delete the unused ~95.1 MB files in `vendor/hw/` and `_test/gn.goodnotes`?

---

## Earlier: vB14 (2026-12-06, LIVE at ad3a523)
**Written:** 2026-12-06, by Claude Code. **State:** **vB14 LIVE** (ad3a523, check 273/273, after-publish ALL GOOD).

## vB14 (2026-12-06): pop-ups covering the whole page
- Owner's phone screenshot + "popup cover whole page": a friend's notebook showed "Loading pages 100 of 421" as a huge
  dark oval over the page. Cause: the .live-pill got the class `busy`, which is also the full-screen wait cover
  (`.busy` in app.css, position fixed, inset 0). Same mistake in Settings: usage bar fill `.usage-fill.busy` (full-screen
  colour) and the health dot `.dot.busy`. Now `lp-busy/lp-live/lp-off/lp-tap`, `u-wait`, `.dot.wait`.
- Checks: "busy class" (code part: only ui.js busy() may use the class "busy") and the pill measured in all 3 states
  (devices part). Next: owner taps Reload on the phone and opens the friend's notebook again.

## Before: vB13 (2026-12-05) **vB13 LIVE** (5a200a8, pushed on the owner's "push"; after-publish ALL GOOD). vB13 = (46d4ebd corners,
751854c sharing, dfe40ab friend opens from saved copy). FULL CHECK 271/271 "ready to publish" (owner said yes; 2 fails in the first run fixed: offline pill overwritten by
"Live", sharing-ended copy saved back by the editor closing). Then only wording changed (quick 78/78). Pictures of the
Share window and friend view taken in a hidden Chrome with made-up friends, shown to the owner. Next: the owner and a friend try it for real
(share with several people; the friend opens the notebook twice: second time at once). Member e-mails show in the
owner's Settings once each member has opened vB13.

## vB13 friend opens a shared notebook from the saved copy (2026-12-05, local, dfe40ab)
- Owner: "when my friend open shared notebook then i think it everytime load it fresh and shows connecting to live
  notebook"; Claude proposed opening from the saved copy + fetching only changes; owner: "yes".
- sync.js: liveLocal / dropLiveCopy / fetchLiveDoc(shareId, {onProgress, onFirst}) with meta live_<shareId> = {docId,
  canWrite, d, p:{pageId: s}}; changed records emit remote-record {guest:true} (hwsearch ignores guest); a removed page
  is marked deleted; errors carry .gone (forbidden / invalid-share) and .missing (doc-missing). Guest socket reconnects
  (2 s .. 30 s) and emits live-guest {state, again}.
- app.js openLiveRoute: saved copy -> editor at once + refresh in background; first open -> progress screen until 3
  pages, then the editor; .live-pill status line (css/app.css). Old guests (no meta yet) get the first-open path once.
- Checks (devices part, browser only, NOT run yet): reopen fetches 0 pages, 1 changed page = 1 fetch, offline shows the
  saved copy, sharing stopped -> "Sharing ended" + copy removed.

## vB13 sharing (2026-12-05, local, 751854c)
- Owner: "when i share notebook, then i can only send it to one person at a time by tapping on email address": emailPicker
  in sync.js now keeps a list (tap = add/take off, typed emails with commas, Add button); after sharing, a name chip adds
  or removes that person (was: replaced everyone), plus an "Add people by email" box. Folder share adds people to each
  notebook's list (GET /shares once) instead of replacing it. The server always took a comma list.
- Owner: "even notebook is not opens in app to whome it is being shared even after 1 hour". Found: on the Drive route
  startLiveShare pushed the notebook BEFORE the share existed (isSharedDoc false -> Drive only), so Cloudflare never got
  it; friends read only Cloudflare (/live) -> "still syncing" for good; files on the Drive route went to Drive only.
  Fix: sendSharedToCf(docId) puts pages, notebook and files (< BIG) on Cloudflare after sharing, after a permission
  change, and in every Drive-route fullPass for shared notebooks (heals ones shared before). NOT confirmed which route
  the owner's device was on, nor what the friend saw: ask.
- Owner: "in settings show other members name to me only": usage report now carries the e-mail; /usage/summary names=1
  only for the owner -> labels are e-mails; others still see "Other user". Names appear once each member has used the
  new server (their usage report brings the e-mail).
- Checks added: two people on one notebook + taking one off (server), names to owner only (server), shared while on
  Drive reaches Cloudflare whole + two people (devices part, browser only: not run yet).

## vB13 (2026-12-05, local): corners found more accurately
- Owner: "can you improve edge seletion more acuratelly ?" (Android: Inkleaf not in the share menu yet = the installed
  app keeps the old share list until Chrome rebuilds it, about daily; reinstall with Chrome > Install app is faster.)
- New js/edges.js (pure, no browser): rough outlines on a 320 px copy from 3 masks (bright at Otsu, brighter, and the area
  closed in by edges), middle area preferred; then each side fitted as a straight line to the sharpest brightness step
  (48 points a side, step judged 5 px each side so ruled lines/writing are not taken, robust refit), corners where the
  lines meet, done twice; the outline with the sharpest weakest side wins. scan.js detectPaperCorners feeds it a grey
  copy about 1000 px wide.
- tests/paper-photos.mjs: 15 made-up photos with known corners (tilted, perspective, light/white desk, shadow, folded
  corner, bright wall, blur+noise, ruled paper, finger over the edge, vignette, 45 degrees, near the frame). Old way:
  4-8 px off (77 px on the folded corner); new: 0.7-0.8 px on all. Check "paper corners" in the code part.

**Owner's words:** multi-photo scan (see below); corners "can be done by app and i can adjust it"; "AGY is doing it first,
then you improve it".

## Claude's improvements on top of agy's vB12 (d18e0de)
- iPad memory: the scan dialog kept every photo decoded at once (20 phone photos ~ 1 GB). Now each item keeps only its
  object URL; `opened()` decodes when needed (detect, rotate, straighten) and `lighten()` lets it go.
- Corner finding on a 320 px copy (was 180), and the bright area in the MIDDLE of the photo wins over a bigger bright
  wall/window (`sizeOf`, centre vote), if it is at least 12% of the photo.
- "Whole photo" button (screenshots, already cropped pictures). "Add to existing" lists last-edited notebooks first.
- New check: corners within 2% on a tilted paper and next to a bigger bright wall (both passed).
- Not seen on real devices yet: the dialog on the iPad (corner dragging with the finger/Pencil), Android share of many photos.

## agy's vB12 (c2200dd), as agy wrote it
- `js/scan.js`: Added `isImageFile`, `loadScanBitmap`, `detectPaperCorners` (Otsu luminance + 3x3 closing + largest component + 8-angle quad corner extraction), A4 alignment (`fit` / `fill`, auto portrait/landscape `595x842` / `842x595`) in `straightenScan`, canvas zeroing (`sc`, `out`, `a4`), and `promptScanPhotos` multi-photo review modal (page tabs, corner drag, Rotate 90°, Auto corners, Move left/right, Remove, Look, A4 alignment, New notebook / Add to existing notebook).
- `css/app.css`: Added `.scan-strip`, `.scan-tab`, `.scan-bar`, `.scan-dest`, `.scan-dest-sec`.
- `js/library.js`: Added `scanMultiInp`, **Scan photos** in `+ New` menu and empty-library actions, and multi-image drag-and-drop onto the library.
- `js/editor.js`: Added `scanMultiInp`, **Scan photos** in `Insert` menu, and unified `onScanFile` / `onScanMultiFiles` through `promptScanPhotos` (`mode: 'editor'`).
- `manifest.webmanifest`, `sw.js`, `js/app.js`: Updated `share_target` & `file_handlers` for image files, updated `sw.js` Web Share Target POST handler to keep all shared files (`shared_manifest` + `shared_file_N`), and updated `app.js` `shared=1` + `launchQueue` to route images to `promptScanPhotos`.
- `sw.js` & `js/sync.js`: Raised version to **vB12** (`CACHE = 'inkleaf-vB12'`, `APP_VER = 'vB12'`).
- `tests/check.mjs`: Added 3 checks in `library` for `detectPaperCorners` + A4 `fit`/`fill`, `promptScanPhotos` creating one multi-page portrait+landscape A4 notebook, and multi-photo Share Target (`?shared=1`).
- Verified `node tests/check.mjs --quick` after final edit: **73 passed, 0 failed**.

## agy's open points (before the full check; the check has now passed)
- **Full Chrome test (`tests/check.cmd`) has NOT run yet** (waiting for owner OK to take over their Chrome tab for ~2 minutes). Browser subagent verified Library loads at `1200x860` with 0 console errors and `+ New` / empty state showed the scan button, but could not upload sample JPEGs because `evaluate_script` is denied and `upload_file` failed its Windows workspace-root path check.
- Real Android Gallery **Share -> Inkleaf** with multiple photos not tested on phone yet (only testable after live push; iPad PWA cannot receive photos from the OS Share sheet, so iPad uses **Scan photos** inside Inkleaf).
- `walkthrough.md` not created yet (create after `tests/check.cmd` passes).

## Exact next step
1. Ask the owner to run `tests/check.cmd` in their Chrome tab (~2 minutes) and verify all checks (including the 3 new scan checks) pass.
2. Push `main` once `tests/check.cmd` says "ready to publish", then run `tests/after-publish.cmd`.
3. Ask the owner to test **Scan photos** inside Inkleaf (iPad/laptop) and **Share -> Inkleaf** from Android Gallery.

## What is live
- **vB11 (`612679d`)** on GitHub Pages and Cloudflare Worker `inkleaf-sync` (unchanged by this session).

## What the owner must do
- Say yes to running `tests/check.cmd` (or run it) before pushing `vB12`.

---

## Earlier: vB11 (2026-12-03, LIVE at 612679d)
- Owner: "reduce version number by 100, v111 can be written as vB11, v200 can be as C00": hundreds as a letter
  (A=0, B=1, C=2). APP_VER 'vB11', CACHE 'inkleaf-vB11'; check.mjs reads `v[A-Z]?d+`. Rule in AGENTS.md.
- Owner asked how sync works when one device's choice differs. Found: a Real-time device (Cloudflare) and an Auto device
  on Drive (>= 50%) did not see each other's writing until the next day (Real time only looked at Drive every 5 min,
  the Drive device never read Cloudflare). Owner: "yes" to the fix: `bridge` in sync.js (see AGENTS.md).
- Owner asked what happens at 0 left: own sync -> Drive; weak point = Drive passes come from Cloudflare (/drive-pass),
  so with requests used up Drive sync stops within the hour. Owner: "yes add that": one tap, pass straight from Google
  (GIS token client, same account only), status "Tap for Drive" (`drivetap`). Also found: Cloudflare blocking answers
  with an unreadable page (looked like "offline", a Real-time device never went to Drive); now "Google answers" ->
  Cloudflare out for 5 min.
- Checks added (8): mixed choices both ways, Settings text, Cloudflare down on one device, Cloudflare has all after,
  tap asked, tap works, other account refused, Real time while Cloudflare blocks.
- Flaky once: "Cloudflare not answering on one device" failed in 2 of 4 full runs (1st: the check waited for any recent
  Drive change, fixed; 2nd: probably B's writing reached Drive after the 8 s wait). The check now looks again until
  found (12 s) and reports `inDrive` and `_bridgeInfo` if it fails. If it fails again, read those first.
- Not tried for real: the Google window on iPad/phone (popup must open at once after the tap; gsi script is loaded
  when the tap is first needed), Cloudflare's real blocking page.

## v110, second part (2026-12-03): agy reviewed d75da61; each point checked against the code
- Friend's notebook opened by link showed in the owner's own Library (liveDocs did not filter it): now hidden
  (`isGuestDoc` in sync.js; it stays in the Shared tab).
- Found while checking: the owner opening their OWN live link wrote liveShare onto their own notebook, so v110 would
  never send it again from that device (and the page copies overwrote unsent writing). A share id is
  "<owner sub>_<secret>": own link -> fetchLiveDoc keeps the local copy, app.js opens #/d/<id>. isGuestDoc = liveShare
  of ANOTHER account (old own markers from before are therefore harmless).
- Signing in again on the Drive route kept the old sealed Drive pass (another account's, if the account changed): now
  the seal is dropped for a different account, and the next pass is asked from /google-token first (`sealCheck`).
  No check (Google sign-in cannot run in the check).
- Handwriting search paused at 80% stepped down through all 9 AI models (syncOcr returned null): now `{stop}` for
  pause / limit / no internet / 401 and the waterfall stops instead.
- Not done (minor, need the iPad to see): timer in split screen, scan/export canvases not zeroed.

## v110 (2026-12-03): fixes from a code review the owner pasted (another agent's, no files changed by it)
Every claim was checked against the code first. Real and fixed:
- "Save a personal copy" copied only the title: now duplicateDoc (pages too). A friend's notebook opened by link
  (doc.liveShare) was uploaded into the owner's account by fullPass/pushDoc: now skipped.
- "Apple Pencil only": a resting palm scrolled and a 2nd touch cancelled the stroke: now ignored like normal mode.
- Drive: a read failure (network / 5xx / 401) marked the file seen for good, and drivePutRecord overwrote unmerged:
  now held for next round / thrown (`netErr`). Drive 401 errors now carry status.
- syncFailCount reset by every successful pull, so 3 failed pushes never switched to Drive: now reset by a successful
  run (or a pull with nothing unsent). pushNow takes savedPages when it RUNS (a push queued behind a failed one checks all).
- Undo/Redo with a text box open: commitText first (Redo was wiped).
- Spell marks: overlay is a sibling of .vp, so a press on a mark never reached the page: marks forward pointerdown to
  onDown; finger tap/click (not the Pencil) opens suggestions. Typed fix made a new item (render.js lineCache is per
  object, old text stayed). Marks placed with render.js `textWordBoxes` (was "40 letters a line").
- CSS: phone drawer when collapsed on desktop; list view pin/check circle clipped (now absolute on the cover).
- "nullnull" under Sync speed (my v109 bug) + share box: `setKids` drops nulls.
- Server: guest live sockets closed on stop sharing / when a friend is removed (attachment keeps `email`); library badge
  and cachedMyShares updated at once; stopping a folder share includes subfolders.
- Erasing streamed live; copied page/notebook drops `hw`; restore from Bin into a trashed folder -> top level;
  shared .inkleaf/.goodnotes go by name (sw no longer defaults the type to PDF); timer Skip uses TM.focusDur/breakDur.
Wrong in the review (not changed): deleted pages "coming back" (loadPages filters them), "page 1 overwritten"
(lastPage is 1-based), images missing from Drive (all assets get a Drive copy once linked).
Not done: timer split-screen toggle / overlap (not confirmed by reading; look on the iPad), scan.js canvases not zeroed.
No check for the failure counter (backoff makes it take > 2 min).

## Meter fix (2026-12-03, after v109)
- Owner pasted Settings showing all three limits "not known". Live `GET /meter` answered 500 "This promise was
  created by a request that has since ended": the 5-minute memo stored the in-progress PROMISE; when the request that
  made it ended early, every other /meter in that isolate failed. Now only finished answers are shared. Bug since v102.
  Miniflare does not enforce this rule, so no local check can reproduce it (tried an aborted request: passes on old code).
- While the meter was "not known", Auto stayed on Real time (no early switch to Drive); a 429 still switched at once.

## v109 (2026-12-03): 4 sync choices, Drive in seconds, per-limit rule, check pictures
- Owner: "the average time taken in sync though google is 5-6 seconds but our setting now limit it to 1 minutes?" ->
  Drive route now sends 2 s after a save (max 10 s) and pulls every 5 s while on screen. Then: "we dont need 1 minute
  option ... make only 4 options 1 auto 2 real time 3 google drive only and 4 off". Auto: Drive from 50% of ANY limit.
- Owner: "we have 3 types of limit in cloudflare ... only stop or sync that kind of service which is provided by that
  limit", then "keep it 80 instead of 90, we also have other app working on same cloudflare limit". See AGENTS.md
  (NEEDS in sync.js). Own sync needs all three limits, so it cannot be split (send and receive must go one way).
  Claude's suggestions the owner said yes to: shared notebooks keep going to Cloudflare on the Drive route (friends read
  them there; live socket open only while such a notebook is open); handwriting search runs until refused.
- Server: 429 answers name the limit (`limit`); failed bookkeeping writes no longer fail reads.
- Check tab pictures (owner: "can i click on left sidebar and see the screenshot", "save only last 3 test only then
  delete automatically"): tests/pictures.js freezes the page at every check (HTML + WebP of canvases); click a check
  line; saved in tests/shots/<date>/index.html (git-ignored), last 3 runs kept. Unchanged canvases are reused.
- Not tested for real: Cloudflare actually refusing per limit (pretend meter only), the real Google Drive route, a
  friend seeing live strokes while the owner's own sync uses Drive. Old `r_` files in Drive are not cleaned up.
- `.wrangler/` (Miniflare's local data) is now git-ignored.

## v108 (2026-12-03): "Google Drive only" sync speed
- Owner: "i forgot to tell to add option to use google sync only with these", "place this before off".
- Fifth choice (before Off). Always the Drive route; stays until changed (uses no Cloudflare limit). Holds for ALL the
  person's devices: kept in Drive as speed.json ({driveOnly, at}); each device reads it every 5 min (driveLook, was 15)
  and follows a newer one with a message. Going over to Drive (any reason) a device also sends what it changed in the
  15 min before (driveSince/SEED), since another device may already have stopped reading Cloudflare.
- Checks added (5): kept in Drive, writing from before the switch sent, another device follows, writing reaches it,
  leaving brings the others back to Auto.
- Owner asked whether the check tab's left list can show a picture of each moment: not possible yet (it is text only).

## v107 (2026-12-03): sync speed + Google Drive as the backup sync route
- Owner asked for the two agreed ideas (Drive as backup route, live-sharing switch). On the switch the owner said the
  aim is saving the usage limit: options "1 minute interval", "turn off all sync", "real time" (default); at the 50%
  message switch to 1 minute automatically, at 80% turn off completely, "although we should have option to turn it on
  forcefully". Claude suggested Drive instead of "off" at 80% (joins both ideas); owner: "yes".
- Built: Settings > Live sync > **Sync speed** (Auto / Real time / Every minute / Off), see AGENTS.md. Every minute =
  saves go out a minute after the first unsent one, other devices pull at most once a minute, no single live strokes.
  Drive route: no Cloudflare calls at all (no socket, no shares list, no cloud backups, no OCR); friends' live links
  and stroke-by-stroke pause. Every device also looks at Drive at start and every 15 min, so changes made through
  Drive are never stranded. Back on Cloudflare, what went by Drive is sent there (fullRun).
- Server: `POST /drive-pass` (no database) and `/google-token` now also returns the sealed pass.
- Measured (rows.mjs): one page upload = 9 rows written, 7 read. Real time sends after every pause in writing;
  every minute sends once a minute.
- Checks added: server "drive pass" (6), devices part: Auto at 10/60/85%, messages, minute batching, live strokes,
  through Drive (rename + writing both ways, merge, only changed records, zero Cloudflare requests), back on
  Cloudflare, 429 quota -> Drive, forced Real time, Off, Settings box.
- First run found: an offline device (Wi-Fi on, no internet) was taken for "Cloudflare down"; now only 5xx counts.
- Not tried yet with the REAL Google Drive (only the pretend one). After publishing: watch the first real switch.
- Not done: removing old `r_` files from Drive (tiny; kept).

## v106 (2026-11-29): more zoom, Settings in fold-open parts
- Owner: "for next update- increase zoom level in pdfs , make available dropdown so that settings tab can be not so long
  like for signed in devices". Owner said "okay" to the check + release.
- Zoom: `MAX_S` 6 -> 20 (editor-consts.js). editor.js `maxScale()` = min(20, 3e7 / world length), never below 6: a very
  long notebook at high zoom would place far pages past the browser's ~33 million px limit. Sharpness comes from the
  existing region drawing (only the visible part at full resolution). Check: ctrl+wheel all the way in = 20x.
- Settings (sync.js openSettings): helper `sec(key, title, openFirst, ...kids)` = `<details class="set-sec">`; open/closed
  per part remembered in localStorage `inkleaf.setOpen`. Order: account card, Live sync (open at first), Signed-in
  devices (n) and Allowed users (n) (hidden when not available), Annotated PDFs in Google Drive (header note: "x of y up
  to date" / "working…" / "n left out" / "off"), Storage and limits (storage + Drive link + Cloudflare meter; note
  "Google Drive not linked"), Handwriting search, This device, Backup file, Automatic backups. CSS `.set-sec` in app.css.
  Check: only Live sync open at first, opening a part makes the page longer, and it stays open next time.
- **No screenshots shown:** the owner was watching a full-screen video during the demo grab (4 pictures caught the video;
  deleted). The demo script (pretend sync service with 4 devices, a PDF with 2.5 pt print) was in the session scratchpad.
  Next time ask the owner to have Chrome on screen first.
- Owner should see it on each device: reload (the Reload toast), Settings, and pinch in on a PDF.

## v105 (2026-11-28): this device's meters and Drive progress bars
- Owner asked: "can we integrate its own data meter, speed meter, ram usage in pc/phone/ipad, ... google drive files
  progress bar", then "build all four". Also asked whether checking Cloudflare's usage adds to it: told yes, 1 request
  (of 100k/day) per check, 0 rows read/written; the worker reuses its answer 5 min; the dashboard in a browser counts nothing.
- New `js/meters.js` (in SHELL). sync.js `http` = `countedFetch(rawHttp, ...)` (`_setHttp` still swaps the raw one;
  `_http` for the check); sockets via `countSocket`. Data per day/month/session in localStorage `inkleaf.net` (pending
  counts added every 3 s and on pagehide, so two tabs don't undo each other). Speed only from transfers >= 128 KB.
  Memory: all canvases w*h*4 ("Drawn pages", works on iPad) + `performance.memory` / `deviceMemory` (Chrome PC/Android
  only; iPad shows "not given by this browser"). Not counted: the service worker fetching a new release.
- Drive: `driveTrack` in driveUpload / annUpload / driveResumable (step per piece; files <= 5 MB = one go, striped bar),
  `trackDownload` for big files fetched from Drive. Annotated pass: annState.step 'making' (pg/pgs from buildPdf's
  progress) then 'sending'.
- Settings > "This device: data, speed, memory" (`.device-meters`), switch "Small meter on screen" (`.meter-badge`,
  bottom-right, clear of the scroll bar, pointer-events none, `inkleaf.meterBadge`), "Reset data counts".
- Screenshots: shots.ps1 -Screen captures only part of the screen on this PC (display scaling); a DPI-aware grab works.
  The owner was watching a video during the last grab, so no final screenshots were shown. Seen working in the demo:
  Settings box with a "Sending ... 40 MB of 60 MB (66%) · 51 Mbps" bar, and the on-screen line in the editor.
- Not yet seen on the iPad/phone: owner should open Settings > This device there.

## v104 (2026-11-28): big books no longer crash while their annotated PDF is made
- Owner: "it still wont upload that file"; screenshot: Chrome "Aw, Snap! Out of Memory" in the Inkleaf window (laptop,
  16 GB). The crash was in MAKING the PDF (pdf-lib load + embedPages + save = 5-6x the book), not the upload.
  Owner asked "if we send it piece by piece then still it load full size in RAM?": told sending in pieces uses little
  memory; making the PDF was the problem.
- New `js/pdfappend.js` (in SHELL): books >= 40 MB (`APPEND_MIN` in export.js, test switch `_setAppendMin`) get an
  incremental update: `readPdf` reads only the xref (tables, xref streams with PNG predictors, object streams, /Prev
  chains, hybrid XRefStm) and the page tree; `writeUpdate` appends: new page dicts under the book pages' OWN object
  numbers (links/bookmarks keep working; a repeated page gets a new number), contents = [bg + clip, book's streams,
  writing], resources merged, new Pages + Catalog (PageLabels/StructTreeRoot/MarkInfo dropped), xref of the same kind.
  Not turned and not resized -> MediaBox moved instead (Annots kept); turned/resized -> cm matrix (Annots dropped).
  export.js: buildPdf -> `fillPdf(L, out, pages, progress, front, onBase)` + `appendBuild`; falls back to the usual way
  if readPdf throws (encrypted, broken index). Highlight-card export (front) always uses the usual way.
- Measured (Node, 284 MB book): +14 MB memory instead of +577 MB. Check: same pixels as the usual way (0-0.24%),
  book bytes untouched, link kept.
- **Not yet seen on the owner's real big book.** Next: owner reloads (v104), Settings > Try again, keep Inkleaf open.

## v103 (2026-11-28), from the owner's real-Drive test (screenshots in Pictures\Screenshots, 20:08-20:09)
- The owner tested annotated PDFs with the real Drive: they arrive. Found and fixed:
  - **Journal/planner words missing in the PDF** (date, weather marks, DO FIRST / BRAIN DUMP / POMODORO headings, hours,
    Round labels + circles): export.js drew only templateGeometry. Now render.js `drawPaperText` (split out of drawPaper)
    is drawn as a clear PNG (3x) over the lines; `paperHasText(pg)` says which pages need it; same words = one image.
    Affects normal PDF export too.
  - **Stray "null" in Settings** (replaceChildren got a null child). Now filtered.
  - **"1 notebook was too big for this device" on the LAPTOP** (owner: "1 pdf is not syncing even in laptop"). The crash
    guard counted closing/reloading Inkleaf mid-PDF as a crash. Now `pagehide` clears inkleaf.annTrying (a real crash never
    says goodbye). Settings names the left-out notebook(s) with a **Try again** button (`annRetry`). The old marks stay on
    the laptop until Try again is tapped. **Which notebook it is: not known yet** (owner should look in Settings). If it is a
    very big book (SnT?), the real cause may be memory while MAKING the PDF (pdf-lib loads the whole source), not the
    upload: then a lighter build is the next job (e.g. draw ink onto the loaded source PDF instead of embedPages).
  - Page count: Drive copy had 31 pages, app 32; the Drive screenshot was taken before "Update now", probably just older.
    Check it on the next look.
- Owner asked "upload in small packets ... merge in google drive": **done**. `driveResumable` (sync.js): files over
  5 MB go up in 8 MB pieces; after a break Drive is asked how much arrived (Range) and only the rest is sent; up to 6 breaks,
  waits 1-30 s. Used by big library PDFs (>= 500 MB, before: ONE multipart request) and annotated PDFs.
  Test switches `_setPiece(n, wait)`, `_driveUpload`. Not yet tried against the real Drive with a file over 5 MB.
- Owner asked: Settings shows **"In Google Drive: X of Y notebooks up to date"** (kept in localStorage inkleaf.annCount).
- Check: the Apple Pencil hold-menu check failed once (timing), passed alone and in the next full run.

## Next step
1. Owner: open Settings on the laptop, read which notebook is "Left out", tap Try again (keep Inkleaf open until it is made).
   If it stops again: it is memory while making that book -> build a lighter way for big PDFs.
2. Check the journal PDF in Drive now has its headings, and the Drive count.
3. Later (agreed): Drive as backup sync route when Cloudflare is out; live-sharing on/off switch.

## Earlier (2026-11-27)
### What the owner asked
1. (to agy) check every line, remove code of removed features, find conflicting commands -> v101 (`6b85bb9`).
2. (to Claude Code) "check handoff", "yes check it": review agy's v101, run the check, push.
3. "bring it back pencil hold".
4. (evening) Cloudflare limit: "does this limit crossing also affect other apps?" (no: only Inkleaf uses Cloudflare
   with a database; BrothersCompany is static files). "can we bypass cloudflare and still use app with full
   functionality?" (no: sign-in, sync, live sharing need it). The old meter "can tell false remaining limits like
   today": build a meter with true figures (done, v102). Ideas agreed for later: Google Drive as a backup sync route
   when Cloudflare is out (step 2), a live-sharing on/off switch (step 3). Told: the $5 paid plan is the surest fix.
5. "make annotated files in google drive, it is very important" (done, v102); then "Remove the limit. The iPad tries
   everything, and we risk crashes on big books" (done, with a crash guard).
6. "save it to handoff" (this file).
7. Earlier: make the app FAST ("size is not a problem, lightweight = fast"): "you can do open in offline one"; the dictionary
   "is weak, does not recognise all words, shows correct words as mistakes, also very slow".

## Live now
- App **v102** (`f1fc83e`) on GitHub Pages; sync server rebuilt from `917c7d2` (empty commit), meter answering.
- Local only (not pushed, docs only): `cc6d35c` and this handoff. They need no release; push with the next real change.

## Warning (learnt 2026-11-27)
- **Editing a variable or secret in the Cloudflare dashboard can deploy an OLDER copy of the server code.** The owner's
  CF_ACCOUNT edit at 17:01 UTC replaced v102 (built 16:59) with old code; `/meter` answered `signin`. Fixed by an empty
  commit. After any dashboard edit: `curl .../meter` must answer with `used`, else push an empty commit. (Also in AGENTS.md.)
- The owner's first CF_ACCOUNT value was wrong ("not authorized for that account"); the right one is the 32-character
  account ID (`GET /client/v4/accounts` with the key shows it).
- While Cloudflare's rows are used up, annotated PDFs stop too: the Drive pass comes from the sync service. Step 2
  (asking Google directly) would fix that.
- Claude Code's Chrome tool (claude-in-chrome) opens its own window, which the owner does not want; tests/check.mjs's
  ownChrome works only for local pages, not the live site.

## Done (all in v101, live)
- agy's v101 (`6b85bb9`): dead code removed, 5 conflict fixes. Reviewed by Claude Code: fine, except what follows.
- **AI model sync fixed:** each device pushed its own choice, so a choice on one device (also "Auto") was undone by
  the next device that synced. Now the server's value wins; a device sends its own only when the server has none.
- **Apple Pencil hold menu back** (owner's wish); the pen's barrel button / eraser end still never opens it.
- **Backups:** cloud snapshots named `<time>-<random 6>`, so two devices backing up in the same ms keep both.
- **Opening offline first (`sw.js`):** the app opens from the copy kept on the device; it never waits for the network.
  Measured by the new check part `opening` (slow network = 250 ms per answer): **1.42 s before, 0.10 s now**; also opens
  with the network off, and when it is connected but answers nothing (before: blank screen until it gave up).
  A release: the new `sw.js` fetches the whole new copy in the background (`cache: 'reload'`, and refuses a mix: its
  `CACHE` must match `APP_VER` in the fetched sync.js), takes over, and a toast "A new version of Inkleaf is ready. Reload"
  appears (else it is used from the next start). The app asks for a new version when it comes back on screen (at most
  twice an hour). If the browser throws the copy away, the copy is made again in the background (at most every 10 min).
  The SW now only handles the app's own files (`SHELL`) and the share-target POST to `./`.
  The check runs the app under `/app/` for this (like `/inkleaf/`); the check server's `/sw.js` is a copy-keeper that
  removes itself, so a copy left by an older check (kept alive by an old check tab) never feeds old files to other parts.
- **Spell check rebuilt (`js/spellcheck.js`):** word list `vendor/words/en.txt` (SCOWL, ~200,000 words with every
  form, British + American, names, contractions; + Indian polity/history/geography terms and Latin legal terms),
  replacing `js/vocab.js` (40,700 words with scraps like "stration" that hid mistakes). Handles curly apostrophes,
  possessives, hyphenated words, e.g./i.e., Hindi script (not checked). Removed the loose rules ("anything ending in
  -ology", un-/re- prefixes, which let "untill" through). Suggestions: computed only when a mark is tapped, ranked by
  fewest changes then commonness, case kept, "alot" -> "a lot". The list is read when a notebook opens, in steps
  (no stutter); marks appear when it is ready. **Pages on screen are now checked when a notebook opens and after
  scrolling** (before: only a page just written on, so other pages were never checked).
  Tested: 79 tricky correct words, none marked; 21 different mistakes, all caught; checks added in `writing`.

## Cloudflare limit (2026-11-27, after v101 went live)
- Dashboard (owner logged in, Durable Objects page): today 9.14k requests, **5.06M rows read** (free plan ~5M/day),
  10.27k written, 247 errors. ~550 rows read per request.
- Cause, measured with the new `tests/rows.mjs` (real worker.js in Miniflare, 3,000-page library): `/changes` went
  through the WHOLE recs table whenever anything had changed (3,528 rows for 3 changes; also after every wake-up),
  because SQLite picked another index for `k IN (...)`. Fixed with `INDEXED BY recs_s`: now 3 rows (wake-up: 8).
  `check.mjs` (server part) now fails if an everyday request reads more than 50 rows.
- Fix LIVE (pushed `88e3f2a`, after-publish ALL GOOD). Next: owner checks rows read on the dashboard tomorrow (should be far below 5M).

## v102 (local, not pushed), part 1: Cloudflare limits meter
- Owner: the old meter showed false remaining limits (it counted requests, 9%, while rows read had run out).
- `GET /meter` (worker.js, top level, no sign-in, no database): asks Cloudflare's GraphQL analytics for today's rows read,
  rows written (`durableObjectsPeriodicGroups` sum rowsRead/rowsWritten: **confirmed by introspection** with the owner's
  key; a real run gave 5,059,242 rows read / 10,267 written / 8,694 requests on 2026-11-27, matching the dashboard) and Worker requests (`workersInvocationsAdaptive`). Each is its own
  question, so one failing shows only that line as "not known". Asked at most every 5 min (1 min after a failure).
- Needs secrets **CF_API_TOKEN** (custom token, Account Analytics: Read) and **CF_ACCOUNT** (account ID) in the dashboard.
  The key is in a text file in the owner's home folder (outside the repo; Windows named it `.txt.txt`); can be deleted.
- App: Settings > Sync box (bars amber 50%, red 80%), toast once per level (50/80/100) per day; meter read 10 s after
  start, every 30 min while on screen, and when Settings opens. Checks added (server "limits meter", Settings in writing).
- Old request counter (trackUsage/app_usage) still runs and writes rows: remove the Cloudflare-calls part once the meter
  is live (keep the Gemini/OCR count and per-user bytes).
## v102 part 2: annotated PDFs in Google Drive (owner: "it is very important")
- sync.js `annotatedPass`: every notebook (PDF + ink, or written pages) via export.js `buildPdf` into the visible Drive
  folder Inkleaf > Annotated PDFs (folder appProperties inkleaf=annotated; files appProperties inkleafDoc=<doc id>,
  e=<edit time = max(editedAt(doc), page.modified)>). Only notebooks newer than their copy are made again, the same file
  is replaced (PATCH upload; resumable over 5 MB, multipart if the Location header is not readable). Name =
  "Folder - Sub - Title.pdf"; a folder rename only renames; binned/deleted -> Drive bin; extra copies (two devices at
  once) -> bin. Never while a notebook is open; a pass a minute after start, 15 s after closing a notebook, every 20 min.
  Skips a notebook whose PDF is not on this device yet. No size limit (owner chose: iPad tries everything); crash guard:
  localStorage inkleaf.annTrying marks the notebook being made; found at the next start = it crashed; after 2 crashes in
  the same state that device leaves it to another (inkleaf.annCrashed), new writing = fresh try.
- Settings: switch "Annotated PDFs in Google Drive" (per device, localStorage inkleaf.annotated, on by default),
  progress line, Update now (waits for a running pass, then runs). Checks with a pretend Drive in the writing part.
- NOT yet tried against the real Google Drive (only the pretend one).

- Owner's ideas, agreed as steps 2 and 3 (not started): Google Drive as a backup sync route when Cloudflare is out;
  a live-sharing on/off switch (own devices: don't turn the live link off, polling every 6 s costs more).

## Not done / ideas
- Handwriting marks still wait ~1 s + Gemini's reading (1-3 s). When Gemini's word count for a line differs from the
  stroke groups, that line gets no spell check at all (`w: null` in hwsearch.js indexPage); could align words by position.
- "Add to dictionary" words are kept per device (localStorage), not synced.

## Next step
1. Owner tries it on the iPad: opening speed, and spell check on their notes. On each device the first open after
   the update still runs v100 (it has no Reload toast) and fetches v101 in the background: close and reopen once.
   From then on releases show the Reload toast.
