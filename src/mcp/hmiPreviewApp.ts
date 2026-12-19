/**
 * Inline MCP App Resource (`ui://haiwell/hmi-preview`) for interactive industrial
 * HMI SVG inspection inside MCP Apps-capable clients (Claude Desktop, Cursor, VS Code).
 *
 * Security invariants:
 * - Zero external network/script origins in `_meta.ui.csp`
 * - SVG markup is parsed via DOMParser and stripped of any active elements/attributes
 *   (`<script>`, `<iframe>`, `<foreignObject>`, `on*`, `javascript:`) before mounting
 */

export const HMI_PREVIEW_APP_URI = 'ui://haiwell/hmi-preview';
export const HMI_PREVIEW_APP_MIME = 'text/html;profile=mcp-app';

export const HMI_PREVIEW_APP_META = {
  ui: {
    prefersBorder: true,
    csp: {
      connectDomains: [] as string[],
      resourceDomains: [] as string[],
      frameDomains: [] as string[],
    },
    permissions: {},
  },
} as const;

export function buildHmiPreviewAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
  <title>Haiwell HMI Spatial Preview</title>
  <style>
    :root {
      --bg: #0f172a;
      --bar: #1e293b;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --ok: #22c55e;
      --warn: #f59e0b;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "IBM Plex Sans", "Segoe UI", sans-serif;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      background: var(--bar);
      border-bottom: 1px solid var(--border);
      font-size: 12px;
      flex-shrink: 0;
    }
    .title-group {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .title {
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .status {
      font-family: ui-monospace, "IBM Plex Mono", Menlo, monospace;
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 3px;
      background: #0b1220;
      border: 1px solid var(--border);
      color: var(--ok);
    }
    .status.warn { color: var(--warn); }
    .controls {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    button {
      background: #0f172a;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 4px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); color: var(--accent); }
    button.active { background: #0c4a6e; border-color: var(--accent); }
    main {
      flex: 1;
      overflow: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 12px;
      background: radial-gradient(circle at 1px 1px, #1e293b 1px, transparent 0);
      background-size: 16px 16px;
    }
    #stage {
      transform-origin: top left;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      border: 1px solid var(--border);
      background: #ffffff;
      line-height: 0;
    }
    #stage svg { display: block; max-width: 100%; height: auto; }
    #stage.zoom-fixed svg { max-width: none; }
    #stage [data-type] { cursor: pointer; }
    #stage [data-selected="true"] { outline: 2px solid var(--accent); }
    .empty {
      color: var(--muted);
      font-size: 13px;
      text-align: center;
      padding: 28px;
      max-width: 420px;
      line-height: 1.5;
    }
    footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 6px 12px;
      background: var(--bar);
      border-top: 1px solid var(--border);
      font-family: ui-monospace, "IBM Plex Mono", Menlo, monospace;
      font-size: 11px;
      color: var(--muted);
      flex-shrink: 0;
    }
    #inspector strong { color: var(--text); }
  </style>
</head>
<body>
  <header>
    <div class="title-group">
      <span class="title" id="screenTitle">Haiwell HMI Spatial Preview</span>
      <span class="status" id="auditStatus">READY</span>
    </div>
    <div class="controls">
      <button type="button" id="btnFit" class="active">Fit</button>
      <button type="button" id="btn100">100%</button>
      <button type="button" id="btn150">150%</button>
    </div>
  </header>
  <main id="viewport">
    <div class="empty" id="emptyState">
      Waiting for Haiwell HMI tool result...<br />
      Click any rendered widget to inspect its ID, widget type, and bound PLC tag.
    </div>
    <div id="stage" hidden></div>
  </main>
  <footer>
    <div id="inspector">Select a widget on the HMI screen to inspect PLC tag bindings.</div>
    <div id="dimensions">—</div>
  </footer>
  <script>
    (function () {
      var SAFE_TAGS = new Set([
        'svg','g','defs','title','desc','symbol','use',
        'path','rect','circle','ellipse','line','polyline','polygon',
        'text','tspan','lineargradient','radialgradient','stop',
        'clippath','mask','marker','pattern','filter',
        'fegaussianblur','feoffset','feblend','fedropshadow','fecolormatrix'
      ]);

      var stage = document.getElementById('stage');
      var emptyState = document.getElementById('emptyState');
      var screenTitle = document.getElementById('screenTitle');
      var auditStatus = document.getElementById('auditStatus');
      var inspector = document.getElementById('inspector');
      var dimensions = document.getElementById('dimensions');
      var btnFit = document.getElementById('btnFit');
      var btn100 = document.getElementById('btn100');
      var btn150 = document.getElementById('btn150');

      function setZoom(mode) {
        [btnFit, btn100, btn150].forEach(function (b) { b.classList.remove('active'); });
        if (mode === 'fit') {
          btnFit.classList.add('active');
          stage.classList.remove('zoom-fixed');
          stage.style.transform = 'scale(1)';
        } else if (mode === '100') {
          btn100.classList.add('active');
          stage.classList.add('zoom-fixed');
          stage.style.transform = 'scale(1)';
        } else {
          btn150.classList.add('active');
          stage.classList.add('zoom-fixed');
          stage.style.transform = 'scale(1.5)';
        }
      }

      btnFit.addEventListener('click', function () { setZoom('fit'); });
      btn100.addEventListener('click', function () { setZoom('100'); });
      btn150.addEventListener('click', function () { setZoom('150'); });

      function sanitizeSvgTree(node) {
        if (node.nodeType !== 1) return;
        var tag = node.localName ? node.localName.toLowerCase() : '';
        if (!SAFE_TAGS.has(tag)) {
          node.remove();
          return;
        }
        var attrs = Array.prototype.slice.call(node.attributes || []);
        attrs.forEach(function (attr) {
          var name = attr.name.toLowerCase();
          var val = (attr.value || '').replace(/\\s+/g, '').toLowerCase();
          if (name.indexOf('on') === 0 || name === 'style' || val.indexOf('javascript:') >= 0 || val.indexOf('vbscript:') >= 0 || val.indexOf('data:') >= 0) {
            node.removeAttribute(attr.name);
          }
          if ((name === 'href' || name === 'xlink:href') && !/^#[a-zA-Z_][a-zA-Z0-9_.-]*$/.test((attr.value || '').trim())) {
            node.removeAttribute(attr.name);
          }
        });
        Array.prototype.slice.call(node.children || []).forEach(sanitizeSvgTree);
      }

      function mountSvg(svgMarkup, meta) {
        if (typeof svgMarkup !== 'string' || svgMarkup.length > 2 * 1024 * 1024) return;
        var parser = new DOMParser();
        var doc = parser.parseFromString(svgMarkup, 'image/svg+xml');
        var root = doc.documentElement;
        if (!root || root.localName.toLowerCase() !== 'svg') return;
        sanitizeSvgTree(root);

        var imported = document.importNode(root, true);
        stage.textContent = '';
        stage.appendChild(imported);
        stage.hidden = false;
        emptyState.hidden = true;

        var w = imported.getAttribute('width') || '?';
        var h = imported.getAttribute('height') || '?';
        dimensions.textContent = w + ' × ' + h + ' px';
        if (meta && meta.screenName) {
          screenTitle.textContent = String(meta.screenName);
        }
        if (meta && typeof meta.collisions === 'number') {
          auditStatus.textContent = meta.collisions === 0 ? '0 COLLISIONS' : meta.collisions + ' COLLISIONS';
          auditStatus.className = meta.collisions === 0 ? 'status' : 'status warn';
        }

        imported.addEventListener('click', function (ev) {
          var el = ev.target && ev.target.closest ? ev.target.closest('g[data-type]') : null;
          if (!el) return;
          Array.prototype.slice.call(imported.querySelectorAll('[data-selected="true"]')).forEach(function (prev) {
            prev.removeAttribute('data-selected');
          });
          el.setAttribute('data-selected', 'true');
          var id = el.getAttribute('id') || 'unknown';
          var type = el.getAttribute('data-type') || 'WIDGET';
          var tag = el.getAttribute('data-tag') || '(unbound)';
          inspector.textContent = 'Widget: ' + id + ' | Type: ' + type + ' | Tag: ' + tag;
        });
      }

      function extractPayload(data) {
        if (!data || typeof data !== 'object') return null;
        var inner = data.data && typeof data.data === 'object' ? data.data : data;
        var svg = typeof inner.svg === 'string'
          ? inner.svg
          : (typeof inner.svgPreview === 'string' ? inner.svgPreview : null);
        return {
          svg: svg,
          screenName: inner.screenName || (inner.screen && inner.screen.name) || inner.name || 'HMI Screen',
          collisions: inner.validation && Array.isArray(inner.validation.collisions) ? inner.validation.collisions.length : undefined,
        };
      }

      window.addEventListener('message', function (event) {
        if (window.parent !== window && event.source !== window.parent) return;
        var msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.method === 'ui/notifications/tool-result' && msg.params) {
          var structured = msg.params.structuredContent || msg.params.result || msg.params;
          var extracted = extractPayload(structured);
          if (extracted && extracted.svg) {
            mountSvg(extracted.svg, extracted);
          } else if (extracted) {
            screenTitle.textContent = String(extracted.screenName);
            emptyState.textContent = 'HMI screen "' + extracted.screenName + '" updated. Call haiwell_hmi_screen_render_svg with inline:true to preview SVG inline.';
          }
        }
      });

      // Notify MCP Apps host that the view is ready
      try {
        window.parent.postMessage({
          jsonrpc: '2.0',
          id: 1,
          method: 'ui/initialize',
          params: {
            appInfo: { name: 'haiwell-hmi-preview', version: '1.0.0' },
            appCapabilities: {},
            protocolVersion: '2026-01-26'
          }
        }, '*');
      } catch (_err) {
        // Standalone preview outside host iframe
      }
    })();
  </script>
</body>
</html>`;
}
