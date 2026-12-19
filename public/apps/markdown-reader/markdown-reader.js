/**
 * markdown-reader — 頁面控制器（glue）
 *
 * DOM 行為：主題切換、i18n（透過 I18n 引擎）、文體格式化 toggle、列印、
 * zero-md 渲染、開檔 / 清單 / 上傳 / 拖拉。
 * 與伺服器溝通、下載、檔名工具在 markdown-reader-lib.js；
 * i18n 引擎在 i18n.js，語言字典在 locales/<code>.js。
 *
 * 依賴（皆於 index.html 先載入）：jQuery / Materialize / Lodash / zero-md /
 * MarkdownReaderLib / I18n（+ locales）。
 */

(function () {
  'use strict';

  var L = window.MarkdownReaderLib;

  // 佛典文體格式化器（/lib/adp-col/mdFormater.js）：預設一律套用。
  // 以動態 import() 載入（classic script 亦支援）；載不到就維持原文，不影響閱讀。
  var formatMd = function (t) { return t; };
  var formatterReady = import('/lib/adp-col/mdFormater.js')
    .then(function (mod) {
      var fmt = new mod.MdFormater();
      formatMd = function (t) {
        try { return L.keepMermaid(t, function (x) { return fmt.format(x); }); }   // mermaid 圍籬不交給它（會改壞圖的原文）
        catch (e) { console.error('MdFormater.format 失敗，改用原文：', e); return t; }
      };
    })
    .catch(function (e) { console.warn('MdFormater 載入失敗，改用原文：', e); });

  // zero-md 主題樣式表（light / dark）
  var THEME = {
    dark: {
      md: 'https://cdn.jsdelivr.net/npm/github-markdown-css@5/github-markdown-dark.css',
      hl: 'https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11/build/styles/github-dark.min.css'
    },
    light: {
      md: 'https://cdn.jsdelivr.net/npm/github-markdown-css@5/github-markdown-light.css',
      hl: 'https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11/build/styles/github.min.css'
    }
  };
  var THEME_KEY = 'markdown-reader-theme';
  var FORMAT_KEY = 'markdown-reader-format';
  var STYLE_KEY = 'markdown-reader-style';   // 閱讀風格：'github' | 'newsprint'
  var SIDDHAM_KEY = 'markdown-reader-siddham';  // 悉曇讀音：'syllable'（逐音節，預設）| 'line'（整行）
  var PRINT_SCALE_KEY = 'markdown-reader-printscale';   // 列印字級放大 toggle 狀態
  var PRINT_KEY = 'markdown-reader-print';   // 列印分頁設定（config 面板）覆寫，存整個物件
  // 語系由 I18n 引擎管理（localStorage 'lang'，預設 zh-Hant），不再自行保存。

  var viewer = document.getElementById('viewer');
  var mdSlot = document.getElementById('md-slot');
  var sideNav = document.getElementById('side-nav');
  var emptyState = document.getElementById('empty-state');
  var dropOverlay = document.getElementById('drop-overlay');
  var filePicker = document.getElementById('file-picker');

  var state = {
    theme: 'dark',
    style: 'github', // 閱讀風格：'github'（預設）| 'newsprint'（報紙襯線紙感）
    format: false,   // 佛典文體格式化開關（側邊 toggle）；預設關閉＝顯示原文
    printScale: false, // 列印字級放大開關（側邊 toggle）；預設關閉＝原始大小
    print: {},       // 列印分頁設定（config.json 預設 + localStorage 覆寫；由 config 面板控制）
    orientation: 'portrait',
    current: null,   // 目前開啟的檔名
    text: '',        // 目前檔案原文
    files: []
  };

  /* ---------- 主題（light / dark） ---------- */

  function setZeroMdTheme(theme) {
    // 同步 template（供下次 render 時 clone）
    var tpl = viewer.querySelector('template');
    if (tpl && tpl.content) {
      var tmd = tpl.content.getElementById('md-md-css');
      var thl = tpl.content.getElementById('md-hl-css');
      if (tmd) tmd.href = THEME[theme].md;
      if (thl) thl.href = THEME[theme].hl;
    }
    // 同步 live shadow root（即時生效，不需重新 render）
    var sr = viewer.shadowRoot;
    if (sr) {
      var smd = sr.getElementById('md-md-css');
      var shl = sr.getElementById('md-hl-css');
      if (smd) smd.href = THEME[theme].md;
      if (shl) shl.href = THEME[theme].hl;
    }
  }

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    // host 屬性：供 newsprint 皮膚（shadow DOM 內 :host([data-mode]))跟著 light/dark 切換
    viewer.setAttribute('data-mode', theme);
    setZeroMdTheme(theme);
    var icon = document.querySelector('#setting-mode i');
    if (icon) icon.textContent = theme === 'dark' ? 'dark_mode' : 'light_mode';
    try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
  }

  function toggleTheme() {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  }

  /* ---------- 閱讀風格（github / newsprint） ---------- */

  // newsprint 字型（PT Serif 自託管 + Noto Serif TC/JP）首次切到 newsprint 才注入主文件
  var newsprintFontsInjected = false;
  function ensureNewsprintFonts() {
    if (newsprintFontsInjected) return;
    newsprintFontsInjected = true;
    var l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = './newsprint-fonts.css?v=2';   // cache-bust：改此檔時比照 index.html 一起 bump ?v（見 index.html 註）
    document.head.appendChild(l);
  }

  // 以 media 屬性啟用/停用皮膚層 link（clone 安全，切回 github 不需重新下載）。
  // href 兩態都設：讓 link 永遠有 href 可 load——否則 github 風下無 href 的 stylesheet link 會讓
  // zero-md 的 stamp() await 一個永不觸發的 load 事件而吊死首次 render（實測：無 href → load/error 皆不觸發；
  // media="not all" ＋ 有 href → load 照樣觸發）。見「render 韌性」條與家族 §4.3。
  function applySkinToLink(link, style) {
    if (!link) return;
    link.setAttribute('href', './viewer-newsprint.css?v=3');
    link.setAttribute('media', style === 'newsprint' ? 'all' : 'not all');
  }

  function setSkin(style) {
    // 同步 template（供下次 render clone）與 live shadow root（即時生效）
    var tpl = viewer.querySelector('template');
    if (tpl && tpl.content) applySkinToLink(tpl.content.getElementById('md-skin-css'), style);
    var sr = viewer.shadowRoot;
    if (sr) applySkinToLink(sr.getElementById('md-skin-css'), style);
  }

  function applyStyle(style) {
    style = (style === 'newsprint') ? 'newsprint' : 'github';
    state.style = style;
    if (style === 'newsprint') ensureNewsprintFonts();
    viewer.setAttribute('data-skin', style);
    setSkin(style);
    var btn = document.getElementById('setting-style');
    if (btn) btn.classList.toggle('active', style === 'newsprint');
    try { localStorage.setItem(STYLE_KEY, style); } catch (e) {}
  }

  function toggleStyle() {
    applyStyle(state.style === 'newsprint' ? 'github' : 'newsprint');
    M.toast({ html: I18n.t(state.style === 'newsprint' ? 'toast.styleNewsprint' : 'toast.styleGithub') });
  }

  /* ---------- 悉曇讀音：逐音節 / 整行（viewer host 屬性 data-siddham；viewer.css 反應） ---------- */
  // 拆分由 md-tweaks 的 siddhamSyllables 在渲染前做好，兩種顯示共用同一份 markup ⇒ 切換不必重新渲染。
  function applySiddham(mode) {
    mode = (mode === 'line') ? 'line' : 'syllable';
    state.siddham = mode;
    viewer.setAttribute('data-siddham', mode);
    var btn = document.getElementById('setting-siddham');
    if (btn) btn.classList.toggle('active', mode === 'syllable');
    try { localStorage.setItem(SIDDHAM_KEY, mode); } catch (e) {}
  }

  function toggleSiddham() {
    applySiddham(state.siddham === 'line' ? 'syllable' : 'line');
    M.toast({ html: I18n.t(state.siddham === 'line' ? 'toast.siddhamLine' : 'toast.siddhamSyllable') });
  }

  /* ---------- 內文字型（config 驅動：viewFont / printFont / codeFont） ---------- */
  // 由 config.json 覆寫 .markdown-body（含標題）與 code/pre 的字型／字級。viewFont/codeFont 套螢幕、
  // printFont/codePrintFont 套 @media print。用 !important 確保蓋過 github-markdown 與 newsprint 皮膚
  // ——家族決議：config 字型為「全域基準」（apply 時覆寫兩種閱讀風）。預設 apply:false＝不改外觀。
  var fontCss = '';

  function cssSafe(s) { return String(s == null ? '' : s).replace(/[;{}<>]/g, '').trim(); }

  // 內文（body + 標題）字型 + 基礎字級
  function fontRule(f) {
    if (!f || !f.apply) return '';
    var css = '', fam = cssSafe(f.family), size = cssSafe(f.size);
    if (fam) css += '.markdown-body,.markdown-body h1,.markdown-body h2,.markdown-body h3,' +
      '.markdown-body h4,.markdown-body h5,.markdown-body h6{font-family:' + fam + ' !important;}';
    if (size) css += '.markdown-body{font-size:' + size + ' !important;}';
    return css;
  }

  // code / pre 字型：family 套所有等寬語境；size 只套 pre 區塊（inline code 維持相對字級）
  function codeRule(f) {
    if (!f || !f.apply) return '';
    var css = '', fam = cssSafe(f.family), size = cssSafe(f.size);
    if (fam) css += '.markdown-body code,.markdown-body kbd,.markdown-body pre,.markdown-body samp{font-family:' + fam + ' !important;}';
    if (size) css += '.markdown-body pre{font-size:' + size + ' !important;}';
    return css;
  }

  function buildFontCss(cfg) {
    var screen = fontRule(cfg.viewFont) + codeRule(cfg.codeFont);
    var print = fontRule(cfg.printFont) + codeRule(cfg.codePrintFont);
    return screen + (print ? '@media print{' + print + '}' : '');
  }

  // config 字型若用到內建襯線（PT Serif / Noto Serif），確保 newsprint-fonts.css 已載入
  function ensureConfigFonts(cfg) {
    var fams = [cfg.viewFont, cfg.printFont, cfg.codeFont, cfg.codePrintFont]
      .map(function (f) { return (f && f.family) || ''; }).join(' ');
    if (/PT Serif|Noto Serif/i.test(fams)) ensureNewsprintFonts();
  }

  // 把字型樣式寫進 shadow DOM（template 供首次 render 複製、shadowRoot 供已渲染後即時更新）
  function setFonts() {
    var tpl = viewer.querySelector('template');
    if (tpl && tpl.content) { var t = tpl.content.getElementById('md-font'); if (t) t.textContent = fontCss; }
    var sr = viewer.shadowRoot;
    if (sr) { var s = sr.getElementById('md-font'); if (s) s.textContent = fontCss; }
  }

  /* ---------- 列印字級放大（side-tool toggle；倍率由 config.printScale 提供，預設 1.25＝125%） ---------- */
  // 抵銷「一張 A4 印 N 頁」造成的縮小：開啟時讓列印基準字級 × 倍率（標題/code 以 em/% 等比跟著放大；
  // 字會自動換行，不會橫向溢出）。寫進 shadow DOM 內 @media print，只影響列印、不動螢幕。
  var printScaleFactor = 1.25;     // config.printScale
  var printBaseSize = '12pt';      // 列印基準字級：printFont 有套用就用它，否則 viewer.css 的 12pt

  function setPrintScale() {
    var css = state.printScale
      ? '@media print{.markdown-body{font-size:calc(' + printBaseSize + ' * ' + printScaleFactor + ') !important;}}'
      : '';
    var tpl = viewer.querySelector('template');
    if (tpl && tpl.content) { var t = tpl.content.getElementById('md-print-scale'); if (t) t.textContent = css; }
    var sr = viewer.shadowRoot;
    if (sr) { var s = sr.getElementById('md-print-scale'); if (s) s.textContent = css; }
  }

  function updatePrintScaleIcon() {
    var el = document.getElementById('setting-print-scale');
    if (!el) return;
    el.classList.toggle('active', state.printScale);
    el.title = I18n.t('tool.printScale', { p: Math.round(printScaleFactor * 100) });
  }

  function togglePrintScale() {
    state.printScale = !state.printScale;
    try { localStorage.setItem(PRINT_SCALE_KEY, state.printScale ? '1' : '0'); } catch (e) {}
    updatePrintScaleIcon();
    setPrintScale();
    M.toast({ html: I18n.t(state.printScale ? 'toast.printScaleOn' : 'toast.printScaleOff', { p: Math.round(printScaleFactor * 100) }) });
  }

  /* ---------- 列印分頁設定（config 面板：即時 toggle，localStorage 覆寫 config.json） ---------- */

  // 五個列印分頁鍵 ↔ 面板 checkbox id
  var PRINT_KEYS = ['keepTableTogether', 'keepListTogether', 'pageBreakBeforeH1', 'allowBlockBreak', 'allowRowBreak'];
  var PRINT_CBOX = {
    keepTableTogether: 'cfg-keepTable',
    keepListTogether: 'cfg-keepList',
    pageBreakBeforeH1: 'cfg-breakH1',
    allowBlockBreak: 'cfg-allowBlock',
    allowRowBreak: 'cfg-allowRow'
  };

  // 依 state.print 設好 viewer 的三個 host 屬性（viewer.css 的 @media print 反應）
  function applyPrintSettings() {
    var p = state.print || {};
    var keep = [];
    if (p.keepTableTogether) keep.push('table');
    if (p.keepListTogether) keep.push('list');
    viewer.setAttribute('data-print-keep', keep.join(' '));
    viewer.setAttribute('data-print-break', p.pageBreakBeforeH1 ? 'h1' : '');
    var allow = [];
    if (p.allowBlockBreak) allow.push('block');
    if (p.allowRowBreak) allow.push('row');
    viewer.setAttribute('data-print-allow', allow.join(' '));
  }

  // 把 localStorage 覆寫疊到 config.json 預設上，得到目前生效的 state.print
  function loadPrintSettings(cfg) {
    var base = (cfg && cfg.print) ? cfg.print : {};
    var p = {};
    PRINT_KEYS.forEach(function (k) { p[k] = base[k] === true; });
    try {
      var saved = JSON.parse(localStorage.getItem(PRINT_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        PRINT_KEYS.forEach(function (k) { if (typeof saved[k] === 'boolean') p[k] = saved[k]; });
      }
    } catch (e) {}
    state.print = p;
  }

  // 面板勾選：更新 state、存 localStorage、即時套用到 viewer
  function setPrintOption(key, val) {
    state.print[key] = !!val;
    try { localStorage.setItem(PRINT_KEY, JSON.stringify(state.print)); } catch (e) {}
    applyPrintSettings();
  }

  // 把目前 state.print 反映到面板 checkbox
  function syncConfigPanel() {
    PRINT_KEYS.forEach(function (k) {
      var cb = document.getElementById(PRINT_CBOX[k]);
      if (cb) cb.checked = !!(state.print && state.print[k]);
    });
  }

  // 開啟設定面板（先同步勾選狀態再開）
  function openConfig() {
    syncConfigPanel();
    var el = document.getElementById('config-modal');
    if (!el) return;
    var inst = M.Modal.getInstance(el) || M.Modal.init(el);
    if (inst) inst.open();
  }

  /* ---------- 語系（i18n：透過 I18n 引擎，預設 zh-Hant，支援 zh-Hant / en / ja） ---------- */

  // 語言切換後，重繪由 JS 產生的動態內容（靜態文字 / 標題由 I18n.apply 處理）
  function onLangChanged() {
    updateFormatIcon();              // 格式化按鈕 title 依 state.format + 語系
    updatePrintScaleIcon();          // 列印字級放大鈕 title 依倍率 + 語系
    updateCopyTitles();              // 程式碼複製鈕 title 依語系
    updatePastePreview();            // 貼上面板的「找不到標題」提示依語系
    renderSideNav(state.files);      // 「尚無檔案」訊息
    if (state.current) markActive(state.current);
    document.title = state.current
      ? (state.current + ' | ' + I18n.t('title.suffix'))
      : I18n.t('title.suffix');
  }

  // 點 #setting-lang：依註冊順序循環切換；I18n.set 會 persist 並派發 i18n:changed
  function cycleLang() {
    var next = I18n.cycle();
    M.toast({ html: I18n.t('toast.lang', { name: I18n.name(next) }), classes: 'teal' });
  }

  /* ---------- 文體格式化（MdFormater）開關 ---------- */

  function updateFormatIcon() {
    var el = document.getElementById('setting-format');
    if (!el) return;
    el.classList.toggle('active', state.format);
    el.title = state.format ? I18n.t('tool.formatOn') : I18n.t('tool.formatOff');
  }

  function toggleFormat() {
    state.format = !state.format;
    try { localStorage.setItem(FORMAT_KEY, state.format ? '1' : '0'); } catch (e) {}
    updateFormatIcon();
    M.toast({ html: state.format ? I18n.t('toast.formatOn') : I18n.t('toast.formatOff') });
    if (state.current) renderCurrentContent();
  }

  /* ---------- 列印（方向 / 頁尾） ---------- */

  function setPrintOptions() {
    var styleEl = document.getElementById('print-runtime-style');
    // 頁尾只印「檔名去掉目錄與副檔名」（L.stem）〔owner 2026-09-03〕。
    // 逸出雙引號仍要做——這串字會落進 CSS 的 content: "…"，檔名裡帶引號會把它提前結束。
    var name = (state.current ? L.stem(state.current) : 'markdown').replace(/"/g, '\\"');
    styleEl.textContent =
      '@media print {' +
      '  @page {' +
      '    size: A4 ' + state.orientation + ';' +
      '    margin: 14mm;' +
      '    @bottom-left { content: "〔 ' + name + ' 〕"; font-size: 10pt; color: #666; }' +
      '    @bottom-right { content: counter(page) " / " counter(pages); font-size: 10pt; color: #900; }' +
      '  }' +
      '}';
  }

  function toggleOrientation() {
    state.orientation = state.orientation === 'portrait' ? 'landscape' : 'portrait';
    var icon = document.querySelector('#setting-orientation i');
    if (icon) icon.textContent = state.orientation === 'portrait' ? 'crop_portrait' : 'crop_landscape';
    setPrintOptions();
    M.toast({ html: I18n.t('toast.orientation', { o: I18n.t(state.orientation === 'portrait' ? 'orient.portrait' : 'orient.landscape') }) });
  }

  /* ---------- zero-md 渲染 ---------- */

  function whenZeroMdReady(el) {
    // 就緒後額外讓出一個 macrotask：zero-md 在派發 zero-md-ready 的同一個 tick 內若立刻
    // render()，首次 render 可能卡住不 resolve；隔一個 setTimeout 等它穩定再渲染
    // （用 setTimeout 而非 rAF，背景分頁的 rAF 會被節流／暫停）。
    function settle(resolve) { setTimeout(resolve, 0); }
    if (el && el.ready) return new Promise(settle);
    return new Promise(function (resolve) {
      customElements.whenDefined('zero-md').then(function () {
        if (el.ready) return settle(resolve);
        el.addEventListener('zero-md-ready', function () { settle(resolve); }, { once: true });
      });
    });
  }

  // zero-md 以 data-hash 記錄「已 stamp 進 .markdown-body 的原文」。比對目前 slot 原文的 hash，
  // 即可判斷「這份內容是否真的已畫上去」——切換文件時舊內容的 hash 不同，不會誤判（§4.3）。
  function bodyPainted() {
    var sr = viewer.shadowRoot;
    var body = sr && sr.querySelector('.markdown-body');
    if (!body || !body.innerHTML || typeof viewer.hash !== 'function') return false;
    return body.getAttribute('data-hash') === viewer.hash(mdSlot.textContent || '');
  }

  // zero-md v3 的 render() 回 { body, styles }；冷啟動時 render() 的 promise 偶爾不 resolve
  // （內部等待樣式 <link> 的 load 事件，外部 CDN 慢/卡時就吊著）。用 timeout race 避免卡住整條鏈，
  // 並重試到內容確實畫上去為止（避免畫面停在空白）。
  //
  // 成功條件不能只看 res.body：那是 zero-md 的「原文 hash 與上次 stamp 不同＝這次有重畫」旗標，
  // 不是「畫面上有內容」。慢的 render 若在 race 的 timeout 之後才 stamp（newsprint 皮膚 link 有 href
  // 要等 load，冷啟動易超過 1200ms），它的 body:true 已被 race 丟棄，而後續每次 render 都因原文沒變
  // 而回 body:false——只看 res.body 就會一路重試到上限，loading 蓋著不退。故一併查 shadow DOM 實況。
  // hidden 分頁不會完成 render：zero-md 的 render() 內有 await this.tick()（＝requestAnimationFrame），
  // 而瀏覽器在背景分頁停掉 rAF → body 永遠 stamp 不上（2026-07-25 插樁實測：stamp(styles) 39ms 完成、
  // parse 1ms 完成，stamp(body) 從未開始）。因此：① 每次嘗試前先等分頁可見，重試次數不被背景消耗；
  // ② 萬一仍用盡，掛一次性 visibilitychange，回到前景時補畫一輪——否則「背景分頁開文件、超過約 17 秒
  // 才切回來」會停在 #loading 蓋著的空白畫面，非重新整理不可。見家族 §4.3。
  function whenRenderable() {
    if (!document.hidden) return Promise.resolve();
    return new Promise(function (r) {
      var done = false;
      var fin = function () {
        if (done) return;
        done = true;
        document.removeEventListener('visibilitychange', h);
        r();
      };
      var h = function () { if (!document.hidden) fin(); };
      document.addEventListener('visibilitychange', h);
      // 保險：若這個執行環境即使 hidden 也照樣觸發 rAF（例如某些內嵌檢視器），就不要白等可見性
      requestAnimationFrame(fin);
    });
  }

  var visibilityRetryArmed = false;
  function armVisibilityRetry() {
    if (visibilityRetryArmed) return;
    visibilityRetryArmed = true;
    var h = function () {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', h);
      visibilityRetryArmed = false;
      renderUntilBody(0);
    };
    document.addEventListener('visibilitychange', h);
  }

  function renderUntilBody(tries) {
    return whenRenderable().then(function () {
      // 首次 render 前：mermaid 圍籬讓 zero-md 原樣留著，由 renderText() 裡的 MermaidBlocks.render() 畫
      // （與 chat-notebook／chat-archive／markdown-library 同一種畫法〔owner 2026-12-19〕；一張語法錯也不會讓整份文件打不開）。
      return MermaidBlocks.install(viewer);
    }).then(function () {
      return Promise.race([
        viewer.render().then(function (res) { return res; }, function () { return null; }),
        new Promise(function (r) { setTimeout(function () { r('timeout'); }, 1200); })
      ]);
    }).then(function (res) {
      var painted = (res && res !== 'timeout' && res.body) || bodyPainted();
      if (painted) return;
      if (tries >= 12) { armVisibilityRetry(); return; }
      return new Promise(function (r) { setTimeout(r, 120); })
        .then(function () { return renderUntilBody(tries + 1); });
    });
  }

  function renderText(text) {
    return whenZeroMdReady(viewer).then(function () {
      setZeroMdTheme(state.theme);
      setSkin(state.style);
      // 相對路徑圖片以上傳資料夾為基準
      viewer.setAttribute('marked-base-url', '/upload/' + L.FOLDER + '/');
      mdSlot.textContent = text || '';
      // 讓出一個 macrotask：zero-md 以 MutationObserver 觀察 <script> slot 並快取內容，
      // 若設完 textContent 立刻 render() 會讀到舊 slot。等觀察器更新後再渲染。
      return new Promise(function (r) { setTimeout(r, 0); });
    }).then(function () {
      return renderUntilBody(0);
    }).then(function () {
      setZeroMdTheme(state.theme);
      setSkin(state.style);
      setFonts();
      setPrintScale();
      addCopyButtons();
      addCiteLinks();
      var body = viewer.shadowRoot && viewer.shadowRoot.querySelector('.markdown-body');
      if (body) MermaidBlocks.render(body);   // 排在複製鈕之後：那一塊的鈕照樣複製得到原始碼
    });
  }

  /* ---------- 行尾連結 → 膠囊（shadow DOM）〔owner 2026-11-15〕 ----------
   * 「…之佛。[Authority](https://…)」：跟在文字後面、在行尾的連結加 class md-cite（樣式在 viewer.css）；
   * 自成一段／一行的連結照舊。判斷在 lib 的 citeLinks()（markdown-library 那一段的逐字複製件），這裡只分類節點。
   * 帶 class 的連結（.source-ref）不碰。 */
  var CITE_BLOCK_RE = /^(P|DIV|UL|OL|LI|PRE|TABLE|BLOCKQUOTE|H[1-6]|HR|DL|DT|DD|FIGURE|DETAILS|SECTION|NAV)$/;
  function citeKind(n) {
    if (n.nodeType === 3) return 'text';
    if (n.nodeType !== 1) return 'skip';
    if (n.nodeName === 'BR' || CITE_BLOCK_RE.test(n.nodeName) || n.classList.contains('katex-display')) return 'break';
    if (n.nodeName === 'A' && n.hasAttribute('href') && !n.className && !n.querySelector('img, svg, video, picture')) return 'link';
    return 'el';
  }
  function citeText(n) { return n.textContent; }
  // 段落結尾的大正藏行號「…。[T0157_.03.0178a20]、[T0157_.03.0205a14]」→ 一個個 <span class="md-cite md-cite-sat">、頓號拿掉
  // 〔owner 2026-12-14〕：判斷在 lib 的 citeSat()（markdown-library 那一段的逐字複製件），節點分類與行尾連結同一個。
  function addCiteSat(box) {
    L.citeSat(box.childNodes, citeKind, citeText).forEach(function (m) {
      var frag = document.createDocumentFragment();
      m.parts.forEach(function (p) {
        var s;
        if (p.ref == null) s = document.createTextNode(p.text);
        else { s = document.createElement('span'); s.className = 'md-cite md-cite-sat'; s.textContent = p.ref; }
        frag.appendChild(s);
      });
      m.node.parentNode.replaceChild(frag, m.node);
    });
  }
  // 自成一行的大正藏行號「[T0157_.03.0178a20]<br/>正文…」→ <span class="md-sat-line">（0.85em，列印也是）
  // 〔owner 2026-12-16〕：判斷在 lib 的 satLines()（markdown-library 那一段的逐字複製件），節點分類與行尾連結同一個。
  function addSatLines(box) {
    L.satLines(box.childNodes, citeKind, citeText).forEach(function (t) {
      var s = document.createElement('span');
      s.className = 'md-sat-line';
      t.parentNode.replaceChild(s, t);
      s.appendChild(t);
    });
  }
  function addCiteLinks() {
    var sr = viewer.shadowRoot;
    if (!sr) return;
    sr.querySelectorAll('.markdown-body p, .markdown-body li, .markdown-body td, .markdown-body th, .markdown-body dt, .markdown-body dd').forEach(function (box) {
      L.citeLinks(box.childNodes, citeKind, citeText).forEach(function (a) { a.classList.add('md-cite'); });
      addCiteSat(box);
      addSatLines(box);
    });
  }

  function showViewer(show) {
    viewer.style.display = show ? '' : 'none';
    emptyState.style.display = show ? 'none' : '';
    document.body.classList.toggle('is-empty', !show);
  }

  /* ---------- loading 動畫 ---------- */
  // 抓檔＋渲染期間顯示 Claude 風脈動點；用延遲避免快速切檔閃一下（載入很快就不顯示）。
  var loadingTimer = null;
  function showLoading() {
    clearTimeout(loadingTimer);
    loadingTimer = setTimeout(function () {
      var el = document.getElementById('loading');
      if (el) el.classList.add('show');
    }, 180);
  }
  function hideLoading() {
    clearTimeout(loadingTimer);
    var el = document.getElementById('loading');
    if (el) el.classList.remove('show');
  }

  /* ---------- 程式碼區塊複製鈕（shadow DOM） ---------- */
  // 內容在 zero-md 的 shadow DOM；每次 render 後呼叫，為每個 <pre> 包一層 .code-wrap 並加複製鈕。
  // 重渲染時 body 整批換新、舊鈕消失，這裡再補上（冪等：已包過就跳過）。
  var ICON_COPY = '<svg class="ci ci-copy" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
    '<path fill="currentColor" d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z"/></svg>';
  var ICON_DONE = '<svg class="ci ci-done" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
    '<path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';

  /* 複製：先試 clipboard API，不存在或被拒絕才退回 execCommand（DESIGN_GUIDELINES「複製鈕的 clipboard 退路」）。
     ⚠️ 非 HTTPS／非 localhost（例如 http://192.168.0.x:3001）navigator.clipboard 是 undefined——
     直接呼叫 writeText 會丟 TypeError，畫面上什麼都不會發生（沒有 toast、也沒有複製）。
     暫用的 textarea 設 readonly（iOS 才不會彈鍵盤），並掛在焦點所在的 modal 裡
     （Materialize 的 modal 會把跑到它外面的焦點搶回去，掛在 body 上就選不住）。 */
  function execCommandCopy(text) {
    var a = document.activeElement;
    var host = (a && a.closest && a.closest('.modal')) || document.body;
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    host.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    host.removeChild(ta);
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
  }
  function writeClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return execCommandCopy(text); });
    }
    return execCommandCopy(text);
  }

  function addCopyButtons() {
    var sr = viewer.shadowRoot;
    if (!sr) return;   // 無 shadow 就不加（非安全環境沒有 navigator.clipboard，由 writeClipboard 退回 execCommand）
    sr.querySelectorAll('.markdown-body pre').forEach(function (pre) {
      var parent = pre.parentNode;
      if (parent && parent.classList && parent.classList.contains('code-wrap')) return;  // 已處理
      var code = pre.querySelector('code');
      if (!code) return;
      var wrap = document.createElement('div');
      wrap.className = 'code-wrap';
      parent.insertBefore(wrap, pre);
      wrap.appendChild(pre);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'copy-btn';
      btn.title = I18n.t('tool.copyCode');
      btn.innerHTML = ICON_COPY + ICON_DONE;
      btn.addEventListener('click', function () {
        writeClipboard(code.textContent).then(function () {
          btn.classList.add('copied');
          M.toast({ html: I18n.t('toast.copied'), classes: 'teal' });
          setTimeout(function () { btn.classList.remove('copied'); }, 1200);
        }).catch(function () {
          M.toast({ html: I18n.t('toast.copyFail'), classes: 'red' });
        });
      });
      wrap.appendChild(btn);
    });
  }

  // 切語言但未重渲染時，更新既有複製鈕的 title
  function updateCopyTitles() {
    var sr = viewer.shadowRoot;
    if (sr) sr.querySelectorAll('.copy-btn').forEach(function (b) { b.title = I18n.t('tool.copyCode'); });
  }

  // 依目前的格式化開關，重新渲染 state.text（原文）。
  // 先過 md-tweaks 的內容微調（永遠套用，只影響顯示；下載仍用 state.text 原檔）。
  // 再把編號出處「[1] (https://…)」換成連結「[1]」（lib 的 citeRefs()，與行尾連結同一段）。
  function renderCurrentContent() {
    var text = L.citeRefs(window.MdTweaks ? MdTweaks.apply(state.text) : state.text);
    if (state.format) {
      return formatterReady.then(function () { return renderText(formatMd(text)); });
    }
    return renderText(text);
  }

  /* ---------- 開檔 / 檔案清單 ---------- */

  function openFile(name) {
    if (!name) return Promise.resolve();
    state.current = name;
    document.title = name + ' | ' + I18n.t('title.suffix');
    setPrintOptions();
    markActive(name);
    showViewer(true);
    // 抓檔＋渲染期間蓋上 loading 動畫（取代原本在 viewer 內渲染 md.loading 文字）
    showLoading();
    return L.fetchText(name)
      .then(function (text) {
        state.text = text; // 保留原文（下載用原始檔，不含格式化）
        return renderCurrentContent();
      })
      .catch(function (err) {
        state.text = '';
        return renderText(I18n.t('md.loadFail', { n: name, e: String(err) }));
      })
      .then(function () { hideLoading(); window.scrollTo(0, 0); });   // 收起 loading，並回到頁面最上方
  }

  function markActive(name) {
    $('#side-nav li').removeClass('active');
    $('#side-nav li[data-name="' + (window.CSS && CSS.escape ? CSS.escape(name) : name) + '"]').addClass('active');
  }

  function renderSideNav(files) {
    if (!files.length) {
      sideNav.innerHTML = '<li><a style="color:var(--muted)!important;">' + I18n.t('side.noFiles') + '</a></li>';
      return;
    }
    sideNav.innerHTML = files.map(function (f) {
      return '<li data-name="' + _.escape(f.name) + '">' +
        '<a href="#!" class="file-item" data-name="' + _.escape(f.name) + '">' +
        '<i class="material-icons">description</i>' +
        '<span style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + _.escape(f.name) + '</span>' +
        '<span class="file-meta">' + L.formatSize(f.size) + '</span>' +
        '</a></li>';
    }).join('');
    applyNavFilter();   // 重建清單後重新套用目前篩選（若有）
  }

  // 側欄篩選：依檔名子字串顯示/隱藏（不重建 DOM、保留 active）。清除鈕由共用 filter-clear utility 提供，
  // 點清除＝清空並派發 input 事件，此函式一併重跑。
  function applyNavFilter() {
    var el = document.getElementById('nav-filter');
    var q = el ? el.value.trim().toLowerCase() : '';
    sideNav.querySelectorAll('li[data-name]').forEach(function (li) {
      var name = (li.getAttribute('data-name') || '').toLowerCase();
      li.style.display = (!q || name.indexOf(q) >= 0) ? '' : 'none';
    });
  }

  function refreshFiles(selectName) {
    return L.listFiles().then(function (files) {
      state.files = files;
      renderSideNav(files);
      if (!files.length) {
        state.current = null;
        state.text = '';
        showViewer(false);
        document.title = I18n.t('title.suffix');
        return;
      }
      var has = function (n) { return files.some(function (f) { return f.name === n; }); };
      var pick = (selectName && has(selectName)) ? selectName
        : (state.current && has(state.current)) ? state.current
          : files[0].name;
      return openFile(pick);
    }).catch(function (err) {
      M.toast({ html: I18n.t('toast.listFail', { m: err.message }), classes: 'red' });
    });
  }

  /* ---------- 上傳 ---------- */

  function uploadFiles(fileList) {
    var arr = Array.prototype.slice.call(fileList).filter(function (f) { return L.isReadable(f.name); });
    if (!arr.length) {
      M.toast({ html: I18n.t('toast.notReadable'), classes: 'orange' });
      return;
    }
    var lastName = null;
    var chain = Promise.resolve();
    arr.forEach(function (file) {
      chain = chain.then(function () {
        return L.uploadFile(file).then(function (resp) {
          // ⚠️ 一律以伺服器回報的 filename 為準，不可用 file.name——撞名時後端會改名，
          //    用 file.name 會讓 refreshFiles 選中「原本就在的那個舊檔」（家族 §3.3）。
          var info = (resp && resp.files && resp.files[0]) || {};
          var saved = info.filename || file.name;
          lastName = saved;
          M.toast({
            html: I18n.t(info.renamed ? 'toast.uploadedRenamed' : 'toast.uploaded', { n: saved }),
            classes: 'green'
          });
        }).catch(function (err) {
          M.toast({ html: I18n.t('toast.uploadFail', { n: file.name, m: err.message }), classes: 'red' });
        });
      });
    });
    chain.then(function () { return refreshFiles(lastName); });
  }

  /* ---------- 貼上 Markdown 文字存檔 ---------- */
  // 第一個標題＝檔名（lib 的 deriveFilename，輸入時即時預覽）；無標題擋下存檔。
  // 存檔走既有上傳管線（文字包成 File → uploadFile），完成後 refreshFiles 直接開啟新檔。
  //
  // ⚠️ **不要在這裡先 listFiles 再挑不撞名的檔名**（2026-08-03 移除）：那是 TOCTOU——
  //    「查清單」與「上傳」之間別的分頁可以建出同名檔，於是精心挑好的名字照樣覆寫。
  //    撞名現在由**後端**處理（`routes/upload.js` 以 `fs.open(…,'wx')` 原子建立、
  //    同名一律改名），回應的 `files[0].filename` 就是實際落地的名字——**以它為準**，
  //    不要用送出前那個。家族 §3.3 有這條契約。

  var pasteSaving = false;   // 防連點重複送出

  function updatePastePreview() {
    var ta = document.getElementById('paste-text');
    var nameEl = document.getElementById('paste-name');
    var saveBtn = document.getElementById('paste-save');
    if (!ta || !nameEl || !saveBtn) return;
    var name = L.deriveFilename(ta.value);
    nameEl.textContent = name || I18n.t('paste.noHeader');
    nameEl.classList.toggle('no-header', !name);
    saveBtn.classList.toggle('disabled', !name || pasteSaving);
  }

  function openPasteModal() {
    var el = document.getElementById('paste-modal');
    if (!el) return;
    var inst = M.Modal.getInstance(el) || M.Modal.init(el);
    updatePastePreview();
    inst.open();
    var ta = document.getElementById('paste-text');
    if (ta) ta.focus();
  }

  function savePaste() {
    if (pasteSaving) return;
    var ta = document.getElementById('paste-text');
    var text = ta ? ta.value : '';
    var name = L.deriveFilename(text);
    if (!name) {
      M.toast({ html: I18n.t('toast.pasteNoHeader'), classes: 'orange' });
      return;
    }
    pasteSaving = true;
    updatePastePreview();
    var finalName = name;   // 後端回報實際落地名後更新；catch 的 toast 也用它（報實際嘗試的檔名）
    var file = new File([text], name, { type: 'text/markdown' });
    L.uploadFile(file).then(function (resp) {
      var info = resp && resp.files && resp.files[0];
      finalName = (info && info.filename) || name;   // ← 後端撞名改過名就用它回報的
      M.toast({ html: I18n.t('toast.pasteSaved', { n: finalName }), classes: 'green' });
      var inst = M.Modal.getInstance(document.getElementById('paste-modal'));
      if (inst) inst.close();
      if (ta) ta.value = '';
      return refreshFiles(finalName);
    }).catch(function (err) {
      M.toast({ html: I18n.t('toast.uploadFail', { n: finalName, m: err.message }), classes: 'red' });
    }).then(function () {
      pasteSaving = false;
      updatePastePreview();
    });
  }

  /* ---------- 下載 / 清空 ---------- */

  function downloadCurrent() {
    if (!state.current) {
      M.toast({ html: I18n.t('toast.noOpenFile'), classes: 'orange' });
      return;
    }
    var text = state.text != null ? state.text : '';
    var name = L.basename(state.current);   // GitHub 檔可能含路徑，下載取檔名（副檔名要留著）
    L.downloadText(name, text);
    M.toast({ html: I18n.t('toast.downloaded', { n: name }), classes: 'teal' });
  }

  // 清除頁面上目前顯示的內容（回到初始空狀態），但不刪除伺服器上的檔案
  function clearPage() {
    state.current = null;
    state.text = '';
    mdSlot.textContent = '';
    $('#side-nav li').removeClass('active');
    document.title = I18n.t('title.suffix');
    showViewer(false);
    M.toast({ html: I18n.t('toast.pageCleared'), classes: 'grey' });
  }

  function clearFolder() {
    if (!confirm(I18n.t('confirm.clear'))) return;
    L.clearFolder().then(function (d) {
      M.toast({ html: I18n.t('toast.cleared', { n: d.removed || 0 }), classes: 'teal' });
      state.current = null;
      return refreshFiles();
    }).catch(function (err) {
      M.toast({ html: I18n.t('toast.clearFail', { m: err.message }), classes: 'red' });
    });
  }

  /* ---------- 全頁拖拉 ---------- */

  function hasFiles(e) {
    var dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types) {
      for (var i = 0; i < dt.types.length; i++) {
        if (dt.types[i] === 'Files') return true;
      }
    }
    return false;
  }

  function bindDragDrop() {
    var depth = 0;
    window.addEventListener('dragenter', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      dropOverlay.classList.add('show');
    });
    window.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      depth--;
      if (depth <= 0) { depth = 0; dropOverlay.classList.remove('show'); }
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      depth = 0;
      dropOverlay.classList.remove('show');
      var dt = e.dataTransfer;
      if (dt && dt.files && dt.files.length) uploadFiles(dt.files);
    });
  }

  /* ---------- 事件繫結 ---------- */

  function bindEvents() {
    // 側欄篩選框
    var navFilter = document.getElementById('nav-filter');
    if (navFilter) navFilter.addEventListener('input', applyNavFilter);

    // 側欄檔案點擊
    $(document).on('click', '#side-nav a.file-item', function (e) {
      e.preventDefault();
      var name = $(this).data('name');
      openFile(String(name));
      var inst = M.Sidenav.getInstance(document.getElementById('slide-out'));
      if (inst && inst.isOpen) inst.close();
    });

    // 空狀態 / 檔案選擇器
    emptyState.addEventListener('click', function () { filePicker.click(); });
    filePicker.addEventListener('change', function (e) {
      if (e.target.files && e.target.files.length) uploadFiles(e.target.files);
      filePicker.value = '';
    });

    // 右側工具列
    document.getElementById('setting-menu').addEventListener('click', function () {
      var inst = M.Sidenav.getInstance(document.getElementById('slide-out'));
      if (inst) inst.open();
    });
    document.getElementById('setting-mode').addEventListener('click', toggleTheme);
    document.getElementById('setting-lang').addEventListener('click', cycleLang);
    document.getElementById('setting-style').addEventListener('click', toggleStyle);
    document.getElementById('setting-siddham').addEventListener('click', toggleSiddham);
    document.getElementById('setting-format').addEventListener('click', toggleFormat);
    document.getElementById('setting-orientation').addEventListener('click', toggleOrientation);
    document.getElementById('setting-print').addEventListener('click', function () { window.print(); });
    document.getElementById('setting-download').addEventListener('click', downloadCurrent);
    var scaleBtn = document.getElementById('setting-print-scale');
    if (scaleBtn) scaleBtn.addEventListener('click', togglePrintScale);
    var cfgBtn = document.getElementById('setting-config');
    if (cfgBtn) cfgBtn.addEventListener('click', openConfig);
    // 面板 checkbox：勾選即時套用並存 localStorage
    PRINT_KEYS.forEach(function (k) {
      var cb = document.getElementById(PRINT_CBOX[k]);
      if (cb) cb.addEventListener('change', function () { setPrintOption(k, cb.checked); });
    });
    // 貼上 Markdown 文字：icon 開面板、輸入即時預覽檔名、存檔並開啟
    var pasteBtn = document.getElementById('setting-paste');
    if (pasteBtn) pasteBtn.addEventListener('click', openPasteModal);
    var pasteText = document.getElementById('paste-text');
    // 大文件每鍵全文重掃很貴 → debounce；開面板/存檔/換語言仍直接呼叫 updatePastePreview
    if (pasteText) pasteText.addEventListener('input', _.debounce(updatePastePreview, 150));
    var pasteSave = document.getElementById('paste-save');
    if (pasteSave) pasteSave.addEventListener('click', function (e) { e.preventDefault(); savePaste(); });
    document.getElementById('setting-clear-page').addEventListener('click', clearPage);
    document.getElementById('setting-clear').addEventListener('click', clearFolder);

    // 列印前後切換 zero-md 主題為淺色（列印一律白底黑字），列印後還原
    window.addEventListener('beforeprint', function () {
      setZeroMdTheme('light');
      viewer.setAttribute('data-mode', 'light');   // newsprint 皮膚也走淺色紙本
    });
    window.addEventListener('afterprint', function () {
      setZeroMdTheme(state.theme);
      viewer.setAttribute('data-mode', state.theme);
    });
  }

  /* ---------- 初始化 ---------- */

  document.addEventListener('DOMContentLoaded', function () {
    M.Sidenav.init(document.querySelectorAll('.sidenav'), {
      edge: 'right',
      // 開啟 file-list 時隱藏 side tools；完全收起後再讓它們出現
      onOpenStart: function () { document.body.classList.add('sidenav-open'); },
      onCloseEnd: function () { document.body.classList.remove('sidenav-open'); }
    });

    var cfgModal = document.getElementById('config-modal');
    if (cfgModal) M.Modal.init(cfgModal);
    var pModal = document.getElementById('paste-modal');
    if (pModal) M.Modal.init(pModal);

    var saved = 'dark';
    try { saved = localStorage.getItem(THEME_KEY) || 'dark'; } catch (e) {}
    applyTheme(saved === 'light' ? 'light' : 'dark');

    var savedStyle = 'github';
    try { savedStyle = localStorage.getItem(STYLE_KEY) || 'github'; } catch (e) {}
    applyStyle(savedStyle === 'newsprint' ? 'newsprint' : 'github');
    var savedSiddham = 'syllable';
    try { savedSiddham = localStorage.getItem(SIDDHAM_KEY) || 'syllable'; } catch (e) {}
    applySiddham(savedSiddham);

    // 列印分頁設定（config.json）：設好 zero-md host 屬性，
    // 供 viewer.css 的 :host([data-print-keep~="..."]) 反應（缺檔則維持「可流動」預設）。
    L.fetchConfig().then(function (cfg) {
      // 列印分頁：config.json 為預設，localStorage（config 面板）覆寫；套到 viewer + 面板
      loadPrintSettings(cfg);
      applyPrintSettings();
      syncConfigPanel();
      // 內文字型（config 驅動）：算出樣式、確保字型載入、注入 shadow DOM
      fontCss = buildFontCss(cfg);
      ensureConfigFonts(cfg);
      setFonts();
      // 列印字級放大：倍率 + 基準字級（printFont 有套用就以它為基準），套用目前 toggle 狀態
      printScaleFactor = cfg.printScale || 1.25;
      printBaseSize = (cfg.printFont && cfg.printFont.apply && cfg.printFont.size) ? cfg.printFont.size : '12pt';
      setPrintScale();
      updatePrintScaleIcon();
    });

    try { state.format = localStorage.getItem(FORMAT_KEY) === '1'; } catch (e) { state.format = false; }
    try { state.printScale = localStorage.getItem(PRINT_SCALE_KEY) === '1'; } catch (e) { state.printScale = false; }

    // i18n：套用靜態文字 / 標題 + documentElement.lang（引擎自行解析初始語系：
    // ?lang → localStorage('lang') → 瀏覽器語言 → zh-Hant）。
    I18n.apply(document);
    document.addEventListener('i18n:changed', onLangChanged);
    updateFormatIcon();                     // 初始化格式化按鈕 title（i18n:changed 初次不觸發）
    updatePrintScaleIcon();
    document.title = I18n.t('title.suffix');

    setPrintOptions();
    bindEvents();
    bindDragDrop();
    refreshFiles();
  });
})();
