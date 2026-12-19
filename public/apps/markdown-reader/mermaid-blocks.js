/**
 * mermaid-blocks.js — 把 ```mermaid 圍籬畫成圖（家族共用 utility，byte-identical 同步）
 *
 * 用的有兩種 app：自己用 marked＋DOMPurify 畫訊息的（如 chat-notebook），
 * 以及用 <zero-md> 的（如 markdown-library，多呼叫一次 install()，見下）。完整名單在 SHARED_LIBRARY_GUIDELINES §4，不寫在這裡。
 * 與 mermaid-elk.js 的分工：那一支仍由 zero-md 自己畫圖、只補上 ELK（2026-12-19 起沒有 app 在用）。
 * 兩支**擇一**，不要裝在同一個 <zero-md> 上；取 mermaid／ELK 的網址必須相同（chat-notebook 的 verify 盯著）。
 *
 * 依賴：無（原生 dynamic import，在一個隱藏的 iframe 裡）。畫面上有 mermaid 圍籬才載 mermaid；圖裡寫到 elk 才另外載 ELK。
 *
 * 用法：markdown 的 HTML 放進 DOM、複製鈕也加好之後呼叫 `MermaidBlocks.render(root)`（同步返回，圖陸續長出來）。
 *   - `<pre>` 留在 DOM 裡（class `mermaid-src`，由 CSS 藏起），圖插在它前面：
 *     `<div class="mermaid-fig">`。圖本身在它的 **shadow DOM** 裡：頁面的樣式進不去——materialize-dark.css 對所有
 *     `p`／`span` 設字色，放在一般 DOM 裡深色主題下標籤會變成淺底淺字（連 classDef 指定的字色也被蓋掉）。
 *     太寬的圖在裡層捲動，複製鈕留在外框、不跟著捲走。
 *     原文還在 ⇒ 既有的複製鈕照樣複製得到 mermaid 原始碼；鈕若住在 <pre> 裡面，會搬進圖那一格。
 *   - 用 <zero-md> 的 app：**首次** `viewer.render()` 之前先 `MermaidBlocks.install(viewer)`（回傳 Promise），
 *     之後每次 render 完對 `.markdown-body` 呼叫 `render()`。zero-md 自己畫的話，任何一張語法錯都會讓整份文件打不開。
 *   - 畫過的圖以原文為鍵快取：同一頁重畫（編輯、換語言）時同步放回去，不閃。
 *   - 需要的 CSS（各 app 自己寫）：`.mermaid-src`（藏起）、`.mermaid-fig`（外框；`position: relative`）、`.mermaid-err`。圖裡面的由本檔帶。
 *
 * 失敗行為（刻意）：語法錯、mermaid 載不到 → 程式碼區塊原樣留著，底下加一行 mermaid 自己的錯誤訊息；
 * 其他圖不受影響。ELK 載不到 → console.warn，退回 dagre 照畫。
 *
 * 主題固定用 mermaid 預設（淺色），不跟 app 的深淺色走：
 * 圖裡常自帶淺色的 fill，套深色主題會變成淺底淺字；列印也才讀得到。⇒ `.mermaid-fig` 要給淺色底。
 *
 * 安全：圖是在 DOMPurify **之後**才放進 DOM 的，所以 securityLevel 固定 'strict'
 * （標籤裡的 HTML 由 mermaid 消毒、click 不作用；圖自己的 %%{init}%%／frontmatter 改不動這一項）。
 */
