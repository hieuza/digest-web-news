export type ExtractionStatus =
  | 'ok'
  | 'blocked'
  | 'http_error'
  | 'non_html'
  | 'empty';

export interface BrowserExtractionResult {
  title: string;
  text: string;
  html: string;
  status: ExtractionStatus;
  extractor: string;
  visible_chars: number;
  baseline_chars: number;
  recall: number | null;
  prose_coverage?: number | null;
  flags: string[];
  drop_stats: Record<string, number>;
}

// Browser-injected content extraction engine.
// Expects @mozilla/readability (window.Readability) to be loaded in the same realm beforehand.
export const extractPageScript = `
(function () {
  var BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL',
    'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2',
    'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P',
    'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL'
  ]);

  var INLINE_ONLY_TAGS = new Set(['SUP', 'SUB', 'ABBR', 'CITE', 'Q', 'CODE', 'KBD', 'SAMP', 'MARK', 'SMALL', 'STRONG', 'B', 'EM', 'I']);
  var INLINE_BLOCK_TAGS = new Set(['TD', 'TH']);

  var NON_PROSE_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'CANVAS', 'VIDEO',
    'AUDIO', 'OBJECT', 'EMBED', 'SVG', 'SELECT', 'INPUT', 'TEXTAREA', 'DIALOG'
  ]);

  var ALLOWED_HTML_TAGS = new Set([
    'P', 'BR', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE',
    'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD',
    'A', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'INS',
    'SUP', 'SUB', 'SPAN', 'DIV', 'FIGURE', 'FIGCAPTION',
    'DL', 'DT', 'DD', 'ABBR', 'CITE', 'Q', 'MARK', 'SMALL', 'IMG'
  ]);

  var ALLOWED_HTML_ATTRS = new Set(['href', 'src', 'alt', 'title', 'colspan', 'rowspan']);

  var SEMANTIC_SELECTORS = [
    '[itemprop="articleBody"]',
    'article .e-content',
    '.h-entry .e-content',
    '#article-body',
    '.article-body',
    '.post-content',
    '.entry-content',
    '.markdown-body',
    'article',
    'main',
    '[role="main"]'
  ];

  var WIDGET_RE = /(?:^|[^a-z])(newsletter|subscribe|signup|sign-up|promo|related[-_]?posts|related[-_]?articles|related[-_]?stories|share[-_]?buttons|social[-_]?share|sharebar|sponsor|advert|ad[-_]?slot|ad[-_]?container|cookie|consent|paywall|recirc|outbrain|taboola|disqus|comment[-_]?respond|wp-block-subscribe|arxivlabs|labstabs|extra[-_]?services)(?:$|[^a-z])/i;
  var STRONG_WIDGET_RE = /(?:^|[^a-z])(cookie|consent|newsletter|subscribe|signup|sign-up|share[-_]?buttons|social[-_]?share|sharebar|outbrain|taboola|ad[-_]?slot|ad[-_]?container|arxivlabs|labstabs|extra[-_]?services)(?:$|[^a-z])/i;
  var COMMENT_CONTAINER_RE = /(?:^|[^a-z])(comments[-_]?area|comment[-_]?list|comments[-_]?section|disqus_thread|respond|comment[-_]?respond)(?:$|[^a-z])/i;
  var CREDIT_RE = /^\\(?\\s*(image|photo|illustration|video|picture)\\s+credit\\b/i;
  var UI_NOISE_RE = /^(skip to (main )?content|listen to article(\\s*\\d+:\\d+\\s*minutes?)?|read ai-generated summary|share this( article)?:?|join the conversation|add us as a preferred source.*|subscribe to our newsletter|posted in:?|filed under:?|tags:?|topics|newsletter|advertisement|sponsored|subscribe|sign in|log in|sign up|menu|search|close|dismiss|allow|no thanks|accept all( cookies)?|reject all|back to top|print|email|\\[\\[[^\\]]+\\]\\](\\s+minutes?)?)$/i;
  var TRAILING_PROMO_RE = /^download the .+ app for up-to-the-minute updates\\b/i;

  var CHALLENGE_TITLE_RE = /^(just a moment\\.{0,3}|attention required!?|access denied|access to .+ was denied|403 forbidden|security verification|one more step|robot or human\\??|ddos-guard)$/i;
  var SOFT_404_TITLE_RE = /^(404(\\s+not\\s+found)?|page not found|not found|410 gone)$/i;
  var CHALLENGE_BODY_RE = /performing security verification|checking your browser|enable javascript and cookies to continue|you don'?t have authori[sz]ation to view this page|http error 403|verify you are human|ray id:\\s*[a-f0-9]+|please complete the security check|access to this page has been denied|reviewing the security of your connection/i;

  function normSpaces(str) {
    return (str || '').replace(/[\\u00A0\\u200B-\\u200D\\uFEFF]/g, ' ').replace(/[ \\t\\r\\n]+/g, ' ').trim();
  }

  function escapeHtml(str) {
    return (str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden) return false;
    var st = window.getComputedStyle(el);
    if (!st) return true;
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') {
      return false;
    }
    if (st.display === 'contents') return true;
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({
        checkVisibilityCSS: true,
        contentVisibilityAuto: false
      });
    }
    return true;
  }

  function getLinkDensity(el) {
    var total = normSpaces(el.textContent || '').length;
    if (total === 0) return 0;
    var linkChars = 0;
    var links = el.querySelectorAll('a');
    for (var i = 0; i < links.length; i++) {
      linkChars += normSpaces(links[i].textContent || '').length;
    }
    return Math.min(1, linkChars / total);
  }

  function getAttrString(el) {
    var id = typeof el.id === 'string' ? el.id : '';
    var cls = typeof el.className === 'string' ? el.className : '';
    return id + ' ' + cls;
  }

  function looksLikeComment(el) {
    var attrs = getAttrString(el);
    return /(?:^|[^a-z])(comment|comments|reply|replies)(?:$|[^a-z])/i.test(attrs);
  }

  function hasLongProseParagraph(el, minChars) {
    var ps = el.querySelectorAll('p');
    for (var i = 0; i < ps.length; i++) {
      if (normSpaces(ps[i].textContent || '').length >= minChars) {
        return true;
      }
    }
    return false;
  }

  function isRelatedLinkGrid(el, textLen) {
    if (textLen < 120 || textLen > 8000) return false;
    var linkedHeadings = el.querySelectorAll('h2 a, h3 a, h4 a, a h2, a h3, a h4');
    if (linkedHeadings.length < 3) return false;
    if (getLinkDensity(el) <= 0.50) return false;
    if (hasLongProseParagraph(el, 80)) return false;
    return true;
  }

  function detectInterstitial(visibleBodyText) {
    var title = normSpaces(document.title || '');
    if (SOFT_404_TITLE_RE.test(title) && visibleBodyText.length < 1500) {
      return 'http_error';
    }
    if (CHALLENGE_TITLE_RE.test(title) && visibleBodyText.length < 2500) {
      return 'blocked';
    }
    if (visibleBodyText.length < 1500 && CHALLENGE_BODY_RE.test(visibleBodyText)) {
      return 'blocked';
    }
    if (visibleBodyText.length < 1500 && document.querySelector('#challenge-running, #challenge-stage, .cf-browser-verification, #cf-wrapper')) {
      return 'blocked';
    }
    return null;
  }

  function cleanDocumentTitle(rawTitle) {
    var t = normSpaces(rawTitle);
    if (!t) return '';
    // Strip trailing " | Site Name", " - Site Name", " — Site Name" when left side is substantial.
    var match = t.match(/^(.{15,}?)\\s+[|\\-–—·]\\s+[^|\\-–—·]{2,45}$/);
    if (match && match[1].trim().length >= 15) {
      return match[1].trim();
    }
    return t;
  }

  function extractMeta(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = document.querySelector(selectors[i]);
      if (el) {
        var val = normSpaces(el.getAttribute('content') || '');
        if (val) return val;
      }
    }
    return '';
  }

  function extractHeadline(rootEl, readabilityTitle) {
    var rawOgTitle = extractMeta([
      'meta[property="og:title"]',
      'meta[name="twitter:title"]'
    ]);
    var ogTitle = cleanDocumentTitle(rawOgTitle);
    var rootH1 = '';
    if (rootEl) {
      var h1 = rootEl.querySelector('h1');
      if (h1 && isVisible(h1)) {
        rootH1 = stripHeadingPermalink(normSpaces(h1.innerText || h1.textContent || ''));
      }
    }
    if (!rootH1) {
      var docH1s = document.querySelectorAll('h1');
      for (var i = 0; i < docH1s.length; i++) {
        if (isVisible(docH1s[i])) {
          var cand = stripHeadingPermalink(normSpaces(docH1s[i].innerText || docH1s[i].textContent || ''));
          if (cand.length >= 4 && cand.length <= 250) {
            rootH1 = cand;
            break;
          }
        }
      }
    }
    var docTitle = cleanDocumentTitle(document.title || '');
    var rdTitle = cleanDocumentTitle(readabilityTitle || '');

    // If og:title starts with rootH1 followed by multi-segment forum/site suffix (e.g. Discourse), prefer rootH1.
    if (rootH1 && rawOgTitle && rawOgTitle.toLowerCase().startsWith(rootH1.toLowerCase()) && rawOgTitle.length > rootH1.length + 10) {
      return rootH1;
    }

    var chosen = ogTitle || rootH1 || rdTitle || docTitle || normSpaces(document.title || '');
    if (rootH1 && ogTitle && ogTitle.length < 15 && rootH1.length > ogTitle.length) {
      chosen = rootH1;
    }
    if (!chosen) chosen = normSpaces(document.title || '');
    return chosen;
  }

  function findSemanticRoot(visibleBodyLen) {
    if (visibleBodyLen < 300) return null;
    for (var s = 0; s < SEMANTIC_SELECTORS.length; s++) {
      var sel = SEMANTIC_SELECTORS[s];
      var nodes = document.querySelectorAll(sel);
      var best = null;
      var bestLen = 0;
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!isVisible(el)) continue;
        if (sel === 'article' && nodes.length > 1 && looksLikeComment(el)) continue;
        // Prefilter with textContent before invoking layout-reflowing innerText.
        if ((el.textContent || '').length < 300) continue;
        var len = normSpaces(el.innerText || '').length;
        if (len > bestLen) {
          bestLen = len;
          best = el;
        }
      }
      if (best && bestLen >= 300 && bestLen >= 0.40 * visibleBodyLen) {
        return best;
      }
    }
    return null;
  }

  function stampAndMarkLiveDom(semanticRoot, visibleBodyLen, dropStats, isDiscussionSite) {
    var stamped = [];

    function mark(el, reason, precomputedLen) {
      el.setAttribute('data-x-drop', reason);
      stamped.push(el);
      var len = typeof precomputedLen === 'number'
        ? precomputedLen
        : normSpaces(el.textContent || '').length;
      dropStats[reason] = (dropStats[reason] || 0) + len;
    }

    function walk(el, insideRoot) {
      if (!el || el.nodeType !== 1) return;
      var tag = (el.tagName || '').toUpperCase();
      if (tag === 'HTML' || tag === 'HEAD') return;

      var isRoot = semanticRoot && el === semanticRoot;
      var nowInsideRoot = insideRoot || isRoot;
      var containsRoot = !nowInsideRoot && semanticRoot && el.contains(semanticRoot);

      if (tag !== 'BODY') {
        var st = window.getComputedStyle(el);

        // Stamp live layout display before cloning (keep inline-only tags like SUP/SUB inline).
        if (st && !INLINE_ONLY_TAGS.has(tag)) {
          var disp = st.display || '';
          if (
            disp === 'block' || disp === 'flex' || disp === 'grid' ||
            disp === 'list-item' || disp === 'table' || disp === 'table-row' ||
            disp === 'table-row-group' || disp === 'table-header-group' ||
            disp === 'table-footer-group' || disp === 'table-caption' ||
            disp === 'flow-root'
          ) {
            el.setAttribute('data-x-block', '1');
            stamped.push(el);
          } else if (
            disp === 'inline-block' || disp === 'inline-flex' ||
            disp === 'inline-grid' || disp === 'table-cell'
          ) {
            el.setAttribute('data-x-iblock', '1');
            stamped.push(el);
          }
        }

        if (!isRoot && !containsRoot) {
          // 1. Not rendered (handles display:none, visibility:hidden, closed <details>, inactive tabs)
          if (!isVisible(el)) {
            mark(el, 'hidden');
            return;
          }

          // 2. Never-prose tags
          if (NON_PROSE_TAGS.has(tag)) {
            mark(el, 'non-prose');
            return;
          }

          // Use cheap textContent length prefilter before calling innerText (avoids O(n*depth) reflows).
          var rawText = normSpaces(el.textContent || '');
          var rawLen = rawText.length;

          if (tag === 'BUTTON' && rawLen < 300) {
            mark(el, 'non-prose', rawLen);
            return;
          }
          if (tag === 'FORM' && rawLen < 600 && el.querySelector('input, textarea, select')) {
            mark(el, 'form', rawLen);
            return;
          }

          // 3. Overlays, modals, fixed/sticky bars.
          // Inside semanticRoot, preserve sticky elements (sticky section headers / TOCs).
          var isModal = el.matches('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
          var isFixed = st && st.position === 'fixed';
          var isStickyOutside = !nowInsideRoot && st && st.position === 'sticky';
          if (isModal || isFixed || isStickyOutside) {
            var ovLen = rawLen < 4000 ? normSpaces(el.innerText || '').length : rawLen;
            var modalCap = isModal ? 0.60 : 0.30;
            if (ovLen < 2000 && (visibleBodyLen === 0 || ovLen < modalCap * visibleBodyLen)) {
              mark(el, 'overlay', ovLen);
              return;
            }
          }

          // 4. Landmark chrome
          if (!nowInsideRoot) {
            if (el.matches('nav, footer, aside, [role="banner"], [role="navigation"], [role="contentinfo"], [role="complementary"], [role="search"]')) {
              mark(el, 'chrome', rawLen);
              return;
            }
            if (tag === 'HEADER') {
              var hasNav = !!el.querySelector('nav');
              var ld = getLinkDensity(el);
              if ((hasNav || ld > 0.35 || !hasLongProseParagraph(el, 80)) && rawLen < 1200) {
                mark(el, 'chrome', rawLen);
                return;
              }
            }
          } else {
            if (el.matches('nav, [role="navigation"], [role="search"]') && rawLen < 600 && getLinkDensity(el) > 0.45) {
              mark(el, 'inner-nav', rawLen);
              return;
            }
          }

          // 5. Comment sections on non-discussion sites
          var attrs = getAttrString(el);
          if (!isDiscussionSite && COMMENT_CONTAINER_RE.test(attrs) && rawLen < 0.65 * visibleBodyLen) {
            mark(el, 'comments', rawLen);
            return;
          }

          // 6. Class-agnostic Related Posts / link-grid pruning (e.g. windowslatest)
          if (isRelatedLinkGrid(el, rawLen)) {
            mark(el, 'link-grid', rawLen);
            return;
          }

          // 7. Bounded mid-article / sidebar boilerplate widgets
          if (rawLen > 0 && rawLen < 4000 && WIDGET_RE.test(attrs)) {
            var wVisLen = normSpaces(el.innerText || '').length;
            if (wVisLen > 0 && wVisLen < 1200) {
              var hasFormInput = !!el.querySelector('form, input[type="email"], input[type="text"], input[type="submit"]');
              var widgetLd = getLinkDensity(el);
              if (hasFormInput || widgetLd > 0.45 || (STRONG_WIDGET_RE.test(attrs) && wVisLen < 1000)) {
                mark(el, 'widget', wVisLen);
                return;
              }
            }
          }

          // 8. Standalone UI noise, photo credits, and trailing app promos
          if (rawLen > 0 && rawLen < 280 && !el.querySelector('pre, table, ul, ol')) {
            var elText = normSpaces(el.innerText || '');
            var elLen = elText.length;
            if (elLen > 0 && elLen < 120 && !el.querySelector('p')) {
              if (CREDIT_RE.test(elText) || UI_NOISE_RE.test(elText)) {
                mark(el, 'ui-noise', elLen);
                return;
              }
            } else if (elLen > 0 && elLen < 260 && TRAILING_PROMO_RE.test(elText)) {
              mark(el, 'ui-noise', elLen);
              return;
            }
          }

          // 9. Strip Discourse click-count badges (e.g. <span class="badge badge-notification clicks">3.7k</span>)
          if (tag === 'SPAN' && rawLen <= 10 && /badge-notification|clicks/i.test(attrs)) {
            mark(el, 'ui-noise', rawLen);
            return;
          }
        }
      }

      var children = el.children;
      for (var i = 0; i < children.length; i++) {
        walk(children[i], nowInsideRoot);
      }
    }

    try {
      if (semanticRoot) {
        semanticRoot.setAttribute('data-x-root', '1');
        stamped.push(semanticRoot);
      }

      walk(document.body, false);

      var clonedDoc = document.cloneNode(true);
      var toDrop = clonedDoc.querySelectorAll('[data-x-drop]');
      for (var d = 0; d < toDrop.length; d++) {
        if (toDrop[d].parentNode) {
          toDrop[d].parentNode.removeChild(toDrop[d]);
        }
      }
      return clonedDoc;
    } finally {
      for (var c = 0; c < stamped.length; c++) {
        stamped[c].removeAttribute('data-x-drop');
        stamped[c].removeAttribute('data-x-block');
        stamped[c].removeAttribute('data-x-iblock');
        stamped[c].removeAttribute('data-x-root');
      }
    }
  }

  function isBlockEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (INLINE_ONLY_TAGS.has(el.tagName)) return false;
    if (el.getAttribute('data-x-block') === '1') return true;
    return BLOCK_TAGS.has(el.tagName);
  }

  function isInlineBlockEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute('data-x-iblock') === '1') return true;
    return INLINE_BLOCK_TAGS.has(el.tagName);
  }

  function stripHeadingPermalink(text) {
    return (text || '').replace(/\\s+[#¶§🔗]+$/u, '').trim();
  }

  function serializeInline(node) {
    var out = '';
    function visit(n) {
      if (!n) return;
      if (n.nodeType === 3) {
        var txt = (n.nodeValue || '').replace(/[\\u00A0\\u200B-\\u200D\\uFEFF]/g, ' ').replace(/[ \\t\\r\\n]+/g, ' ');
        if (!txt) return;
        if (txt === ' ' && (!out || /[\\s\\n]$/.test(out))) return;
        out += txt;
        return;
      }
      if (n.nodeType !== 1) return;
      var tag = (n.tagName || '').toUpperCase();
      if (NON_PROSE_TAGS.has(tag)) return;
      if (tag === 'A' && (n.matches('.anchor, .headerlink, .heading-anchor, [aria-label*="permalink" i]') || /^[#¶§🔗]+$/.test(normSpaces(n.textContent || '')))) {
        return;
      }
      if (tag === 'BR') {
        out = out.replace(/[ \\t]+$/, '') + '\\n';
        return;
      }
      var sep = isBlockEl(n) ? '\\n' : (isInlineBlockEl(n) ? ' ' : '');
      if (sep && out && !/[\\s\\n]$/.test(out)) {
        out += sep;
      }
      for (var c = n.firstChild; c; c = c.nextSibling) {
        visit(c);
      }
      if (sep && out && !/[\\s\\n]$/.test(out)) {
        out += sep;
      }
    }
    visit(node);
    return out.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n[ \\t]+/g, '\\n').trim();
  }

  function serializeTable(tableEl) {
    var rows = tableEl.rows ? Array.prototype.slice.call(tableEl.rows) : [];
    if (rows.length === 0) return '';
    // Treat single-column layout tables as normal block containers.
    var maxCols = 0;
    for (var r = 0; r < rows.length; r++) {
      var cellCount = rows[r].cells ? rows[r].cells.length : 0;
      if (cellCount > maxCols) maxCols = cellCount;
    }
    if (maxCols <= 1) {
      return serializeNode(tableEl, true);
    }

    var lines = [];
    for (var i = 0; i < rows.length; i++) {
      var cells = rows[i].cells;
      var parts = [];
      for (var j = 0; j < cells.length; j++) {
        var cellText = serializeInline(cells[j]).replace(/\\n+/g, ' ').trim();
        parts.push(cellText);
      }
      var rowLine = parts.join(' | ').trim();
      if (rowLine && rowLine.replace(/[|\\s]/g, '').length > 0) {
        lines.push(rowLine);
      }
    }
    return lines.join('\\n');
  }

  function serializePre(preNode) {
    var out = '';
    function collect(n) {
      if (!n) return;
      if (n.nodeType === 3) {
        out += n.nodeValue || '';
        return;
      }
      if (n.nodeType !== 1) return;
      if (n.tagName === 'BR') {
        out += '\\n';
        return;
      }
      var isLineBlock = n.tagName === 'DIV' || n.tagName === 'P';
      if (isLineBlock && out && !out.endsWith('\\n')) out += '\\n';
      for (var c = n.firstChild; c; c = c.nextSibling) {
        collect(c);
      }
      if (isLineBlock && out && !out.endsWith('\\n')) out += '\\n';
    }
    collect(preNode);
    return out.replace(/\\r\\n?/g, '\\n').replace(/^\\n+|\\n+$/g, '');
  }

  function serializeNode(rootNode, childrenOnly) {
    if (!rootNode) return '';
    var parts = [];

    function pushBlock(text) {
      var trimmed = (text || '').trim();
      if (!trimmed) return;
      if (parts.length > 0 && !parts[parts.length - 1].endsWith('\\n\\n')) {
        parts.push('\\n\\n');
      }
      parts.push(trimmed);
      parts.push('\\n\\n');
    }

    function collectListItems(container, ordered, listLines, state) {
      for (var ch = container.firstChild; ch; ch = ch.nextSibling) {
        if (ch.nodeType !== 1) continue;
        if (ch.tagName === 'LI') {
          state.idx++;
          var liText = serializeNode(ch, true).replace(/\\n{2,}/g, '\\n').trim();
          if (liText) {
            var prefix = ordered ? (state.idx + '. ') : '- ';
            listLines.push(prefix + liText.replace(/\\n/g, '\\n  '));
          }
        } else if (ch.tagName !== 'UL' && ch.tagName !== 'OL') {
          collectListItems(ch, ordered, listLines, state);
        }
      }
    }

    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        var val = (node.nodeValue || '').replace(/[\\u00A0\\u200B-\\u200D\\uFEFF]/g, ' ').replace(/[ \\t\\r\\n]+/g, ' ');
        if (!val) return;
        if (val === ' ') {
          if (parts.length === 0 || /[\\s\\n]$/.test(parts[parts.length - 1])) return;
        }
        parts.push(val);
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = (node.tagName || '').toUpperCase();
      if (NON_PROSE_TAGS.has(tag)) return;

      if (tag === 'BR') {
        parts.push('\\n');
        return;
      }
      if (tag === 'HR') {
        pushBlock('---');
        return;
      }
      if (tag === 'PRE') {
        var raw = serializePre(node);
        if (raw) {
          pushBlock('\`\`\`\\n' + raw + '\\n\`\`\`');
        }
        return;
      }
      if (tag === 'TABLE') {
        var tbl = serializeTable(node);
        if (tbl) pushBlock(tbl);
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        var level = parseInt(tag.charAt(1), 10);
        var heading = stripHeadingPermalink(serializeInline(node).replace(/\\n+/g, ' ').trim());
        if (heading) {
          pushBlock('#'.repeat(level) + ' ' + heading);
        }
        return;
      }
      if (tag === 'BLOCKQUOTE') {
        var bq = serializeNode(node, true);
        if (bq) {
          var quoted = bq.split('\\n').map(function (l) {
            return l.trim() ? '> ' + l : '>';
          }).join('\\n');
          pushBlock(quoted);
        }
        return;
      }
      if (tag === 'UL' || tag === 'OL') {
        var listLines = [];
        collectListItems(node, tag === 'OL', listLines, { idx: 0 });
        if (listLines.length > 0) {
          pushBlock(listLines.join('\\n'));
        }
        return;
      }

      // Phrasing elements styled as block (e.g. display:block <span> inside prose) emit a single space
      // inside inline contexts rather than splitting sentences across blank lines.
      var isPhrasingBlock = (tag === 'SPAN' || tag === 'A') && node.getAttribute('data-x-block') === '1';
      var block = !isPhrasingBlock && isBlockEl(node);
      var iblock = isPhrasingBlock || (!block && isInlineBlockEl(node));

      if (block) {
        if (parts.length > 0 && !parts[parts.length - 1].endsWith('\\n')) {
          parts.push('\\n\\n');
        }
      } else if (iblock) {
        if (parts.length > 0 && !/[\\s\\n]$/.test(parts[parts.length - 1])) {
          parts.push(' ');
        }
      }

      for (var c = node.firstChild; c; c = c.nextSibling) {
        walk(c);
      }

      if (block) {
        if (parts.length > 0 && !parts[parts.length - 1].endsWith('\\n')) {
          parts.push('\\n\\n');
        }
      } else if (iblock) {
        if (parts.length > 0 && !/[\\s\\n]$/.test(parts[parts.length - 1])) {
          parts.push(' ');
        }
      }
    }

    if (childrenOnly) {
      for (var rootChild = rootNode.firstChild; rootChild; rootChild = rootChild.nextSibling) {
        walk(rootChild);
      }
    } else {
      walk(rootNode);
    }

    var joined = parts.join('');
    var segments = joined.split(/(\`\`\`\\n[\\s\\S]*?\\n\`\`\`)/g);
    for (var s = 0; s < segments.length; s++) {
      if (segments[s].startsWith('\`\`\`\\n')) continue;
      segments[s] = segments[s]
        .replace(/[ \\t]+\\n/g, '\\n')
        .replace(/\\n[ \\t]+/g, '\\n')
        .replace(/[ \\t]{2,}/g, ' ')
        .replace(/(?:\\n*---\\n*){2,}/g, '\\n\\n---\\n\\n')
        .replace(/\\n{3,}/g, '\\n\\n');
    }
    return segments
      .join('')
      .replace(/^(\\s*---\\s*)+/, '')
      .replace(/(\\s*---\\s*)+$/, '')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();
  }

  function isSafeUrl(url) {
    var trimmed = (url || '').trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('#') || trimmed.startsWith('/')) return true;
    try {
      var u = new URL(trimmed, window.location.href);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  // Strict tag & attribute allowlist sanitizer running inside an inert HTML document.
  function sanitizeHtml(rootNode) {
    if (!rootNode) return '';
    var inertDoc = document.implementation.createHTMLDocument('');
    var outRoot = inertDoc.createElement('div');

    function copySafe(src, dst) {
      for (var ch = src.firstChild; ch; ch = ch.nextSibling) {
        if (ch.nodeType === 3) {
          dst.appendChild(inertDoc.createTextNode(ch.nodeValue || ''));
        } else if (ch.nodeType === 1) {
          var tag = (ch.tagName || '').toUpperCase();
          if (NON_PROSE_TAGS.has(tag)) continue;
          if (ALLOWED_HTML_TAGS.has(tag)) {
            var el = inertDoc.createElement(tag.toLowerCase());
            var attrs = ch.attributes;
            for (var a = 0; a < attrs.length; a++) {
              var name = attrs[a].name.toLowerCase();
              if (!ALLOWED_HTML_ATTRS.has(name)) continue;
              var val = attrs[a].value;
              if ((name === 'href' || name === 'src') && !isSafeUrl(val)) continue;
              el.setAttribute(name, val);
            }
            copySafe(ch, el);
            dst.appendChild(el);
          } else {
            // Unwrap disallowed layout/custom wrapper tags while keeping safe text/children.
            copySafe(ch, dst);
          }
        }
      }
    }

    copySafe(rootNode, outRoot);
    return outRoot.innerHTML.trim();
  }

  function computeProseCoverage(baselineText, candidateText) {
    var blocks = (baselineText || '').split(/\\n\\n+/);
    var proseBlocks = [];
    var totalProseChars = 0;

    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i].trim();
      if (!b || b.startsWith('#')) continue;
      var words = b.split(/\\s+/).filter(Boolean).length;
      if (b.length >= 100 && words >= 15) {
        proseBlocks.push(b);
        totalProseChars += b.length;
      }
    }

    if (proseBlocks.length < 1 || totalProseChars < 500) {
      return null;
    }

    var normCand = (candidateText || '').toLowerCase().replace(/\\s+/g, '');
    var coveredChars = 0;
    for (var j = 0; j < proseBlocks.length; j++) {
      var normBlock = proseBlocks[j].toLowerCase().replace(/\\s+/g, '');
      var sampleLen = Math.min(60, Math.floor(normBlock.length * 0.6));
      if (sampleLen < 20) continue;
      var midStart = Math.max(0, Math.floor((normBlock.length - sampleLen) / 2));
      var midSample = normBlock.slice(midStart, midStart + sampleLen);
      var headSample = normBlock.slice(0, sampleLen);
      if (normCand.indexOf(midSample) !== -1 || normCand.indexOf(headSample) !== -1) {
        coveredChars += proseBlocks[j].length;
      }
    }

    return Number((coveredChars / totalProseChars).toFixed(3));
  }

  function trySiteAdapter(targetUrl, visibleBodyLen) {
    var parsedUrl;
    try {
      parsedUrl = new URL(targetUrl || window.location.href);
    } catch (e) {
      return null;
    }
    var host = parsedUrl.hostname.toLowerCase();
    var segments = parsedUrl.pathname.split('/').filter(Boolean);

    // 1. GitHub repository root: github.com/<org>/<repo>
    if (host === 'github.com' && segments.length === 2) {
      var readme = document.querySelector('article.markdown-body, #readme article');
      var about = '';
      var aboutEl = document.querySelector('[itemprop="about"], .BorderGrid-cell p.f4');
      if (aboutEl && isVisible(aboutEl)) {
        about = normSpaces(aboutEl.innerText || '');
      }
      if (!about) {
        about = extractMeta(['meta[name="description"]', 'meta[property="og:description"]']);
      }
      about = about.replace(/\\s*Contribute to [^\\s]+ development by creating an account on GitHub\\.?$/i, '').trim();

      if (readme && isVisible(readme)) {
        var readmeClone = readme.cloneNode(true);
        var anchors = readmeClone.querySelectorAll('a.anchor');
        for (var a = 0; a < anchors.length; a++) {
          if (anchors[a].parentNode) anchors[a].parentNode.removeChild(anchors[a]);
        }
        var bodyText = serializeNode(readmeClone);
        var fullText = about && !bodyText.toLowerCase().includes(about.toLowerCase().slice(0, 40))
          ? about + '\\n\\n' + bodyText
          : bodyText;
        var ghTitle = cleanDocumentTitle(document.title || (segments[0] + '/' + segments[1]))
          .replace(/^GitHub\\s*[-–—:]\\s*/i, '')
          .trim();
        return {
          title: ghTitle,
          text: fullText.trim(),
          html: sanitizeHtml(readmeClone),
          status: fullText.trim() ? 'ok' : 'empty',
          extractor: 'github-repo',
          visible_chars: visibleBodyLen,
          baseline_chars: fullText.trim().length,
          recall: 1,
          prose_coverage: 1,
          flags: fullText.trim().length < 400 ? ['short_ok'] : [],
          drop_stats: {}
        };
      }
    }

    // 2. GitHub issue / PR / discussion
    if (host === 'github.com' && segments.length >= 4 && (segments[2] === 'issues' || segments[2] === 'pull' || segments[2] === 'discussions')) {
      var commentNodes = document.querySelectorAll('.js-comment-body, .comment-body, .markdown-body');
      var seen = new Set();
      var chunks = [];
      var htmlChunks = [];
      var totalLen = 0;
      var CAP = 48000;
      for (var c = 0; c < commentNodes.length; c++) {
        var cn = commentNodes[c];
        if (!isVisible(cn)) continue;
        var dup = false;
        seen.forEach(function (prev) {
          if (prev.contains(cn) || cn.contains(prev)) dup = true;
        });
        if (dup) continue;
        seen.add(cn);
        var txt = serializeNode(cn);
        if (!txt) continue;
        var container = cn.closest('.timeline-comment, .discussion-comment, .js-comment-container, .comment, [data-testid="discussion-comment"], .js-timeline-item');
        var authorEl = container ? container.querySelector('a.author, .author, [data-hovercard-type="user"]') : null;
        var author = authorEl ? normSpaces(authorEl.textContent || '') : '';
        var entry = author ? ('[' + author + ']\\n' + txt) : txt;
        if (totalLen + entry.length > CAP && chunks.length > 0) break;
        chunks.push(entry);
        htmlChunks.push((author ? '<p><strong>' + escapeHtml(author) + '</strong></p>' : '') + sanitizeHtml(cn));
        totalLen += entry.length;
      }
      if (chunks.length > 0) {
        var discTitle = extractHeadline(document.body, '').replace(/^GitHub\\s*[-–—:]\\s*/i, '').trim();
        return {
          title: discTitle,
          text: chunks.join('\\n\\n---\\n\\n'),
          html: htmlChunks.join('\\n<hr/>\\n'),
          status: 'ok',
          extractor: 'github-discussion',
          visible_chars: visibleBodyLen,
          baseline_chars: totalLen,
          recall: 1,
          prose_coverage: 1,
          flags: totalLen >= CAP ? ['comment_budget_capped'] : [],
          drop_stats: {}
        };
      }
    }

    // 3. Hacker News item DOM fallback
    if (host === 'news.ycombinator.com' && parsedUrl.pathname === '/item') {
      var parts = [];
      var htmlParts = [];
      var hnCap = 24000;
      var acc = 0;
      var topText = document.querySelector('.toptext');
      if (topText && isVisible(topText)) {
        var opTxt = serializeNode(topText);
        if (opTxt) {
          parts.push(opTxt);
          htmlParts.push(sanitizeHtml(topText));
          acc += opTxt.length;
        }
      }
      var comments = document.querySelectorAll('tr.athing.comtr');
      for (var k = 0; k < comments.length; k++) {
        var row = comments[k];
        var commText = row.querySelector('.commtext');
        if (!commText || !isVisible(commText)) continue;
        var cloneComm = commText.cloneNode(true);
        var replyDivs = cloneComm.querySelectorAll('.reply');
        for (var r = 0; r < replyDivs.length; r++) {
          if (replyDivs[r].parentNode) replyDivs[r].parentNode.removeChild(replyDivs[r]);
        }
        var cTxt = serializeNode(cloneComm);
        if (!cTxt) continue;
        var userEl = row.querySelector('a.hnuser');
        var user = userEl ? normSpaces(userEl.textContent || '') : 'anon';
        var block = '[' + user + '] ' + cTxt;
        if (acc + block.length > hnCap && parts.length > 0) break;
        parts.push(block);
        htmlParts.push('<p><strong>' + escapeHtml(user) + ':</strong></p>' + sanitizeHtml(cloneComm));
        acc += block.length;
      }
      if (parts.length > 0) {
        return {
          title: cleanDocumentTitle(document.title || ''),
          text: parts.join('\\n\\n'),
          html: htmlParts.join('\\n'),
          status: 'ok',
          extractor: 'hn-dom',
          visible_chars: visibleBodyLen,
          baseline_chars: acc,
          recall: 1,
          prose_coverage: 1,
          flags: acc >= hnCap ? ['comment_budget_capped'] : [],
          drop_stats: {}
        };
      }
    }

    return null;
  }

  function runGenericExtraction(targetUrl, visibleBodyLen, flags) {
    var dropStats = {};
    var semanticRoot = findSemanticRoot(visibleBodyLen);
    var clonedDoc = stampAndMarkLiveDom(semanticRoot, visibleBodyLen, dropStats, false);

    var clonedRoot = clonedDoc.querySelector('[data-x-root="1"]');
    var baselineNode = clonedRoot || clonedDoc.body;
    var baselineText = serializeNode(baselineNode);
    var baselineLen = baselineText.length;
    var baselineLinkDensity = getLinkDensity(baselineNode);

    // Short / card / legacy pages: scorers drop real content here, so serialize pruned baseline directly.
    if (baselineLen > 0 && baselineLen < 1500) {
      var titleShort = extractHeadline(semanticRoot || document.body, '');
      var desc = extractMeta(['meta[property="og:description"]', 'meta[name="description"]']);
      var finalShort = baselineText;
      if (desc && desc.length >= 30 && !baselineText.toLowerCase().includes(desc.toLowerCase().slice(0, 40))) {
        finalShort = desc + '\\n\\n' + baselineText;
        flags.push('prepended_meta_description');
      }
      return {
        title: titleShort,
        text: finalShort,
        html: sanitizeHtml(baselineNode),
        status: 'ok',
        extractor: 'short-page',
        visible_chars: visibleBodyLen,
        baseline_chars: baselineLen,
        recall: 1,
        prose_coverage: 1,
        flags: flags,
        drop_stats: dropStats
      };
    }

    // Standard pages: run @mozilla/readability on pruned scope + enforce prose-coverage recall guard.
    var rdResult = null;
    var rdText = '';
    var rdHtml = '';
    if (typeof window.Readability === 'function') {
      try {
        var rdDoc;
        if (clonedRoot) {
          rdDoc = document.implementation.createHTMLDocument(document.title || '');
          var headMetas = clonedDoc.head ? clonedDoc.head.querySelectorAll('title, meta, base') : [];
          for (var m = 0; m < headMetas.length; m++) {
            rdDoc.head.appendChild(rdDoc.importNode(headMetas[m], true));
          }
          rdDoc.body.appendChild(rdDoc.importNode(clonedRoot, true));
        } else {
          // Clone before Readability so baselineNode remains intact if the recall guard falls back.
          rdDoc = clonedDoc.cloneNode(true);
        }
        rdResult = new window.Readability(rdDoc, {
          charThreshold: 100,
          serializer: function (el) { return el; }
        }).parse();
        if (rdResult && rdResult.content) {
          // serializer returns the parsed DOM element directly (no innerHTML re-parse; safe under Trusted Types CSP).
          rdText = serializeNode(rdResult.content);
          rdHtml = sanitizeHtml(rdResult.content);
        }
      } catch (e) {
        flags.push('readability_error');
      }
    }

    var recall = baselineLen > 0 ? Number((rdText.length / baselineLen).toFixed(3)) : null;
    var proseCoverage = computeProseCoverage(baselineText, rdText);
    var useReadability = false;
    if (rdText.length >= 150) {
      if (proseCoverage !== null) {
        if (proseCoverage >= 0.80 && (recall === null || recall >= 0.30)) {
          useReadability = true;
        } else {
          flags.push('recall_fallback');
        }
      } else if (recall === null || recall >= 0.70) {
        useReadability = true;
      } else if (!clonedRoot && baselineLinkDensity > 0.35) {
        useReadability = true;
        flags.push('accepted_low_recall_high_link_density');
      } else {
        flags.push('recall_fallback');
      }
    } else if (baselineLen > 0) {
      flags.push('readability_empty_fallback');
    }

    var finalText = useReadability ? rdText : baselineText;
    var finalHtml = useReadability ? rdHtml : sanitizeHtml(baselineNode);
    var extractorName = useReadability
      ? 'readability'
      : (clonedRoot ? 'semantic-root' : 'pruned-body');
    var title = extractHeadline(semanticRoot || document.body, rdResult ? rdResult.title : '');

    // Avoid repeating identical headline as the very first line if it starts with "# <title>".
    if (title && finalText) {
      var firstNl = finalText.indexOf('\\n');
      var firstLine = (firstNl === -1 ? finalText : finalText.slice(0, firstNl)).replace(/^#+\\s*/, '').trim();
      if (firstLine && firstLine.toLowerCase() === title.toLowerCase() && firstNl !== -1) {
        var rest = finalText.slice(firstNl).trim();
        if (rest.length >= 100) {
          finalText = rest;
        }
      }
    }

    return {
      title: title,
      text: finalText,
      html: finalHtml,
      status: finalText ? 'ok' : 'empty',
      extractor: extractorName,
      visible_chars: visibleBodyLen,
      baseline_chars: baselineLen,
      recall: recall,
      prose_coverage: proseCoverage,
      flags: flags,
      drop_stats: dropStats
    };
  }

  window.__digestExtractPage = function (options) {
    var targetUrl = (options && options.url) || window.location.href;
    var visibleBodyText = normSpaces(document.body ? (document.body.innerText || '') : '');
    var visibleBodyLen = visibleBodyText.length;

    var interstitial = detectInterstitial(visibleBodyText);
    if (interstitial) {
      return {
        title: normSpaces(document.title || ''),
        text: '',
        html: '',
        status: interstitial,
        extractor: interstitial,
        visible_chars: visibleBodyLen,
        baseline_chars: 0,
        recall: null,
        prose_coverage: null,
        flags: [interstitial === 'blocked' ? 'challenge_detected' : 'soft_404_detected'],
        drop_stats: {}
      };
    }

    var adapted = trySiteAdapter(targetUrl, visibleBodyLen);
    if (adapted) return adapted;

    var flags = [];
    var result = runGenericExtraction(targetUrl, visibleBodyLen, flags);

    // Closed <details> adaptive rule: only open when visible extract is very sparse (<500 chars,
    // e.g. FAQ/accordion pages) and hidden details stay within a modest budget (<20KB).
    if (result.text.length < 500) {
      var closedDetails = Array.prototype.slice.call(document.querySelectorAll('details:not([open])'));
      if (closedDetails.length > 0) {
        var hiddenDetailsChars = 0;
        for (var i = 0; i < closedDetails.length; i++) {
          hiddenDetailsChars += normSpaces(closedDetails[i].textContent || '').length;
        }
        if (hiddenDetailsChars > 100 && hiddenDetailsChars < 20000) {
          for (var j = 0; j < closedDetails.length; j++) {
            closedDetails[j].setAttribute('open', '');
          }
          try {
            var reopenedBodyLen = normSpaces(document.body ? (document.body.innerText || '') : '').length;
            var reopenedFlags = flags.concat(['opened_details']);
            var reopened = runGenericExtraction(targetUrl, reopenedBodyLen, reopenedFlags);
            if (reopened.text.length > result.text.length) {
              result = reopened;
            }
          } finally {
            for (var k = 0; k < closedDetails.length; k++) {
              closedDetails[k].removeAttribute('open');
            }
          }
        }
      }
    }

    return result;
  };
})();
`;
