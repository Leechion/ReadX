//! 注入到主窗口 / Alt 快捷轮盘 / 桌面宠物 WebView2 的完整前端桥接脚本
//! 1:1 对齐 apps/desktop/src/preload.ts 暴露的全部 8 组全局桥接对象

pub fn build_window_init_script(token: &str, role: &str) -> String {
    let token_json = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into());
    let role_json = serde_json::to_string(role).unwrap_or_else(|_| "\"main\"".into());
    let ver_json = serde_json::to_string(env!("CARGO_PKG_VERSION")).unwrap_or_else(|_| "\"2.5.4\"".into());
    let is_main = role == "main";
    let custom_titlebar = cfg!(windows);
    let log_errors = role == "main" || role == "dock";

    format!(
        r#"(function() {{
  if (window.__CBCT_V2__) return;
  var _token = {token_json};
  var _role = {role_json};
  var _appVersion = {ver_json};

  Object.defineProperty(window, '__CBCT_V2__', {{
    value: Object.freeze({{
      apiBase: '',
      token: _token,
      getApiBase: function() {{ return ''; }},
      getToken: function() {{ return _token; }}
    }}),
    configurable: false,
    writable: false
  }});

  var _ipcPending = Object.create(null);
  var _ipcSeq = 1;
  var _listeners = Object.create(null);

  window.__READX_RUST_IPC_RESOLVE__ = function(id, value) {{
    var entry = _ipcPending[id];
    if (!entry) return;
    delete _ipcPending[id];
    entry.resolve(value);
  }};

  window.__READX_RUST_EMIT__ = function(channel, payload) {{
    var arr = _listeners[channel];
    if (!arr || !arr.length) return;
    for (var i = 0; i < arr.length; i++) {{
      try {{ arr[i](payload); }} catch (_e) {{}}
    }}
  }};

  function onChannel(channel, cb) {{
    if (!_listeners[channel]) _listeners[channel] = [];
    _listeners[channel].push(cb);
    return function() {{
      var arr = _listeners[channel];
      if (!arr) return;
      var idx = arr.indexOf(cb);
      if (idx >= 0) arr.splice(idx, 1);
    }};
  }}

  function postHost(type, payload, id) {{
    try {{
      window.ipc.postMessage(JSON.stringify({{ id: id || '', role: _role, type: type, payload: payload === undefined ? null : payload }}));
    }} catch (err) {{
      try {{ window.chrome && window.chrome.webview && window.chrome.webview.postMessage(JSON.stringify({{ id: id || '', role: _role, type: type, payload: payload === undefined ? null : payload }})); }} catch (_e2) {{}}
    }}
  }}

  if ({log_errors}) {{
    window.addEventListener('error', function(ev) {{
      postHost('diag:log', {{ kind: 'error', msg: String(ev.message || ev.error || ''), file: String(ev.filename || ''), line: ev.lineno || 0 }});
    }});
    window.addEventListener('unhandledrejection', function(ev) {{
      postHost('diag:log', {{ kind: 'rejection', msg: String(ev.reason && ev.reason.stack ? ev.reason.stack : ev.reason) }});
    }});
    var _origErr = console.error;
    console.error = function() {{
      try {{
        var parts = [];
        for (var i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
        postHost('diag:log', {{ kind: 'console.error', msg: parts.join(' ').slice(0, 800) }});
      }} catch (_e) {{}}
      return _origErr.apply(console, arguments);
    }};
    if ({is_main}) {{
      setTimeout(function() {{
        var root = document.getElementById('root');
        postHost('diag:log', {{
          kind: 'dom_probe',
          url: String(location.href),
          hasIpc: Boolean(window.ipc && window.ipc.postMessage),
          hasCbct: Boolean(window.__CBCT_V2__ && window.__CBCT_V2__.token),
          rootHtmlLen: root ? root.innerHTML.length : -1,
          rootText: root ? (root.textContent || '').slice(0, 200) : '',
          pendingIpc: Object.keys(_ipcPending)
        }});
      }}, 2500);
    }}
  }}

  function invokeHost(type, payload) {{
    return new Promise(function(resolve) {{
      var id = String(_ipcSeq++);
      _ipcPending[id] = {{ resolve: resolve }};
      try {{
        window.ipc.postMessage(JSON.stringify({{ id: id, role: _role, type: type, payload: payload === undefined ? null : payload }}));
      }} catch (_e) {{
        delete _ipcPending[id];
        resolve(null);
      }}
    }});
  }}

  // 1. Alt 快捷轮盘桥（主窗口 & 轮盘窗口通用）
  window.__READX_LAUNCHER__ = {{
    ready: function() {{ postHost('launcher:ready', null); }},
    publish: function(catalog) {{ postHost('launcher:catalog', catalog); }},
    activate: function(target) {{ postHost('launcher:activate', target); }},
    dismiss: function() {{ postHost('launcher:dismiss', null); }},
    getEnabled: function() {{ return invokeHost('launcher:get-enabled', null); }},
    setEnabled: function(enabled) {{ return invokeHost('launcher:set-enabled', Boolean(enabled)); }},
    onEvent: function(cb) {{ return onChannel('launcher:event', cb); }},
    onRequestCatalog: function(cb) {{ return onChannel('launcher:request-catalog', cb); }},
    onNavigate: function(cb) {{ return onChannel('launcher:navigate', cb); }}
  }};

  // 2. 桌面宠物桥（主窗口 & 宠物窗口通用）
  window.__READX_PET__ = {{
    ready: function() {{ postHost('pet:ready', null); }},
    getSettings: function() {{ return invokeHost('pet:get-settings', null); }},
    updateSettings: function(patch) {{ return invokeHost('pet:update-settings', patch || {{}}); }},
    moveTo: function(x, y) {{ return invokeHost('pet:move-to', {{ x: x, y: y }}); }},
    beginDrag: function() {{ return invokeHost('pet:begin-drag', null); }},
    stepDrag: function() {{ return invokeHost('pet:step-drag', null); }},
    endDrag: function() {{ return invokeHost('pet:end-drag', null); }},
    setInteractive: function(interactive) {{ postHost('pet:set-interactive', Boolean(interactive)); }},
    showContextMenu: function() {{ postHost('pet:show-context-menu', null); }},
    readClipboard: function() {{ return invokeHost('pet:read-clipboard', null); }},
    navigateMain: function(target) {{ postHost('pet:navigate-main', target); }},
    notifyLibraryUpdated: function() {{ postHost('pet:library-updated', null); }},
    publishAppState: function(state) {{ postHost('pet:publish-app-state', state); }},
    onHostEvent: function(cb) {{ return onChannel('pet:host-event', cb); }},
    onNavigateMain: function(cb) {{ return onChannel('pet:navigate-main', cb); }},
    onLibraryUpdated: function(cb) {{ return onChannel('pet:library-updated', cb); }},
    onSettingsChanged: function(cb) {{ return onChannel('pet:settings-changed', cb); }}
  }};

  // 2.5 屏幕顶部灵动岛桥（主窗口 & 灵动岛独立置顶窗通用）
  window.__READX_ISLAND__ = {{
    ready: function() {{ postHost('island:ready', null); }},
    publish: function(state) {{ postHost('island:publish', state || null); }},
    resize: function(width, height) {{ postHost('island:resize', {{ width: width, height: height }}); }},
    stop: function(scope) {{ postHost('island:stop', scope || {{}}); }},
    focusMain: function(action) {{ postHost('island:focus-main', action || {{}}); }},
    dismiss: function() {{ postHost('island:dismiss', null); }},
    smartCapture: function(payload) {{ postHost('island:smart-capture', payload || {{}}); }},
    onState: function(cb) {{ return onChannel('island:state', cb); }},
    onMetrics: function(cb) {{ return onChannel('island:metrics', cb); }},
    onCommand: function(cb) {{ return onChannel('island:command', cb); }}
  }};

  // 2.6 右侧贴边灵枢快捷聊天坞桥（主窗口 & Dock 独立置顶窗通用）
  window.__READX_DOCK__ = {{
    ready: function() {{ postHost('dock:ready', null); }},
    resize: function(width, height, expanded) {{ postHost('dock:resize', {{ width: width, height: height, expanded: Boolean(expanded) }}); }},
    setExpanded: function(expanded) {{ postHost('dock:set-expanded', Boolean(expanded)); }},
    setPinned: function(pinned) {{ postHost('dock:set-pinned', Boolean(pinned)); }},
    setVisible: function(visible) {{ return invokeHost('dock:set-visible', Boolean(visible)); }},
    setSeats: function(seats) {{ return invokeHost('dock:set-seats', Array.isArray(seats) ? seats : []); }},
    openChat: function(opts) {{ return invokeHost('dock:open-chat', opts || {{}}); }},
    getSettings: function() {{ return invokeHost('dock:get-settings', null); }},
    setTheme: function(theme) {{ postHost('dock:set-theme', String(theme || 'light')); }},
    focusMain: function(action) {{ postHost('dock:focus-main', action || {{}}); }},
    beginDragY: function(screenY) {{ return invokeHost('dock:begin-drag-y', typeof screenY === 'number' && isFinite(screenY) ? {{ screenY: screenY }} : null); }},
    stepDragY: function(screenY) {{ return invokeHost('dock:step-drag-y', typeof screenY === 'number' && isFinite(screenY) ? {{ screenY: screenY }} : null); }},
    endDragY: function() {{ return invokeHost('dock:end-drag-y', null); }},
    captureScreen: function() {{ return invokeHost('dock:capture-screen', null); }},
    onSnip: function(cb) {{ return onChannel('dock:snip', cb); }},
    onCommand: function(cb) {{ return onChannel('dock:command', cb); }},
    onTheme: function(cb) {{ return onChannel('dock:theme', cb); }},
    onSeats: function(cb) {{ return onChannel('dock:seats', cb); }},
    onSettingsChanged: function(cb) {{ return onChannel('dock:settings-changed', cb); }}
  }};

  // 2.6 openSkydive 桌面悬浮伴侣控制条桥（主窗口 & 浮窗通用）
  window.__READX_SKYDIVE__ = {{
    ready: function() {{ postHost('skydive:ready', null); }},
    openHud: function(opts) {{ postHost('skydive:open-hud', opts || {{}}); }},
    closeHud: function() {{ postHost('skydive:close-hud', null); }},
    resizeHud: function(width, height) {{ postHost('skydive:resize-hud', {{ width: width, height: height }}); }},
    minimizeMain: function() {{ postHost('skydive:minimize-main', null); }},
    focusMain: function(opts) {{ postHost('skydive:focus-main', opts || {{}}); }}
  }};

  if ({is_main}) {{
    // 3. 同步文件夹选择与坚果云密码桥
    window.__READX_SYNC__ = {{
      chooseFolder: function() {{ return invokeHost('sync:choose-folder', null); }},
      getNutstorePassword: function() {{
        return invokeHost('sync:get-nutstore-password', null).then(function(val) {{
          if (val) return String(val);
          try {{
            var legacy = localStorage.getItem('readx.nutstore.password') || '';
            if (legacy) {{
              localStorage.removeItem('readx.nutstore.password');
              invokeHost('sync:set-nutstore-password', legacy);
              return legacy;
            }}
          }} catch (_e) {{}}
          return '';
        }});
      }},
      setNutstorePassword: function(password) {{
        try {{ localStorage.removeItem('readx.nutstore.password'); }} catch (_e) {{}}
        return invokeHost('sync:set-nutstore-password', password ? String(password) : '').then(function() {{}});
      }}
    }};

    // 4. 完整 ZIP 备份与恢复桥
    window.__READX_BACKUP__ = {{
      prepare: function(action) {{ return invokeHost('backup:prepare', {{ action: action }}); }},
      cancel: function() {{ return invokeHost('backup:cancel', null); }},
      run: function(action, browserState) {{ return invokeHost('backup:run', {{ action: action, browserState: browserState || '' }}); }},
      pendingBrowserState: function() {{ return invokeHost('backup:browser-state', null); }},
      acknowledgeBrowserState: function() {{ return invokeHost('backup:acknowledge', null); }},
      pendingOriginMigration: function() {{ return Promise.resolve(null); }},
      acknowledgeOriginMigration: function() {{ return Promise.resolve(); }}
    }};

    // 5. 浏览器采集协议注册桥
    window.__READX_CAPTURE__ = {{
      enable: function() {{ return invokeHost('capture:enable', null); }}
    }};

    // 6. LeePDF 翻译排版引擎真实状态桥（实时查询 /v1/lee/runtime）
    function fetchTranslatePackStatus() {{
      return fetch('/v1/lee/runtime', {{
        headers: {{ Authorization: 'Bearer ' + _token }}
      }})
        .then(function(r) {{ return r.ok ? r.json() : null; }})
        .then(function(rt) {{
          var ready = Boolean(rt && (rt.ready || (rt.render && rt.render.ready)));
          return {{
            installed: ready,
            version: _appVersion + '-rust',
            root: (rt && rt.resourcesRoot) || '',
            bundledWithApp: true,
            error: ready ? '' : ((rt && (rt.pythonError || (rt.render && rt.render.error))) || '未检测到 LeePDF 引擎')
          }};
        }})
        .catch(function() {{
          return {{ installed: false, version: _appVersion + '-rust', root: '', bundledWithApp: true, error: '无法连接本地引擎状态接口' }};
        }});
    }}
    window.__READX_TRANSLATE_PACK__ = {{
      getStatus: function() {{ return fetchTranslatePackStatus(); }},
      install: function() {{ return fetchTranslatePackStatus(); }},
      installFromFile: function() {{ return fetchTranslatePackStatus(); }},
      onStatus: function(cb) {{ return onChannel('tp:status', cb); }},
      onProgress: function(cb) {{ return onChannel('tp:progress', cb); }}
    }};

    // 7. 桌面更新状态桥（真实 GitHub Releases 检查 / 下载 / 校验 / 静默安装）
    window.__READX_DESKTOP_UPDATES__ = {{
      getStatus: function() {{ return invokeHost('upd:get-status', null); }},
      check: function() {{ return invokeHost('upd:check', null); }},
      download: function() {{ return invokeHost('upd:download', null); }},
      install: function() {{ return invokeHost('upd:install', null); }},
      onStatus: function(cb) {{ return onChannel('upd:status', cb); }}
    }};

    // 8. 桌面常驻后台与主窗口控制桥
    window.__READX_APP__ = {{
      customTitlebar: {custom_titlebar},
      getSettings: function() {{ return invokeHost('app:get-settings', null); }},
      updateSettings: function(patch) {{ return invokeHost('app:update-settings', patch || {{}}); }},
      hideToBackground: function() {{ postHost('app:hide-to-background', null); }},
      quitApp: function() {{ postHost('app:quit', null); }},
      minimize: function() {{ postHost('win:minimize', null); }},
      toggleMaximize: function() {{ return invokeHost('win:toggle-maximize', null); }},
      isMaximized: function() {{ return invokeHost('win:is-maximized', null); }},
      startDrag: function() {{ postHost('win:start-drag', null); }},
      dragResize: function(direction) {{ postHost('win:drag-resize', String(direction || '')); }},
      closeWindow: function() {{ postHost('win:close', null); }},
      setWindowTheme: function(theme) {{ postHost('win:set-theme', String(theme || 'light')); }},
      onMaximizedChanged: function(cb) {{ return onChannel('win:maximized-changed', cb); }},
      onNavigate: function(cb) {{ return onChannel('app:navigate', cb); }},
      onSpotlight: function(cb) {{ return onChannel('app:spotlight', cb); }},
      captureScreen: function() {{ return invokeHost('app:capture-screen', null); }},
      onSettingsChanged: function(cb) {{ return onChannel('app:settings-changed', cb); }}
    }};

    // 9. 本地 Markdown / PDF 文档打开、另存为与系统打开方式注册桥
    window.__READX_FILE_EDITOR__ = {{
      openDialog: function(opts) {{ return invokeHost('file:open-dialog', opts || {{}}); }},
      saveDialog: function(opts) {{ return invokeHost('file:save-dialog', opts || {{}}); }},
      registerAssociations: function() {{ return invokeHost('file:register-associations', null); }}
    }};
  }}
}})();"#
    )
}