(function (window) {
  'use strict';

  var MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
  var ELK_URL = 'https://cdn.jsdelivr.net/npm/@mermaid-js/layout-elk@0/dist/mermaid-layout-elk.esm.min.mjs';
  var CACHE_MAX = 200;
  // 太寬的圖最多縮到這個比例（再小字就讀不到），超出的在 .scroll 裡橫向捲動；列印時縮到紙寬
  var MIN_SCALE = 0.7;
  // 比一頁還高的圖，列印時縮到一頁（100vh 在列印時是一頁的高度；60px 留給外框）：不縮的話會被切成兩半，
  // 而且外框的邊框與內距會把它再往後推，多印出一整頁空白。最多縮到原尺寸的這個比例，再高的就讓它跨頁。
  var MIN_PRINT_SCALE = 0.4;
  // 會繼承進 shadow DOM 的屬性在這裡還原成與 FRAME_HTML 相同：多斷一次行，字就超出 mermaid 量好的框
  var FIG_CSS = '.scroll { overflow-x: auto; color: #333; line-height: 1.5; text-align: center; white-space: normal;' +
    ' word-break: normal; overflow-wrap: normal; letter-spacing: normal; }' +
    ' svg { max-width: 100%; height: auto; vertical-align: top; }' +
    ' @media print { .scroll { overflow: visible; } svg { min-width: 0 !important; max-height: max(100vh - 60px, var(--min-h, 0px)); } }';

  var FRAME_HTML = '<!DOCTYPE html><meta charset="utf-8"><style>body { margin: 0; line-height: 1.5; }</style>' +
    '<body><script>window.load = function (url) { return import(url); };<\/script></body>';

  var framePromise = null, enginePromise = null, elkPromise = null;
  var cache = new Map();            // 原文 → svg
  var queue = Promise.resolve();    // mermaid 一次只畫一張（它的設定是全域的）
  var seq = 0;

  // mermaid 在一個隱藏的空白 iframe 裡跑，只拿結果的 svg 字串回來：它每量一次字寬就觸發一次排版，
  // 放在頁面裡就是整頁重排（封存裡一張 ER 圖：1.4 秒對 0.2 秒；14 張的那場對話卡 24 秒）。
  // 不可以 display: none——那樣量到的寬度全是 0。
  function frame() {
    if (!framePromise) {
      framePromise = new Promise(function (resolve) {
        var f = document.createElement('iframe');
        f.setAttribute('aria-hidden', 'true');
        f.tabIndex = -1;
        f.style.cssText = 'position: fixed; left: -10000px; top: 0; width: 1200px; height: 800px; border: 0; visibility: hidden;';
        f.onload = function () { resolve(f.contentWindow); };
        f.srcdoc = FRAME_HTML;
        document.body.appendChild(f);
      });
    }
    return framePromise;
  }
  function load(url) { return frame().then(function (win) { return win.load(url); }); }

  function engine() {
    if (!enginePromise) {
      enginePromise = load(MERMAID_URL).then(function (mod) {
        var mermaid = mod.default || mod;
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default', suppressErrorRendering: true });
        return mermaid;
      });
      // 載不到（斷線）不要記住失敗：下一次 render() 再試
      enginePromise.catch(function () { enginePromise = null; });
    }
    return enginePromise;
  }
  function withElk(mermaid) {
    if (!elkPromise) {
      elkPromise = load(ELK_URL).then(function (mod) {
        mermaid.registerLayoutLoaders(mod.default || mod);
      }).catch(function (err) {
        elkPromise = null;
        console.warn('[mermaid-blocks] ELK 載入失敗，改用 dagre 排版：', (err && err.message) || err);
      });
    }
    return elkPromise.then(function () { return mermaid; });
  }

  function remember(src, svg) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(src, svg);
  }

  // 每張圖各有自己的 shadow root，所以同一張圖放兩次、id 相同也不會互相影響
  function place(pre, svgText) {
    var fig = document.createElement('div');
    fig.className = 'mermaid-fig';
    var shadow = fig.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + FIG_CSS + '</style><div class="scroll">' + svgText + '</div><slot></slot>';
    var svg = shadow.querySelector('svg'), vb = svg && svg.viewBox && svg.viewBox.baseVal;
    if (vb && vb.width) {
      svg.style.minWidth = Math.round(vb.width * MIN_SCALE) + 'px';
      svg.style.setProperty('--min-h', Math.round(vb.height * MIN_PRINT_SCALE) + 'px');
    }
    var btn = pre.querySelector('button');
    if (btn) fig.appendChild(btn);
    pre.parentNode.insertBefore(fig, pre);
    pre.classList.add('mermaid-src');
  }
  function fail(pre, err) {
    var old = pre.nextElementSibling;
    if (old && old.classList.contains('mermaid-err')) old.remove();
    var div = document.createElement('div');
    div.className = 'mermaid-err';
    div.textContent = 'mermaid: ' + String((err && err.message) || err).split('\nExpecting ')[0];   // 後面是一長串 token 名稱
    pre.parentNode.insertBefore(div, pre.nextSibling);
  }

  function draw(pre, src) {
    if (!pre.isConnected) return null;          // 排隊的時候使用者已經換到別場對話
    if (cache.has(src)) { place(pre, cache.get(src)); return null; }
    return engine().then(function (mermaid) {
      return /\belk\b/i.test(src) ? withElk(mermaid) : mermaid;
    }).then(function (mermaid) {
      return mermaid.render('mermaid-fig-' + (++seq), src).then(function (out) {
        remember(src, out.svg);
        if (pre.isConnected) place(pre, out.svg);
      });
    }).catch(function (err) {
      if (pre.isConnected) fail(pre, err);
    });
  }

  // 圍籬語言取第一個字（marked 的 class 已經是這樣）：```mermaid id="…" 也算
  function render(root) {
    Array.prototype.forEach.call(root.querySelectorAll('pre > code[class*="language-"]'), function (code) {
      if (!/(^|\s)language-mermaid(\s|$)/i.test(code.className)) return;
      var pre = code.parentNode;
      if (pre.hasAttribute('data-mermaid')) return;     // 同一塊只畫一次
      pre.setAttribute('data-mermaid', '');
      var src = code.textContent;
      if (!src.trim()) return;
      if (cache.has(src)) place(pre, cache.get(src));
      else queue = queue.then(function () { return draw(pre, src); });
    });
  }

  // 給 <zero-md>：它遇到 mermaid 圍籬會去要一個 mermaid 模組來畫。給它一個「把原文照樣還回來」的替身，
  // 圍籬就以 <pre><code class="language-mermaid"> 留在文件裡，之後由 render() 畫——mermaid 本尊不會進 zero-md。
  // zero-md 把這個模組存成全頁單例，所以要早於第一次 render。重複呼叫是安全的。
  function install(el) {
    if (!el.__mermaidBlocks) {
      var keepSource = {
        initialize: function () {},
        render: function (id, src) {
          var esc = src.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          return Promise.resolve({ svg: '<pre><code class="language-mermaid">' + esc + '</code></pre>' });
        }
      };
      el.__mermaidBlocks = window.customElements.whenDefined('zero-md').then(function () {
        return el.load({ mermaid: function () { return Promise.resolve(keepSource); } });
      }).then(function () { return true; }, function (err) {
        console.warn('[mermaid-blocks] 裝不進 zero-md，圖改由 zero-md 自己畫：', (err && err.message) || err);
        return false;
      });
    }
    return el.__mermaidBlocks;
  }

  window.MermaidBlocks = { render: render, install: install, MERMAID_URL: MERMAID_URL, ELK_URL: ELK_URL };
})(window);
