// ==UserScript==
// @name         UESTC XueTangX Helper
// @namespace    https://www.xuetangx.com/
// @version      0.4.1
// @description  自动读取页面参数，支持刷视频与本地测试用的小号习题试错
// @match        https://www.xuetangx.com/learn/*
// @run-at       document-start
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// ==/UserScript==

(function () {
  'use strict';

  const HEARTBEAT_URL = 'https://www.xuetangx.com/video-log/heartbeat/';
  const LEAF_INFO_BASE_URL = 'https://www.xuetangx.com/api/v1/lms/learn/leaf_info/';
  const INDEX_JSON_URL = 'https://www.xuetangx.com/api/v1/lms/learn/course/chapter/';
  const EXERCISE_LIST_URL = 'https://www.xuetangx.com/api/v1/lms/exercise/get_exercise_list/';
  const PROBLEM_APPLY_URL = 'https://www.xuetangx.com/api/v1/lms/exercise/problem_apply/';
  const TEMPLATE_STORAGE_KEY = 'xtzx-heartbeat-template-auto';
  const FORM_STORAGE_KEY = 'xtzx-helper-form-state';
  const ANSWERS_IMPORT_STORAGE_KEY = 'xtzx-helper-answers-import';
  const DEFAULT_DURATION = 1500;
  const DEFAULT_WAIT_MS = 5000;
  const DEFAULT_EXERCISE_WAIT_MS = 3000;
  const state = {
    context: null,
    template: null,
    accountId: '',
    chapterUrl: '',
    heartbeatUrl: '',
    apiHeaders: {},
    exerciseApiPayloads: {},
    lastError: '',
    logs: [],
    panelClosed: false,
    panelCollapsed: false,
    panelPosition: null,
    dragging: null,
    leafInfoCache: {},
    exercisesLoading: false,
    exercisesLoaded: false,
    exerciseTrialRunning: false,
    exerciseData: [],
    exerciseAnswersText: '',
    importedAnswersRaw: '',
    importedAnswersList: [],
    importedAnswersError: '',
    answerFillRunning: false,
    answerFillStatus: '',
    activeView: 'main',
    sectionOpen: {
      mainAnswers: false,
      mainMeta: false,
      smallNotice: true,
      smallExercises: true,
      smallAnswerJson: false,
      diagnostics: false,
      logs: false,
    },
  };

  const nativeFetch = window.fetch ? window.fetch.bind(window) : null;

  function pushLog(message) {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = `[${time}] ${message}`;
    state.logs.unshift(line);
    state.logs = state.logs.slice(0, 20);
    if (/失败|错误|未解析|未识别/.test(message)) {
      console.warn('[XTZX Helper]', line);
    } else {
      console.log('[XTZX Helper]', line);
    }
    render();
  }

  function parseCookie(name) {
    const prefix = `${name}=`;
    const found = document.cookie
      .split(';')
      .map((x) => x.trim())
      .find((x) => x.startsWith(prefix));
    return found ? decodeURIComponent(found.slice(prefix.length)) : '';
  }

  function parseCurrentContext(urlText) {
    try {
      const url = new URL(urlText);
      const parts = url.pathname.split('/').filter(Boolean);
      const learnIndex = parts.indexOf('learn');
      if (learnIndex === -1) {
        return null;
      }

      let tail = parts.slice(learnIndex + 1);
      if (tail[0] === 'space') {
        tail = tail.slice(1);
      }

      if (tail.length < 5) {
        return null;
      }

      const sign = tail[0];
      const cid = tail[2];
      const pageType = String(tail[3] || '');
      const itemId = Number(tail[4]);
      if (!sign || !cid || !pageType || !Number.isFinite(itemId)) {
        return null;
      }

      return {
        sign,
        cid,
        pageType,
        itemId,
        videoId: pageType === 'video' ? itemId : null,
        exerciseLeafId: pageType === 'exercise' ? itemId : null,
      };
    } catch (error) {
      return null;
    }
  }

  function parseTemplateFromBody(body) {
    if (!body || typeof body !== 'string') {
      return null;
    }

    let payload;
    try {
      payload = JSON.parse(body);
    } catch (error) {
      return null;
    }

    const list = Array.isArray(payload && payload.heart_data) ? payload.heart_data : [];
    const event = list.find((item) => item && typeof item === 'object' && (item.u || item.c || item.skuid || item.cc));
    if (!event) {
      return null;
    }

    const template = {
      d: Number(event.d) || DEFAULT_DURATION,
      u: Number(event.u) || 0,
      c: Number(event.c) || 0,
      skuid: Number(event.skuid) || 0,
      cc: String(event.cc || ''),
    };

    if (!template.u || !template.c || !template.skuid || !template.cc) {
      return null;
    }

    return template;
  }

  async function bodyToText(body) {
    if (!body) {
      return '';
    }
    if (typeof body === 'string') {
      return body;
    }
    if (body instanceof URLSearchParams) {
      return body.toString();
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return await body.text();
    }
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      return '[FormData]';
    }
    if (typeof body === 'object' && typeof body.text === 'function') {
      try {
        return await body.text();
      } catch (error) {
        return `[body.text() failed: ${error.message}]`;
      }
    }
    return String(body);
  }

  function saveTemplate(template) {
    state.template = template;
    state.accountId = String(template.u || '');
    GM_setValue(TEMPLATE_STORAGE_KEY, JSON.stringify(template));
    pushLog(`已自动保存 heartbeat 模板: u=${template.u}, c=${template.c}, skuid=${template.skuid}, d=${template.d}`);
  }

  function loadFormState() {
    const raw = GM_getValue(FORM_STORAGE_KEY, '');
    if (!raw) {
      return {};
    }
    try {
      return JSON.parse(raw) || {};
    } catch (error) {
      return {};
    }
  }

  function loadImportedAnswersRaw() {
    return GM_getValue(ANSWERS_IMPORT_STORAGE_KEY, '');
  }

  function saveImportedAnswersRaw(raw) {
    GM_setValue(ANSWERS_IMPORT_STORAGE_KEY, String(raw || ''));
  }

  function saveFormState(next) {
    const merged = {
      ...loadFormState(),
      ...next,
    };
    GM_setValue(FORM_STORAGE_KEY, JSON.stringify(merged));
  }

  function loadTemplate() {
    const raw = GM_getValue(TEMPLATE_STORAGE_KEY, '');
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.u || !parsed.c || !parsed.skuid || !parsed.cc) {
        return null;
      }
      state.accountId = String(parsed.u || '');
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function contextCourseKey(context) {
    if (!context) {
      return '';
    }
    return `${context.sign}|${context.cid}`;
  }

  function contextPageKey(context) {
    if (!context) {
      return '';
    }
    return `${context.sign}|${context.cid}|${context.pageType}|${context.itemId}`;
  }

  function resetExerciseRuntimeState() {
    state.leafInfoCache = {};
    state.exercisesLoading = false;
    state.exercisesLoaded = false;
    state.exerciseTrialRunning = false;
    state.exerciseData = [];
    state.exerciseAnswersText = '';
    state.answerFillRunning = false;
    state.answerFillStatus = '';
    state.exerciseApiPayloads = {};
  }

  function reportExerciseLoadErrors(errors, prefix) {
    if (!Array.isArray(errors) || !errors.length) {
      return;
    }
    pushLog(`${prefix}，共 ${errors.length} 项异常`);
    errors.slice(0, 10).forEach((message, index) => {
      pushLog(`${prefix}明细 ${index + 1}: ${message}`);
    });
  }

  function updateContextFromUrl(urlText, options = {}) {
    const { silent = false } = options;
    const previousContext = state.context;
    const parsed = parseCurrentContext(urlText);
    const previousCourseKey = contextCourseKey(previousContext);
    const nextCourseKey = contextCourseKey(parsed);
    const previousPageKey = contextPageKey(previousContext);
    const nextPageKey = contextPageKey(parsed);

    state.context = parsed;

    if (previousCourseKey && previousCourseKey !== nextCourseKey) {
      resetExerciseRuntimeState();
      if (!silent) {
        pushLog(`课程上下文已切换，已清空旧练习缓存: ${previousCourseKey} -> ${nextCourseKey || '空'}`);
      }
      return parsed;
    }

    if (!previousContext && parsed) {
      if (!silent) {
        pushLog(`已识别页面上下文: pageType=${parsed.pageType}, itemId=${parsed.itemId}`);
      }
      return parsed;
    }

    if (previousContext && !parsed) {
      resetExerciseRuntimeState();
      if (!silent) {
        pushLog('已离开 learn 页面，上下文与练习缓存已清空');
      }
      return parsed;
    }

    if (previousPageKey && nextPageKey && previousPageKey !== nextPageKey && !silent) {
      pushLog(`页面已切换: ${previousContext.pageType}/${previousContext.itemId} -> ${parsed.pageType}/${parsed.itemId}`);
    }

    return parsed;
  }

  function handleLocationMaybeChanged() {
    updateContextFromUrl(window.location.href);
    render();
  }

  function hookHistory() {
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;

    history.pushState = function patchedPushState() {
      const result = originalPushState.apply(this, arguments);
      window.setTimeout(handleLocationMaybeChanged, 0);
      return result;
    };

    history.replaceState = function patchedReplaceState() {
      const result = originalReplaceState.apply(this, arguments);
      window.setTimeout(handleLocationMaybeChanged, 0);
      return result;
    };
  }

  function readHeader(headers, name) {
    if (!headers) {
      return '';
    }
    if (headers instanceof Headers) {
      return headers.get(name) || '';
    }
    if (Array.isArray(headers)) {
      const pair = headers.find((item) => Array.isArray(item) && String(item[0]).toLowerCase() === name.toLowerCase());
      return pair ? String(pair[1]) : '';
    }
    if (typeof headers === 'object') {
      const foundKey = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
      return foundKey ? String(headers[foundKey]) : '';
    }
    return '';
  }

  function headersToObject(headers) {
    if (!headers) {
      return {};
    }
    if (headers instanceof Headers) {
      return Object.fromEntries(Array.from(headers.entries()));
    }
    if (Array.isArray(headers)) {
      return Object.fromEntries(
        headers
          .filter((item) => Array.isArray(item) && item.length >= 2)
          .map((item) => [String(item[0]), String(item[1])]),
      );
    }
    if (typeof headers === 'object') {
      return Object.fromEntries(Object.entries(headers).map(([key, value]) => [String(key), String(value)]));
    }
    return {};
  }

  function mergeCapturedApiHeaders(headers) {
    const raw = headersToObject(headers);
    const next = { ...state.apiHeaders };
    const allowed = [
      'accept',
      'accept-language',
      'authorization',
      'university-id',
      'tenant-id',
      'x-csrftoken',
      'x-requested-with',
      'xtbz',
    ];
    Object.entries(raw).forEach(([key, value]) => {
      const lower = key.toLowerCase();
      if (allowed.includes(lower) || lower.startsWith('x-')) {
        next[lower] = String(value);
      }
    });
    state.apiHeaders = next;
  }

  function buildApiHeaders(extra = {}) {
    return {
      ...state.apiHeaders,
      ...extra,
      'x-requested-with': extra['x-requested-with'] || state.apiHeaders['x-requested-with'] || 'XMLHttpRequest',
      xtbz: extra.xtbz || state.apiHeaders.xtbz || 'xt',
    };
  }

  function isHelperRequest(headers) {
    return readHeader(headers, 'x-xtzx-helper') === '1';
  }

  async function onRequestSeen(urlText, options) {
    const url = String(urlText || '');
    if (!url) {
      return;
    }

    if (options && isHelperRequest(options.headers)) {
      return;
    }

    if (url.includes('/api/v1/lms/learn/course/chapter')) {
      state.chapterUrl = url;
      mergeCapturedApiHeaders(options && options.headers);
      pushLog(`已捕获 chapter 请求: ${url}`);
    }

    if (url.includes('/video-log/heartbeat/')) {
      state.heartbeatUrl = url;
      mergeCapturedApiHeaders(options && options.headers);
      const bodyText = await bodyToText(options && options.body);
      const template = parseTemplateFromBody(bodyText);
      if (template) {
        pushLog(`已捕获 heartbeat 请求: ${url}`);
        saveTemplate(template);
      } else {
        pushLog(`捕获到 heartbeat 请求但暂未解析出参数: ${url}, body=${bodyText.slice(0, 160)}`);
      }
    }

    if (url.includes('/api/v1/lms/exercise/get_exercise_list/')) {
      mergeCapturedApiHeaders(options && options.headers);
      pushLog(`已捕获 exercise_list 请求: ${url}`);
    }

    render();
  }

  function shouldInspectExerciseResponse(url) {
    return typeof url === 'string' && (
      url.includes('/api/v1/lms/exercise/')
      || url.includes('/api/v1/lms/learn/leaf_info/')
    );
  }

  function cacheExerciseApiPayload(urlText, payload) {
    const extracted = extractExerciseProblems(payload);
    if (!Array.isArray(extracted.problems) || !extracted.problems.length) {
      return;
    }

    const keys = new Set();
    try {
      const url = new URL(urlText, window.location.origin);
      const exerciseId = url.searchParams.get('exercise_id');
      const leafId = url.searchParams.get('leaf_id');
      if (exerciseId) {
        keys.add(String(exerciseId));
      }
      if (leafId) {
        keys.add(String(leafId));
      }
      url.pathname.split('/').filter(Boolean).forEach((segment) => {
        if (/^\d+$/.test(segment)) {
          keys.add(segment);
        }
      });
    } catch (error) {
      // ignore
    }

    if (state.context && Number.isInteger(state.context.itemId)) {
      keys.add(String(state.context.itemId));
    }

    keys.forEach((key) => {
      state.exerciseApiPayloads[key] = {
        payload,
        source: `captured:${urlText} -> ${extracted.source}`,
      };
    });

    if (keys.size) {
      pushLog(`已捕获练习响应，可用于题目回退: ${Array.from(keys).slice(0, 4).join(', ')}`);
    }
  }

  async function onResponseSeen(urlText, payloadText) {
    const url = String(urlText || '');
    if (!shouldInspectExerciseResponse(url)) {
      return;
    }

    let payload;
    try {
      payload = JSON.parse(String(payloadText || ''));
    } catch (error) {
      return;
    }

    cacheExerciseApiPayload(url, payload);
  }

  function hookFetch() {
    if (typeof window.fetch !== 'function') {
      pushLog('当前页面没有可劫持的 fetch');
      return;
    }

    const originalFetch = window.fetch;
    window.fetch = function patchedFetch(input, init) {
      const url = typeof input === 'string' ? input : input && input.url;
      let body = init && init.body;
      let headers = init && init.headers;

      if (!body && input && typeof input === 'object' && 'body' in input) {
        body = input.body;
      }
      if (!headers && input && typeof input === 'object' && 'headers' in input) {
        headers = input.headers;
      }

      if (!body && typeof Request !== 'undefined' && input instanceof Request) {
        try {
          body = input.clone();
        } catch (error) {
          pushLog(`克隆 fetch Request 失败: ${error.message}`);
        }
      }

      const helperRequest = isHelperRequest(headers);
      void onRequestSeen(url, { body, headers });
      const result = originalFetch.apply(this, arguments);
      if (!helperRequest && shouldInspectExerciseResponse(String(url || ''))) {
        result.then((response) => {
          try {
            return response.clone().text();
          } catch (error) {
            return '';
          }
        }).then((text) => {
          if (text) {
            void onResponseSeen(url, text);
          }
        }).catch(() => {
          // ignore response inspection failures
        });
      }
      return result;
    };
  }

  function hookXhr() {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
      this.__xtzx_url = url;
      this.__xtzx_headers = {};
      return originalOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function patchedSetRequestHeader(name, value) {
      this.__xtzx_headers[name] = value;
      return originalSetRequestHeader.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function patchedSend(body) {
      const helperRequest = isHelperRequest(this.__xtzx_headers);
      void onRequestSeen(this.__xtzx_url, { body, headers: this.__xtzx_headers });
      if (!helperRequest && shouldInspectExerciseResponse(String(this.__xtzx_url || ''))) {
        this.addEventListener('loadend', () => {
          if (typeof this.responseText === 'string' && this.responseText) {
            void onResponseSeen(this.__xtzx_url, this.responseText);
          }
        }, { once: true });
      }
      return originalSend.apply(this, arguments);
    };
  }

  function createHeartData(template, context, videoId, duration) {
    const baseTs = Date.now();
    const heartData = [];
    const loops = Math.max(1, Math.floor(duration / 5));

    for (let i = 0; i < loops; i += 1) {
      heartData.push({
        c: template.c,
        cards_id: 0,
        cc: template.cc,
        classroomid: context.cid,
        cp: i * 5,
        d: duration,
        et: 'heartbeat',
        fp: 0,
        i: 5,
        lob: 'plat2',
        n: 'ali-cdn.xuetangx.com',
        p: 'web',
        pg: `${videoId}_vw2x`,
        skuid: template.skuid,
        slide: 0,
        sp: 1,
        sq: i + 1,
        t: 'video',
        tp: 1,
        ts: String(baseTs + i * 5000),
        u: template.u,
        uip: '',
        v: videoId,
        v_url: '',
      });
    }

    heartData.push({
      c: template.c,
      cards_id: 0,
      cc: template.cc,
      classroomid: context.cid,
      cp: loops * 5 + 5,
      d: duration,
      et: 'videoend',
      fp: 0,
      i: 5,
      lob: 'plat2',
      n: 'ali-cdn.xuetangx.com',
      p: 'web',
      pg: `${videoId}_vw2x`,
      skuid: template.skuid,
      slide: 0,
      sp: 1,
      sq: loops + 2,
      t: 'video',
      tp: 1,
      ts: String(baseTs + loops * 5000 + 5000),
      u: template.u,
      uip: '',
      v: videoId,
      v_url: '',
    });

    return { heart_data: heartData };
  }

  async function postHeartbeat(template, context, videoId, duration) {
    if (!nativeFetch) {
      throw new Error('当前页面不支持 fetch');
    }

    const response = await nativeFetch(HEARTBEAT_URL, {
      method: 'POST',
      credentials: 'include',
      headers: buildApiHeaders({
        'content-type': 'application/json',
        'x-csrftoken': parseCookie('csrftoken'),
        'x-xtzx-helper': '1',
      }),
      referrer: `${window.location.origin}/learn/space/${context.sign}/${context.sign}/${context.cid}/video/${videoId}`,
      body: JSON.stringify(createHeartData(template, context, videoId, duration)),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (error) {
      json = null;
    }

    if (json && json.detail) {
      throw new Error(String(json.detail));
    }

    return json;
  }

  function readPath(obj, paths) {
    for (const path of paths) {
      let current = obj;
      let ok = true;
      for (const key of path) {
        if (!current || typeof current !== 'object' || !(key in current)) {
          ok = false;
          break;
        }
        current = current[key];
      }
      if (!ok) {
        continue;
      }
      const value = Number(current);
      if (Number.isFinite(value) && value > 0) {
        return { value, path: path.join('.') };
      }
    }
    return null;
  }

  function readBooleanPath(obj, paths) {
    for (const path of paths) {
      let current = obj;
      let ok = true;
      for (const key of path) {
        if (!current || typeof current !== 'object' || !(key in current)) {
          ok = false;
          break;
        }
        current = current[key];
      }
      if (!ok) {
        continue;
      }
      if (typeof current === 'boolean') {
        return { value: current, path: path.join('.') };
      }
      if (current === 1 || current === '1' || current === 'true') {
        return { value: true, path: path.join('.') };
      }
      if (current === 0 || current === '0' || current === 'false') {
        return { value: false, path: path.join('.') };
      }
    }
    return null;
  }

  async function fetchLeafInfo(context, videoId) {
    if (state.leafInfoCache[videoId]) {
      return state.leafInfoCache[videoId];
    }
    if (!nativeFetch) {
      return null;
    }

    const url = `${LEAF_INFO_BASE_URL}${context.cid}/${videoId}/?sign=${encodeURIComponent(context.sign)}`;

    let response;
    try {
      response = await nativeFetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: buildApiHeaders({
          accept: 'application/json, text/plain, */*',
          'x-xtzx-helper': '1',
        }),
      });
    } catch (error) {
      pushLog(`查询视频 ${videoId} leaf_info 失败: ${error.message}`);
      return null;
    }

    if (!response.ok) {
      pushLog(`查询视频 ${videoId} leaf_info 失败: HTTP ${response.status}`);
      return null;
    }

    let json;
    try {
      json = await response.json();
    } catch (error) {
      pushLog(`视频 ${videoId} leaf_info 响应不是有效 JSON`);
      return null;
    }

    const durationHit = readPath(json, [
      ['data', 'content_info', 'media', 'duration'],
      ['data', 'content_info', 'video', 'duration'],
      ['data', 'content_info', 'duration'],
      ['data', 'media', 'duration'],
      ['data', 'duration'],
      ['data', 'leaf_media', 'duration'],
    ]);

    const progressHit = readPath(json, [
      ['data', 'content_info', 'media', 'progress'],
      ['data', 'content_info', 'video', 'progress'],
      ['data', 'content_info', 'watch_progress'],
      ['data', 'content_info', 'progress'],
      ['data', 'progress'],
      ['data', 'user_progress'],
      ['data', 'watch_progress'],
    ]);

    const lastPointHit = readPath(json, [
      ['data', 'content_info', 'media', 'last_point'],
      ['data', 'content_info', 'video', 'last_point'],
      ['data', 'content_info', 'last_point'],
      ['data', 'last_point'],
    ]);

    const completedHit = readBooleanPath(json, [
      ['data', 'content_info', 'media', 'is_done'],
      ['data', 'content_info', 'media', 'completed'],
      ['data', 'content_info', 'video', 'is_done'],
      ['data', 'content_info', 'video', 'completed'],
      ['data', 'content_info', 'is_done'],
      ['data', 'content_info', 'completed'],
      ['data', 'is_done'],
      ['data', 'completed'],
      ['data', 'user_learned'],
      ['data', 'is_learned'],
    ]);

    const info = {
      duration: durationHit ? Math.ceil(durationHit.value) : null,
      durationPath: durationHit ? durationHit.path : '',
      progress: progressHit ? Number(progressHit.value) : null,
      progressPath: progressHit ? progressHit.path : '',
      lastPoint: lastPointHit ? Number(lastPointHit.value) : null,
      lastPointPath: lastPointHit ? lastPointHit.path : '',
      completed: null,
      completedPath: '',
    };

    if (completedHit) {
      info.completed = completedHit.value;
      info.completedPath = completedHit.path;
    } else if (info.duration && info.lastPoint && info.lastPoint >= Math.max(1, info.duration - 5)) {
      info.completed = true;
      info.completedPath = `${info.lastPointPath}>=duration`;
    } else if (info.progress !== null) {
      if (info.progress >= 100) {
        info.completed = true;
        info.completedPath = `${info.progressPath}>=100`;
      } else if (info.progress > 0 && info.progress <= 1) {
        info.completed = info.progress >= 0.99;
        info.completedPath = `${info.progressPath}>=0.99`;
      } else {
        info.completed = false;
        info.completedPath = info.progressPath;
      }
    }

    state.leafInfoCache[videoId] = info;
    return info;
  }

  async function fetchVideoDuration(context, videoId) {
    pushLog(`正在查询视频 ${videoId} 的时长信息`);
    const info = await fetchLeafInfo(context, videoId);
    if (!info || !info.duration) {
      pushLog(`视频 ${videoId} 未在 leaf_info 中找到时长字段`);
      return null;
    }
    pushLog(`视频 ${videoId} 时长=${info.duration}s, 来源=${info.durationPath}`);
    return info.duration;
  }

  async function isVideoCompleted(context, videoId) {
    const info = await fetchLeafInfo(context, videoId);
    if (!info) {
      pushLog(`视频 ${videoId} 无法判断是否已完成，将继续正常提交`);
      return false;
    }
    if (info.completed === true) {
      pushLog(`视频 ${videoId} 已完成，来源=${info.completedPath}，自动跳过`);
      return true;
    }
    if (info.completed === false) {
      pushLog(`视频 ${videoId} 未完成，来源=${info.completedPath || 'leaf_info'}`);
      return false;
    }
    pushLog(`视频 ${videoId} 暂无法判断完成状态，将继续正常提交`);
    return false;
  }

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function htmlToText(html) {
    if (!html) {
      return '';
    }
    const div = document.createElement('div');
    div.innerHTML = String(html);
    return (div.textContent || div.innerText || '').replace(/\s+/g, ' ').trim();
  }

  function normalizeExerciseAnswer(problem) {
    if (!problem || !problem.user) {
      return '';
    }
    if (Array.isArray(problem.user.answer) && problem.user.answer.length) {
      return problem.user.answer.join(', ');
    }
    if (problem.user.answers && typeof problem.user.answers === 'object') {
      return Object.entries(problem.user.answers)
        .map(([key, value]) => `${key}:${value}`)
        .join(' | ');
    }
    return '';
  }

  function normalizeAnswerValue(value) {
    if (value === null || value === undefined) {
      return '';
    }
    if (Array.isArray(value)) {
      return value.map((item) => normalizeAnswerValue(item)).filter(Boolean).join(', ');
    }
    if (typeof value === 'object') {
      return Object.entries(value)
        .map(([key, item]) => `${key}:${normalizeAnswerValue(item)}`)
        .join(' | ');
    }
    return String(value);
  }

  function cloneAnswerValue(value) {
    if (value === null || value === undefined) {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => cloneAnswerValue(item));
    }
    if (typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneAnswerValue(item)]));
    }
    return value;
  }

  function getProblemOptionKeys(problem) {
    const content = (problem && problem.content) || {};
    const raw = content.Options || content.options || content.Choices || content.choices || [];
    if (!Array.isArray(raw) || !raw.length) {
      return [];
    }
    return raw.map((item, index) => {
      if (item && typeof item === 'object') {
        const key = item.key || item.choice_key || item.id;
        return key ? String(key) : String.fromCharCode(65 + index);
      }
      return String.fromCharCode(65 + index);
    });
  }

  function buildTrialSubmission(problem) {
    const type = (((problem || {}).content || {}).Type) || '';
    const optionKeys = getProblemOptionKeys(problem);
    if (type === 'SingleChoice' || type === 'MultipleChoice') {
      return {
        field: 'answer',
        value: [optionKeys[0] || 'A'],
      };
    }
    if (type === 'Judgement') {
      return {
        field: 'answer',
        value: ['true'],
      };
    }
    if (type === 'FillBlank') {
      return {
        field: 'answers',
        value: { 1: '1' },
      };
    }
    return null;
  }

  async function postJson(url, payload) {
    if (!nativeFetch) {
      throw new Error('当前页面不支持 fetch');
    }

    const response = await nativeFetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: buildApiHeaders({
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        'x-csrftoken': parseCookie('csrftoken'),
        'x-xtzx-helper': '1',
      }),
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (error) {
      throw new Error(`响应不是有效 JSON: ${text.slice(0, 120)}`);
    }

    if (!response.ok) {
      const detail = json && (json.detail || json.msg);
      throw new Error(detail ? String(detail) : `HTTP ${response.status}`);
    }

    return json || {};
  }

  function exportExercisesAnswers(exercises) {
    return exercises.map((exercise) => ({
      chapter_name: exercise.chapterName,
      exercise_name: exercise.exerciseName,
      leaf_id: exercise.leafId,
      leaf_type_id: exercise.leafTypeId,
      answers: Object.fromEntries(
        exercise.problems
          .filter((problem) => problem.trialAnswerValue !== null && problem.trialAnswerValue !== undefined)
          .map((problem) => [String(problem.index), cloneAnswerValue(problem.trialAnswerValue)]),
      ),
    }));
  }

  function rebuildExerciseAnswersText() {
    const hasResolvedAnswer = state.exerciseData.some((exercise) => exercise.problems.some((problem) => (
      problem.trialAnswerValue !== null && problem.trialAnswerValue !== undefined
    )));
    state.exerciseAnswersText = hasResolvedAnswer
      ? JSON.stringify(exportExercisesAnswers(state.exerciseData), null, 2)
      : '';
  }

  function formatTimestampForFilename(date) {
    const pad = (value) => String(value).padStart(2, '0');
    return [
      date.getFullYear(),
      pad(date.getMonth() + 1),
      pad(date.getDate()),
      '-',
      pad(date.getHours()),
      pad(date.getMinutes()),
      pad(date.getSeconds()),
    ].join('');
  }

  function buildAnswersFilename(context) {
    const parts = ['answers'];
    if (context && context.cid) {
      parts.push(`cid${context.cid}`);
    }
    parts.push(formatTimestampForFilename(new Date()));
    return `${parts.join('-')}.json`;
  }

  function triggerTextDownload(filename, text) {
    if (!String(text || '')) {
      throw new Error('没有可下载的内容');
    }
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    window.setTimeout(() => {
      anchor.remove();
      URL.revokeObjectURL(blobUrl);
    }, 0);
  }

  async function importAnswersFile(file) {
    if (!(file instanceof File)) {
      throw new Error('未选择有效的 JSON 文件');
    }
    const text = await file.text();
    syncImportedAnswers(text);
    pushLog(`已从文件载入答案 JSON: ${file.name || 'answers.json'}，共 ${state.importedAnswersList.length} 组`);
    render();
  }

  function confirmSmallAccountTrial() {
    const accountText = state.accountId ? `u=${state.accountId}` : '未识别到 heartbeat 账号 u';
    const first = window.confirm(
      `即将进入小号试错模式。\n当前识别账号：${accountText}\n该功能会真实调用习题提交接口。\n如果这不是小号，请点“取消”。`,
    );
    if (!first) {
      return false;
    }

    const second = window.confirm(
      '请再次确认：当前页面登录的是专门用于本地测试试错的小号，不是正常学习用的大号。',
    );
    if (!second) {
      return false;
    }

    const typed = window.prompt('最后确认：如果当前账号确实是小号，请输入“小号”继续。', '');
    return typed === '小号';
  }

  function parseImportedAnswers(raw) {
    if (!String(raw || '').trim()) {
      return [];
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`answers.json 解析失败: ${error.message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error('answers.json 顶层必须是数组');
    }
    return parsed.map((item, index) => {
      const answers = item && typeof item.answers === 'object' && item.answers ? item.answers : {};
      return {
        chapterName: item && (item.chapter_name || item.chapterName || ''),
        exerciseName: item && (item.exercise_name || item.exerciseName || ''),
        leafId: item && (item.leaf_id || item.leafId || ''),
        leafTypeId: item && (item.leaf_type_id || item.leafTypeId || ''),
        answers,
        sourceIndex: index,
      };
    });
  }

  function syncImportedAnswers(raw) {
    state.importedAnswersRaw = String(raw || '');
    saveImportedAnswersRaw(state.importedAnswersRaw);
    try {
      state.importedAnswersList = parseImportedAnswers(state.importedAnswersRaw);
      state.importedAnswersError = '';
      state.answerFillStatus = state.importedAnswersList.length
        ? `已载入 ${state.importedAnswersList.length} 组 answers.json 结果`
        : '已清空答案 JSON';
    } catch (error) {
      state.importedAnswersList = [];
      state.importedAnswersError = error.message;
      state.answerFillStatus = error.message;
      throw error;
    }
  }

  function findImportedAnswersForExercise(exercise) {
    if (!exercise) {
      return null;
    }
    return state.importedAnswersList.find((item) => (
      (item.leafId && String(item.leafId) === String(exercise.leafId))
      || (item.leafTypeId && String(item.leafTypeId) === String(exercise.leafTypeId))
    )) || null;
  }

  function isVisibleElement(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function collectExerciseProblemBlocks() {
    const selector = [
      '[class*="problem"]',
      '[class*="question"]',
      '[class*="topic"]',
      '[class*="exercise"]',
      '.ant-form-item',
      'li',
      'section',
    ].join(', ');
    const controls = Array.from(document.querySelectorAll('input[type="radio"], input[type="checkbox"], textarea, input[type="text"], input:not([type])'));
    const candidates = new Set();

    Array.from(document.querySelectorAll(selector)).forEach((element) => {
      if (
        element instanceof HTMLElement
        && isVisibleElement(element)
        && element.querySelector('input[type="radio"], input[type="checkbox"], textarea, input[type="text"], input:not([type])')
      ) {
        candidates.add(element);
      }
    });

    controls.forEach((control) => {
      if (!(control instanceof HTMLElement) || !isVisibleElement(control)) {
        return;
      }
      const block = control.closest(selector);
      if (block instanceof HTMLElement && isVisibleElement(block)) {
        candidates.add(block);
      }
    });

    const list = Array.from(candidates).filter((element) => {
      if (!(element instanceof HTMLElement)) {
        return false;
      }
      const parent = element.parentElement && element.parentElement.closest(selector);
      return !(parent instanceof HTMLElement && candidates.has(parent));
    });

    return list.sort((a, b) => {
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        return -1;
      }
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
        return 1;
      }
      return 0;
    });
  }

  function triggerValueEvents(element) {
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setInputValue(element, value) {
    if (element instanceof HTMLTextAreaElement) {
      const descriptor = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      if (descriptor && descriptor.set) {
        descriptor.set.call(element, value);
      } else {
        element.value = value;
      }
      triggerValueEvents(element);
      return;
    }

    if (element instanceof HTMLInputElement) {
      const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
      if (descriptor && descriptor.set) {
        descriptor.set.call(element, value);
      } else {
        element.value = value;
      }
      triggerValueEvents(element);
    }
  }

  function normalizeChoiceToken(value) {
    const text = String(value || '').trim();
    const lower = text.toLowerCase();
    if (['true', '1', '对', '正确'].includes(lower) || ['对', '正确'].includes(text)) {
      return 'true';
    }
    if (['false', '0', '错', '错误'].includes(lower) || ['错', '错误'].includes(text)) {
      return 'false';
    }
    return text.toUpperCase();
  }

  function extractChoiceTokens(input) {
    const holder = input.closest('label') || input.closest('[class*="option"]') || input.parentElement || input;
    const text = htmlToText(holder.textContent || '');
    const firstToken = text.match(/^([A-Z])[\s.、:：)]/i);
    const tokens = new Set();
    const value = input.value ? normalizeChoiceToken(input.value) : '';
    if (value) {
      tokens.add(value);
    }
    if (firstToken && firstToken[1]) {
      tokens.add(normalizeChoiceToken(firstToken[1]));
    }
    if (/正确|对|true/i.test(text)) {
      tokens.add('true');
    }
    if (/错误|错|false/i.test(text)) {
      tokens.add('false');
    }
    return tokens;
  }

  function setCheckedState(input, checked) {
    if (!(input instanceof HTMLInputElement)) {
      return;
    }
    if (input.checked === checked) {
      return;
    }
    const clickable = input.closest('label') || input;
    clickable.click();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fillChoiceBlock(block, answerValue, mode) {
    const desired = Array.isArray(answerValue) ? answerValue.map((item) => normalizeChoiceToken(item)) : [normalizeChoiceToken(answerValue)];
    const type = mode === 'multiple' ? 'checkbox' : 'radio';
    const inputs = Array.from(block.querySelectorAll(`input[type="${type}"]`)).filter((input) => input instanceof HTMLInputElement);
    if (!inputs.length) {
      throw new Error(`当前题目未找到 ${type} 控件`);
    }

    const matchedInputs = [];
    for (const key of desired) {
      const matched = inputs.find((input) => extractChoiceTokens(input).has(key));
      if (!matched) {
        throw new Error(`未找到选项 ${key}`);
      }
      matchedInputs.push(matched);
    }

    if (mode === 'multiple') {
      inputs.forEach((input) => {
        setCheckedState(input, matchedInputs.includes(input));
      });
      return;
    }

    setCheckedState(matchedInputs[0], true);
  }

  function fillBlankBlock(block, answerValue) {
    const inputs = Array.from(block.querySelectorAll('textarea, input[type="text"], input:not([type])'))
      .filter((input) => input instanceof HTMLElement && isVisibleElement(input));
    if (!inputs.length) {
      throw new Error('当前题目未找到填空输入框');
    }
    const values = Array.isArray(answerValue)
      ? answerValue
      : (answerValue && typeof answerValue === 'object'
        ? Object.keys(answerValue).sort((a, b) => Number(a) - Number(b)).map((key) => answerValue[key])
        : [answerValue]);
    if (!values.length) {
      throw new Error('填空答案为空');
    }
    inputs.forEach((input, index) => {
      const value = values[Math.min(index, values.length - 1)];
      setInputValue(input, String(value));
    });
  }

  async function ensureExerciseDataLoaded(context) {
    if (state.exerciseData.length) {
      return state.exerciseData;
    }
    state.exercisesLoading = true;
    render();
    try {
      const { exercises, errors } = await loadExercisesReadonly(context);
      state.exerciseData = exercises;
      state.exercisesLoaded = true;
      rebuildExerciseAnswersText();
      if (!state.exerciseData.length && errors.length) {
        reportExerciseLoadErrors(errors, '自动读取习题失败');
        throw new Error(`练习列表读取失败，共 ${errors.length} 项异常`);
      }
      if (errors.length) {
        reportExerciseLoadErrors(errors, '自动读取习题部分失败');
      } else {
        pushLog(`自动读取习题完成，共 ${state.exerciseData.length} 组`);
      }
      return state.exerciseData;
    } finally {
      state.exercisesLoading = false;
      render();
    }
  }

  function findCurrentExerciseByContext(context) {
    if (!context) {
      return null;
    }
    if (context.pageType === 'exercise') {
      return state.exerciseData.find((exercise) => (
        String(exercise.leafId) === String(context.itemId)
        || String(exercise.leafTypeId) === String(context.itemId)
      )) || null;
    }
    return null;
  }

  function fillAnswersToCurrentPage(exercise, importedEntry) {
    const blocks = collectExerciseProblemBlocks();
    if (!blocks.length) {
      throw new Error('当前页面未识别到可填写的题目控件');
    }

    const problems = exercise.problems
      .slice()
      .sort((a, b) => Number(a.index) - Number(b.index));
    if (blocks.length < problems.length) {
      pushLog(`页面仅识别到 ${blocks.length} 个题目块，练习数据有 ${problems.length} 题，将按前 ${blocks.length} 题回填`);
    }

    let filledCount = 0;
    problems.forEach((problem, index) => {
      const answerValue = importedEntry.answers[String(problem.index)];
      if (answerValue === undefined) {
        return;
      }
      const block = blocks[index];
      if (!block) {
        return;
      }
      if (problem.type === 'SingleChoice' || problem.type === 'Judgement') {
        fillChoiceBlock(block, answerValue, 'single');
      } else if (problem.type === 'MultipleChoice') {
        fillChoiceBlock(block, answerValue, 'multiple');
      } else if (problem.type === 'FillBlank') {
        fillBlankBlock(block, answerValue);
      } else {
        throw new Error(`暂不支持自动回填的题型: ${problem.type}`);
      }
      filledCount += 1;
    });

    if (!filledCount) {
      throw new Error('当前练习没有匹配到可回填的答案');
    }
    return filledCount;
  }

  async function tryProblemAnswer(context, exercise, problem) {
    const preset = buildTrialSubmission(problem.rawProblem);
    if (!preset) {
      throw new Error(`暂不支持的题型: ${problem.type}`);
    }

    const payload = {
      leaf_id: exercise.leafId,
      classroom_id: Number(context.cid) || context.cid,
      exercise_id: exercise.leafTypeId,
      problem_id: problem.problemId,
      sign: context.sign,
      answers: {},
      answer: [],
    };
    payload[preset.field] = cloneAnswerValue(preset.value);

    const response = await postJson(PROBLEM_APPLY_URL, payload);
    if (response && response.detail) {
      throw new Error(String(response.detail));
    }

    if (response && Number(response.error_code) === 80001) {
      const existing = problem.rawProblem && problem.rawProblem.user ? problem.rawProblem.user[preset.field] : null;
      if (existing === null || existing === undefined || normalizeAnswerValue(existing) === '') {
        const message = response.msg || '题目已作答，但响应中没有可用答案';
        throw new Error(String(message));
      }
      return {
        source: 'existing',
        value: cloneAnswerValue(existing),
      };
    }

    const returned = (((response || {}).data) || {})[preset.field];
    if (returned === null || returned === undefined || normalizeAnswerValue(returned) === '') {
      const message = response && (response.msg || response.detail) ? response.msg || response.detail : '接口返回为空';
      throw new Error(String(message));
    }

    return {
      source: 'apply',
      value: cloneAnswerValue(returned),
    };
  }

  async function probeExerciseAnswers(context, exercises, waitMs) {
    for (const exercise of exercises) {
      pushLog(`开始试错练习: ${exercise.chapterName} / ${exercise.exerciseName}`);
      for (const problem of exercise.problems) {
        if (problem.trialAnswerValue !== null && problem.trialAnswerValue !== undefined) {
          continue;
        }
        pushLog(`正在试错第 ${problem.index} 题 [${problem.type}]`);
        try {
          const result = await tryProblemAnswer(context, exercise, problem);
          problem.trialAnswerValue = result.value;
          problem.trialAnswerText = normalizeAnswerValue(result.value);
          problem.trialStatus = result.source === 'existing' ? '已做答，直接读取答案' : '试错成功';
          if (problem.rawProblem && problem.rawProblem.user) {
            problem.rawProblem.user = {
              ...problem.rawProblem.user,
              answer: Array.isArray(result.value) ? cloneAnswerValue(result.value) : problem.rawProblem.user.answer,
              answers: !Array.isArray(result.value) && typeof result.value === 'object' ? cloneAnswerValue(result.value) : problem.rawProblem.user.answers,
            };
          }
          pushLog(`第 ${problem.index} 题答案: ${problem.trialAnswerText}`);
        } catch (error) {
          problem.trialStatus = `获取失败: ${error.message}`;
          pushLog(`第 ${problem.index} 题失败: ${error.message}`);
          if (/限速/.test(error.message)) {
            throw error;
          }
        }
        rebuildExerciseAnswersText();
        render();
        if (waitMs > 0) {
          await sleep(waitMs);
        }
      }
    }
  }

  function normalizeExerciseOptions(problem) {
    const content = (problem && problem.content) || {};
    const raw = content.Options || content.options || content.Choices || content.choices || [];
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.map((item, index) => {
      if (typeof item === 'string') {
        return `${String.fromCharCode(65 + index)}. ${htmlToText(item)}`;
      }
      if (item && typeof item === 'object') {
        const label = item.key || item.choice_key || item.id || String.fromCharCode(65 + index);
        const text = htmlToText(item.value || item.content || item.text || item.body || '');
        return `${label}. ${text}`.trim();
      }
      return String(item);
    });
  }

  function describeJsonShape(value) {
    if (Array.isArray(value)) {
      return `array(len=${value.length})`;
    }
    if (value === null) {
      return 'null';
    }
    if (value === undefined) {
      return 'undefined';
    }
    if (typeof value === 'object') {
      const keys = Object.keys(value);
      return `object(keys=${keys.slice(0, 8).join(',')}${keys.length > 8 ? ',...' : ''})`;
    }
    return `${typeof value}(${String(value).slice(0, 80)})`;
  }

  function isProblemLike(item) {
    return !!(item && typeof item === 'object' && ('problem_id' in item || 'content' in item || 'index' in item));
  }

  function objectValuesToProblems(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const values = Object.values(value);
    if (values.length && values.every((item) => isProblemLike(item))) {
      return values;
    }
    return null;
  }

  function readPathValue(obj, path) {
    let current = obj;
    for (const key of path) {
      if (!current || typeof current !== 'object' || !(key in current)) {
        return undefined;
      }
      current = current[key];
    }
    return current;
  }

  function extractExerciseProblems(exerciseJson) {
    const candidatePaths = [
      ['data', 'problems'],
      ['data', 'problem_list'],
      ['data', 'exercise', 'problems'],
      ['data', 'result', 'problems'],
      ['data', 'problems', 'results'],
      ['data', 'problems', 'items'],
      ['problems'],
    ];

    for (const path of candidatePaths) {
      const value = readPathValue(exerciseJson, path);
      if (Array.isArray(value)) {
        return {
          problems: value,
          source: path.join('.'),
        };
      }
      const objectValues = objectValuesToProblems(value);
      if (objectValues) {
        return {
          problems: objectValues,
          source: `${path.join('.')} (object-values)`,
        };
      }
    }

    const dataShape = describeJsonShape(exerciseJson && exerciseJson.data);
    const problemShape = describeJsonShape(readPathValue(exerciseJson, ['data', 'problems']));
    return {
      problems: null,
      source: '',
      diagnostic: `data=${dataShape}; data.problems=${problemShape}`,
    };
  }

  async function fetchExerciseProblemsWithFallbacks(context, leaf, leafTypeId, leafInfo) {
    const diagnostics = [];
    const cacheKeys = [String(leafTypeId), String(leaf && leaf.leafId ? leaf.leafId : '')].filter(Boolean);

    for (const key of cacheKeys) {
      const cached = state.exerciseApiPayloads[key];
      if (!cached) {
        continue;
      }
      const extracted = extractExerciseProblems(cached.payload);
      if (Array.isArray(extracted.problems)) {
        return {
          problems: extracted.problems,
          source: `${cached.source} -> ${extracted.source}`,
          diagnostics,
        };
      }
      diagnostics.push(`captured:${key} -> ${extracted.diagnostic || '题目结构无法识别'}`);
    }

    const exerciseUrl = `${EXERCISE_LIST_URL}${encodeURIComponent(leafTypeId)}/`;
    let exerciseJson;
    try {
      exerciseJson = await fetchJson(exerciseUrl);
    } catch (error) {
      diagnostics.push(`exercise_list:${leafTypeId} -> 请求失败: ${error.message}`);
      exerciseJson = null;
    }

    if (exerciseJson) {
      const extracted = extractExerciseProblems(exerciseJson);
      if (Array.isArray(extracted.problems)) {
        return {
          problems: extracted.problems,
          source: `exercise_list:${leafTypeId} -> ${extracted.source}`,
          diagnostics,
        };
      }
      diagnostics.push(`exercise_list:${leafTypeId} -> ${extracted.diagnostic || '题目结构无法识别'}`);
    }

    const fallbackFromLeafInfo = extractExerciseProblems(leafInfo);
    if (Array.isArray(fallbackFromLeafInfo.problems)) {
      return {
        problems: fallbackFromLeafInfo.problems,
        source: `leaf_info -> ${fallbackFromLeafInfo.source}`,
        diagnostics,
      };
    }

    diagnostics.push(`leaf_info -> ${fallbackFromLeafInfo.diagnostic || '题目结构无法识别'}`);
    return {
      problems: null,
      source: '',
      diagnostics,
    };
  }

  async function fetchJson(url) {
    if (!nativeFetch) {
      throw new Error('当前页面不支持 fetch');
    }
    const response = await nativeFetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildApiHeaders({
        accept: 'application/json, text/plain, */*',
        'x-xtzx-helper': '1',
      }),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  }

  async function loadExercisesReadonly(context) {
    const chapterUrl = `${INDEX_JSON_URL}?cid=${encodeURIComponent(context.cid)}&sign=${encodeURIComponent(context.sign)}`;
    pushLog('正在读取课程章节与练习列表（只读）');
    const indexJson = await fetchJson(chapterUrl);
    const chapters = (((indexJson || {}).data || {}).course_chapter) || [];
    const leaves = [];

    for (const chapter of chapters) {
      const chapterName = chapter && chapter.name ? chapter.name : '未命名章节';
      const sections = Array.isArray(chapter && chapter.section_leaf_list) ? chapter.section_leaf_list : [];
      for (const section of sections) {
        const hasLeafList = !!(section && typeof section === 'object' && Object.prototype.hasOwnProperty.call(section, 'leaf_list'));
        if (hasLeafList) {
          const courseLeafs = Array.isArray(section.leaf_list) ? section.leaf_list : [];
          if (!Array.isArray(section.leaf_list)) {
            pushLog(`章节 ${chapterName} 的 section ${section && section.name ? section.name : '未命名'} 存在 leaf_list 字段，但不是数组，已跳过`);
          }
          for (const leaf of courseLeafs) {
            leaves.push({
              chapterName,
              exerciseName: leaf && leaf.name ? leaf.name : '未命名练习',
              leafId: leaf && leaf.id,
            });
          }
        } else {
          leaves.push({
            chapterName,
            exerciseName: section && section.name ? section.name : '未命名练习',
            leafId: section && section.id,
          });
        }
      }
    }

    const results = [];
    const errors = [];
    for (const leaf of leaves) {
      if (!leaf.leafId) {
        continue;
      }
      const leafInfoUrl = `${LEAF_INFO_BASE_URL}${context.cid}/${leaf.leafId}/?sign=${encodeURIComponent(context.sign)}`;
      let leafInfo;
      try {
        leafInfo = await fetchJson(leafInfoUrl);
      } catch (error) {
        errors.push(`读取练习 ${leaf.leafId} (${leaf.exerciseName}) 的 leaf_info 失败: ${error.message}`);
        continue;
      }
      const leafTypeId = (((leafInfo || {}).data || {}).content_info || {}).leaf_type_id;
      if (leafTypeId === null || leafTypeId === undefined) {
        continue;
      }

      const fetched = await fetchExerciseProblemsWithFallbacks(context, leaf, leafTypeId, leafInfo);
      const problems = fetched.problems;
      if (!Array.isArray(problems)) {
        errors.push(`练习 ${leafTypeId} (${leaf.exerciseName}) 取题失败: ${fetched.diagnostics.join(' | ')}`);
        continue;
      }

      results.push({
        chapterName: leaf.chapterName,
        exerciseName: leaf.exerciseName,
        leafId: leaf.leafId,
        leafTypeId,
        problemsSource: fetched.source,
        problems: problems.map((problem, index) => ({
          index: problem && problem.index ? problem.index : index + 1,
          problemId: problem && problem.problem_id ? problem.problem_id : '',
          type: (((problem || {}).content || {}).Type) || 'Unknown',
          title: htmlToText((((problem || {}).content || {}).Body) || ''),
          options: normalizeExerciseOptions(problem),
          userAnswer: normalizeExerciseAnswer(problem),
          trialAnswerText: '',
          trialAnswerValue: null,
          trialStatus: '',
          rawProblem: problem,
        })),
      });
    }

    return {
      exercises: results,
      errors,
    };
  }

  function getPanelStyle() {
    if (!state.panelPosition) {
      return '';
    }
    return `left:${state.panelPosition.left}px;top:${state.panelPosition.top}px;right:auto;bottom:auto;`;
  }

  function isSectionOpen(key) {
    return !!state.sectionOpen[key];
  }

  function setSectionOpen(key, open) {
    state.sectionOpen = {
      ...state.sectionOpen,
      [key]: !!open,
    };
  }

  function createDisclosureHtml(key, title, content) {
    return `
      <details class="xtzx-disclosure" data-section-key="${key}" ${isSectionOpen(key) ? 'open' : ''}>
        <summary>${title}</summary>
        <div class="xtzx-disclosure-body">${content}</div>
      </details>
    `;
  }

  function clampPanelPosition(left, top) {
    const width = Math.min(360, Math.max(280, window.innerWidth - 24));
    const maxLeft = Math.max(12, window.innerWidth - width - 12);
    const maxTop = Math.max(12, window.innerHeight - 72);
    return {
      left: Math.min(Math.max(12, left), maxLeft),
      top: Math.min(Math.max(12, top), maxTop),
    };
  }

  function ensurePanelInViewport() {
    if (!state.panelPosition) {
      return;
    }
    state.panelPosition = clampPanelPosition(state.panelPosition.left, state.panelPosition.top);
  }

  function addStyles() {
    GM_addStyle(`
      #xtzx-helper-panel {
        position: fixed;
        right: 16px;
        bottom: 16px;
        z-index: 999999;
        width: min(380px, calc(100vw - 24px));
        max-width: calc(100vw - 24px);
        max-height: calc(100vh - 24px);
        overflow: hidden;
        border-radius: 18px;
        background: linear-gradient(180deg, rgba(255, 255, 255, 0.99), rgba(247, 247, 247, 0.98));
        color: #111111;
        box-shadow: 0 20px 60px rgba(120, 120, 120, 0.18);
        border: 1px solid rgba(0, 0, 0, 0.08);
        font: 14px/1.45 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      #xtzx-helper-panel * {
        box-sizing: border-box;
      }
      #xtzx-helper-panel .xtzx-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 14px 16px 10px;
        font-size: 15px;
        font-weight: 700;
        cursor: move;
        user-select: none;
        border-bottom: 1px solid rgba(0, 0, 0, 0.08);
      }
      #xtzx-helper-panel .xtzx-title {
        min-width: 0;
        letter-spacing: 0.02em;
        color: #111111;
      }
      #xtzx-helper-panel .xtzx-actions {
        display: flex;
        gap: 6px;
        flex-shrink: 0;
      }
      #xtzx-helper-panel .xtzx-icon-btn {
        width: 28px;
        height: 28px;
        margin: 0;
        padding: 0;
        border-radius: 8px;
        background: rgba(0, 0, 0, 0.03);
        border: 1px solid rgba(0, 0, 0, 0.1);
        font-size: 16px;
        line-height: 28px;
        color: #222222;
      }
      #xtzx-helper-panel .xtzx-body {
        padding: 12px 16px 16px;
        max-height: calc(100vh - 92px);
        overflow: auto;
      }
      #xtzx-helper-panel .xtzx-tabs {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-bottom: 12px;
      }
      #xtzx-helper-panel .xtzx-tab {
        margin-top: 0;
        border: 1px solid rgba(0, 0, 0, 0.1);
        background: #f0f0f0;
        color: #4d4d4d;
      }
      #xtzx-helper-panel .xtzx-tab.is-active {
        background: linear-gradient(135deg, #2f2f2f, #111111);
        color: #ffffff;
      }
      #xtzx-helper-panel .xtzx-block {
        margin-bottom: 10px;
        padding: 11px 12px;
        border-radius: 12px;
        background: #fafafa;
        border: 1px solid rgba(0, 0, 0, 0.08);
      }
      #xtzx-helper-panel .xtzx-safety {
        background: #f5f5f5;
        border: 1px solid rgba(0, 0, 0, 0.1);
      }
      #xtzx-helper-panel .xtzx-label {
        margin-bottom: 4px;
        font-size: 12px;
        font-weight: 700;
        color: #111111;
        letter-spacing: 0.03em;
      }
      #xtzx-helper-panel .xtzx-value {
        word-break: break-all;
        color: #303030;
      }
      #xtzx-helper-panel .xtzx-ok {
        color: #111111;
      }
      #xtzx-helper-panel .xtzx-warn {
        color: #666666;
      }
      #xtzx-helper-panel input {
        width: 100%;
        border: 1px solid rgba(0, 0, 0, 0.12);
        background: #ffffff;
        color: #111111;
        border-radius: 10px;
        padding: 10px 12px;
        margin-bottom: 10px;
      }
      #xtzx-helper-panel textarea {
        width: 100%;
        min-height: 148px;
        border: 1px solid rgba(0, 0, 0, 0.12);
        background: #ffffff;
        color: #111111;
        border-radius: 10px;
        padding: 10px 12px;
        resize: vertical;
        font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      }
      #xtzx-helper-panel .xtzx-field-label {
        margin-bottom: 4px;
        font-size: 12px;
        color: #222222;
      }
      #xtzx-helper-panel .xtzx-field-help {
        margin: -6px 0 10px;
        font-size: 11px;
        color: #767676;
      }
      #xtzx-helper-panel .xtzx-file-picker {
        display: none;
      }
      #xtzx-helper-panel .xtzx-dropzone {
        margin-bottom: 10px;
        padding: 12px 14px;
        border-radius: 12px;
        border: 1px dashed rgba(0, 0, 0, 0.18);
        background: #f7f7f7;
        color: #2b2b2b;
        text-align: center;
      }
      #xtzx-helper-panel .xtzx-dropzone.is-dragover {
        background: #ececec;
        border-color: rgba(0, 0, 0, 0.34);
      }
      #xtzx-helper-panel .xtzx-dropzone-title {
        font-weight: 700;
        color: #111111;
      }
      #xtzx-helper-panel .xtzx-dropzone-help {
        margin-top: 4px;
        font-size: 12px;
        color: #666666;
      }
      #xtzx-helper-panel .xtzx-import-summary {
        margin-bottom: 10px;
        padding: 10px 12px;
        border-radius: 12px;
        background: #f7f7f7;
        border: 1px solid rgba(0, 0, 0, 0.08);
      }
      #xtzx-helper-panel .xtzx-import-summary strong {
        color: #111111;
      }
      #xtzx-helper-panel .xtzx-action-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-bottom: 10px;
      }
      #xtzx-helper-panel textarea.xtzx-import-textarea {
        min-height: 108px;
      }
      #xtzx-helper-panel .xtzx-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      #xtzx-helper-panel .xtzx-mini-row {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
        margin-bottom: 10px;
      }
      #xtzx-helper-panel button {
        width: 100%;
        border: 1px solid rgba(0, 0, 0, 0.12);
        border-radius: 10px;
        padding: 10px 12px;
        margin-top: 6px;
        background: linear-gradient(135deg, #191919, #000000);
        color: #ffffff;
        font-weight: 700;
        cursor: pointer;
      }
      #xtzx-helper-panel button.xtzx-secondary {
        background: linear-gradient(135deg, #f1f1f1, #dcdcdc);
        color: #222222;
      }
      #xtzx-helper-panel button.xtzx-mini {
        margin-top: 0;
        padding: 8px 10px;
        font-size: 12px;
      }
      #xtzx-helper-panel button:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      #xtzx-helper-panel .xtzx-logs {
        white-space: pre-wrap;
        color: #2f2f2f;
      }
      #xtzx-helper-panel .xtzx-exercise-list {
        display: grid;
        gap: 10px;
      }
      #xtzx-helper-panel .xtzx-exercise-item {
        padding: 10px 12px;
        border-radius: 10px;
        background: #f7f7f7;
        border: 1px solid rgba(0, 0, 0, 0.08);
      }
      #xtzx-helper-panel .xtzx-exercise-problem {
        margin-top: 8px;
        padding-top: 8px;
        border-top: 1px solid rgba(0, 0, 0, 0.08);
      }
      #xtzx-helper-panel .xtzx-disclosure {
        margin-bottom: 10px;
        border-radius: 12px;
        background: #f8f8f8;
        border: 1px solid rgba(0, 0, 0, 0.08);
        overflow: hidden;
      }
      #xtzx-helper-panel .xtzx-disclosure summary {
        list-style: none;
        cursor: pointer;
        padding: 10px 12px;
        font-size: 12px;
        font-weight: 700;
        color: #111111;
      }
      #xtzx-helper-panel .xtzx-disclosure summary::-webkit-details-marker {
        display: none;
      }
      #xtzx-helper-panel .xtzx-disclosure summary::after {
        content: '+';
        float: right;
        color: #666666;
      }
      #xtzx-helper-panel .xtzx-disclosure[open] summary::after {
        content: '-';
      }
      #xtzx-helper-panel .xtzx-disclosure-body {
        padding: 0 12px 12px;
      }
      #xtzx-helper-panel .xtzx-kpi {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-bottom: 10px;
      }
      #xtzx-helper-panel .xtzx-kpi-card {
        padding: 10px 12px;
        border-radius: 12px;
        background: #fafafa;
        border: 1px solid rgba(0, 0, 0, 0.08);
      }
      #xtzx-helper-panel .xtzx-note {
        margin-bottom: 10px;
        padding: 10px 12px;
        border-radius: 12px;
        background: #f6f6f6;
        border: 1px dashed rgba(0, 0, 0, 0.12);
      }
      #xtzx-helper-panel.xtzx-collapsed .xtzx-body {
        display: none;
      }
      @media (max-width: 640px) {
        #xtzx-helper-panel {
          right: 12px;
          bottom: 12px;
          width: calc(100vw - 24px);
          max-height: calc(100vh - 24px);
        }
        #xtzx-helper-panel .xtzx-body {
          max-height: calc(100vh - 84px);
        }
      }
    `);
  }

  function render() {
    const panel = document.getElementById('xtzx-helper-panel');
    if (!panel) {
      return;
    }

    if (state.panelClosed) {
      panel.remove();
      return;
    }

    const context = state.context;
    const template = state.template;
    const savedForm = loadFormState();
    const previousBody = panel.querySelector('.xtzx-body');
    const previousScrollTop = previousBody ? previousBody.scrollTop : 0;
    const status = context
      ? (template ? '已识别页面与 heartbeat，可刷视频；练习页也可做大号答案回填' : '已识别页面；播放视频后可抓 heartbeat，练习页可直接做大号答案回填')
      : '等待识别学堂在线页面上下文';
    const currentPageText = context
      ? `sign=${context.sign} | cid=${context.cid} | 页面=${context.pageType} | 当前ID=${context.itemId}`
      : '未识别到 learn 页面上下文';
    const diagnosticsContent = `
      <div class="xtzx-value">${currentPageText}</div>
      <div class="xtzx-value">${template ? `heartbeat 模板: u=${template.u} | c=${template.c} | skuid=${template.skuid} | d=${template.d}` : '尚未捕获 heartbeat 参数'}</div>
      <div class="xtzx-value">chapter: ${state.chapterUrl ? '已捕获' : '未捕获'} | heartbeat: ${state.heartbeatUrl ? '已捕获' : '未捕获'}</div>
      <div class="xtzx-value">${state.accountId ? `识别账号 u=${state.accountId}` : '当前尚未识别账号 u'}</div>
    `;
    const mainViewHtml = `
      <div class="xtzx-note">
        <div class="xtzx-label">大号模式</div>
        <div class="xtzx-value">只做刷视频和答案回填，不会调用小号试错提交。</div>
      </div>
      <div class="xtzx-row">
        <div>
          <div class="xtzx-field-label">起始视频 ID</div>
          <input id="xtzx-start" inputmode="numeric" placeholder="例如 75277187" />
          <div class="xtzx-field-help">通常只填这个就够了。</div>
        </div>
        <div>
          <div class="xtzx-field-label">结束视频 ID（可选）</div>
          <input id="xtzx-end" inputmode="numeric" placeholder="留空则自动一直往后刷" />
          <div class="xtzx-field-help">只有想限定区间时才填。</div>
        </div>
      </div>
      <div class="xtzx-mini-row">
        <button id="xtzx-fill-current" class="xtzx-secondary xtzx-mini" type="button">填当前</button>
        <button id="xtzx-fill-plus5" class="xtzx-secondary xtzx-mini" type="button">当前到+5</button>
        <button id="xtzx-clear-end" class="xtzx-secondary xtzx-mini" type="button">清空结束</button>
      </div>
      <div class="xtzx-row">
        <div>
          <div class="xtzx-field-label">视频时长秒数</div>
          <input id="xtzx-duration" inputmode="numeric" placeholder="默认 1500 秒，约 25 分钟" />
          <div class="xtzx-field-help">优先动态获取每个视频时长；取不到时回退这里。</div>
        </div>
        <div>
          <div class="xtzx-field-label">间隔毫秒</div>
          <input id="xtzx-wait" inputmode="numeric" placeholder="默认 5000" />
          <div class="xtzx-field-help">视频多时可调大，降低限速风险。</div>
        </div>
      </div>
      <button id="xtzx-current">刷当前视频</button>
      <button id="xtzx-range">从起始开始刷</button>
      <button id="xtzx-clear" class="xtzx-secondary">清空自动模板</button>
      ${createDisclosureHtml('mainAnswers', '大号答案回填', `
        <div class="xtzx-import-summary">
          <div class="xtzx-value"><strong>安全模式</strong>：只回填到当前练习页控件，不会自动提交。</div>
          <div class="xtzx-value">${state.importedAnswersError ? `答案 JSON 状态: ${state.importedAnswersError}` : (state.answerFillStatus || (state.importedAnswersList.length ? `已载入 ${state.importedAnswersList.length} 组答案` : '尚未载入答案 JSON'))}</div>
        </div>
        <div id="xtzx-answers-dropzone" class="xtzx-dropzone">
          <div class="xtzx-dropzone-title">拖入 answers.json</div>
          <div class="xtzx-dropzone-help">也可以用下面按钮选文件，或直接把 JSON 粘贴到文本框里</div>
        </div>
        <input id="xtzx-import-answers-file" class="xtzx-file-picker" type="file" accept=".json,application/json" />
        <div class="xtzx-action-row">
          <button id="xtzx-pick-answers-file" class="xtzx-secondary" type="button">选择 JSON 文件</button>
          <button id="xtzx-use-probed-answers" class="xtzx-secondary">载入小号结果</button>
        </div>
        <div class="xtzx-field-label">answers.json 内容</div>
        <textarea id="xtzx-import-answers" class="xtzx-import-textarea" placeholder="把 answers.json 粘贴到这里"></textarea>
        <div class="xtzx-action-row">
          <button id="xtzx-parse-answers" class="xtzx-secondary">解析答案 JSON</button>
          <button id="xtzx-fill-page-answers" class="xtzx-secondary">回填当前练习页</button>
        </div>
      `)}
    `;
    const smallExercisesContent = state.exerciseData.length ? `
      <div class="xtzx-exercise-list">
        ${state.exerciseData.map((exercise) => `
          <div class="xtzx-exercise-item">
            <div class="xtzx-label">${exercise.chapterName} / ${exercise.exerciseName}</div>
            <div class="xtzx-value">leafId=${exercise.leafId} | exerciseId=${exercise.leafTypeId}</div>
            <div class="xtzx-value">${exercise.problemsSource ? `题目来源: ${exercise.problemsSource}` : ''}</div>
            ${exercise.problems.map((problem) => `
              <div class="xtzx-exercise-problem">
                <div class="xtzx-value">${problem.index}. [${problem.type}] ${problem.title || '题干为空'}</div>
                ${problem.options.length ? `<div class="xtzx-value">${problem.options.join('<br>')}</div>` : ''}
                <div class="xtzx-value">${problem.userAnswer ? `当前已做答案: ${problem.userAnswer}` : '当前未检测到已做答案'}</div>
                <div class="xtzx-value">${problem.trialAnswerText ? `试错答案: ${problem.trialAnswerText}` : '尚未试错获取答案'}</div>
                <div class="xtzx-value">${problem.trialStatus || ''}</div>
              </div>
            `).join('')}
          </div>
        `).join('')}
      </div>
    ` : '<div class="xtzx-value">尚未读取习题。可以先预览，也可以直接试错拿答案。</div>';
    const smallViewHtml = `
      <div class="xtzx-note">
        <div class="xtzx-label">小号模式</div>
        <div class="xtzx-value">只给测试小号使用。开始试错前会连续确认是否为小号。</div>
      </div>
      <div class="xtzx-row">
        <div>
          <div class="xtzx-field-label">习题试错间隔毫秒</div>
          <input id="xtzx-exercise-wait" inputmode="numeric" placeholder="默认 3000" />
          <div class="xtzx-field-help">建议保持偏大，避免触发限速。</div>
        </div>
        <div>
          <div class="xtzx-field-label">试错状态</div>
          <div class="xtzx-kpi-card">
            <div class="xtzx-value ${state.exerciseTrialRunning ? 'xtzx-warn' : 'xtzx-ok'}">${state.exerciseTrialRunning ? '正在逐题提交占位答案...' : '空闲'}</div>
          </div>
        </div>
      </div>
      ${createDisclosureHtml('smallNotice', '小号说明', `
        <div class="xtzx-value">如果当前登录是大号，请不要点击下面任何一个小号按钮。</div>
        <div class="xtzx-value">本章作业类题目优先使用页面真实加载时捕获到的练习响应；如果刚进入课程，先正常打开一次作业页再点下面按钮。</div>
      `)}
      <button id="xtzx-load-exercises" class="xtzx-secondary">小号预览习题</button>
      <button id="xtzx-probe-exercises" class="xtzx-secondary">小号试错拿答案</button>
      <button id="xtzx-copy-answers" class="xtzx-secondary">复制答案 JSON</button>
      ${createDisclosureHtml('smallExercises', '小号习题预览', `
        <div class="xtzx-value">${state.exercisesLoading ? '正在读取习题...' : state.exerciseTrialRunning ? '正在试错并提取答案...' : state.exerciseData.length ? `已读取 ${state.exerciseData.length} 组练习` : '尚未读取。'}</div>
        ${smallExercisesContent}
      `)}
      ${state.exerciseAnswersText ? createDisclosureHtml('smallAnswerJson', '小号答案 JSON', `
        <textarea readonly>${state.exerciseAnswersText}</textarea>
      `) : ''}
    `;
    panel.className = state.panelCollapsed ? 'xtzx-collapsed' : '';
    panel.setAttribute('style', getPanelStyle());
    panel.innerHTML = `
      <div class="xtzx-header" id="xtzx-drag-handle">
        <div class="xtzx-title">学堂在线助手</div>
        <div class="xtzx-actions">
          <button id="xtzx-toggle" class="xtzx-icon-btn xtzx-secondary" type="button">${state.panelCollapsed ? '+' : '-'}</button>
          <button id="xtzx-close" class="xtzx-icon-btn xtzx-secondary" type="button">×</button>
        </div>
      </div>
      <div class="xtzx-body">
        <div class="xtzx-tabs">
          <button id="xtzx-tab-main" class="xtzx-tab ${state.activeView === 'main' ? 'is-active' : ''}" type="button">大号界面</button>
          <button id="xtzx-tab-small" class="xtzx-tab ${state.activeView === 'trial' ? 'is-active' : ''}" type="button">小号界面</button>
        </div>
        <div class="xtzx-block">
          <div class="xtzx-label">状态</div>
          <div class="xtzx-value ${context && template ? 'xtzx-ok' : 'xtzx-warn'}">${status}</div>
        </div>
        <div class="xtzx-kpi">
          <div class="xtzx-kpi-card">
            <div class="xtzx-label">页面</div>
            <div class="xtzx-value">${context ? `${context.pageType} / ${context.itemId}` : '未识别'}</div>
          </div>
          <div class="xtzx-kpi-card">
            <div class="xtzx-label">账号</div>
            <div class="xtzx-value">${state.accountId ? `u=${state.accountId}` : '未识别'}</div>
          </div>
        </div>
        ${state.activeView === 'main' ? mainViewHtml : smallViewHtml}
        ${createDisclosureHtml('diagnostics', '诊断信息', diagnosticsContent)}
        ${createDisclosureHtml('logs', '日志', `<div class="xtzx-logs">${state.logs.join('\n') || '暂无日志'}</div>`)}
      </div>
    `;

    const startInput = panel.querySelector('#xtzx-start');
    const endInput = panel.querySelector('#xtzx-end');
    const durationInput = panel.querySelector('#xtzx-duration');
    const waitInput = panel.querySelector('#xtzx-wait');
    const exerciseWaitInput = panel.querySelector('#xtzx-exercise-wait');
    const importAnswersTextarea = panel.querySelector('#xtzx-import-answers');
    const importAnswersFileInput = panel.querySelector('#xtzx-import-answers-file');
    const answersDropzone = panel.querySelector('#xtzx-answers-dropzone');
    const tabMainButton = panel.querySelector('#xtzx-tab-main');
    const tabSmallButton = panel.querySelector('#xtzx-tab-small');
    const currentButton = panel.querySelector('#xtzx-current');
    const rangeButton = panel.querySelector('#xtzx-range');
    const pickAnswersFileButton = panel.querySelector('#xtzx-pick-answers-file');
    const useProbedAnswersButton = panel.querySelector('#xtzx-use-probed-answers');
    const parseAnswersButton = panel.querySelector('#xtzx-parse-answers');
    const fillPageAnswersButton = panel.querySelector('#xtzx-fill-page-answers');
    const loadExercisesButton = panel.querySelector('#xtzx-load-exercises');
    const probeExercisesButton = panel.querySelector('#xtzx-probe-exercises');
    const copyAnswersButton = panel.querySelector('#xtzx-copy-answers');
    const clearButton = panel.querySelector('#xtzx-clear');
    const toggleButton = panel.querySelector('#xtzx-toggle');
    const closeButton = panel.querySelector('#xtzx-close');
    const dragHandle = panel.querySelector('#xtzx-drag-handle');
    const fillCurrentButton = panel.querySelector('#xtzx-fill-current');
    const fillPlus5Button = panel.querySelector('#xtzx-fill-plus5');
    const clearEndButton = panel.querySelector('#xtzx-clear-end');

    const nextBody = panel.querySelector('.xtzx-body');
    if (nextBody) {
      nextBody.scrollTop = previousScrollTop;
    }

    panel.querySelectorAll('.xtzx-disclosure').forEach((details) => {
      details.addEventListener('toggle', () => {
        if (details instanceof HTMLDetailsElement) {
          setSectionOpen(details.dataset.sectionKey || '', details.open);
        }
      });
    });

    if (startInput && endInput) {
      if (context) {
        startInput.value = String(savedForm.start || (Number.isInteger(context.videoId) ? context.videoId : ''));
        endInput.value = String(savedForm.end || '');
      } else {
        startInput.value = String(savedForm.start || '');
        endInput.value = String(savedForm.end || '');
      }
    }
    if (durationInput) {
      durationInput.value = String(savedForm.duration || (template && template.d) || DEFAULT_DURATION);
    }
    if (waitInput) {
      waitInput.value = String(savedForm.wait || DEFAULT_WAIT_MS);
    }
    if (exerciseWaitInput) {
      exerciseWaitInput.value = String(savedForm.exerciseWait || DEFAULT_EXERCISE_WAIT_MS);
    }
    if (importAnswersTextarea) {
      importAnswersTextarea.value = state.importedAnswersRaw || '';
    }

    function persistInputs() {
      saveFormState({
        start: startInput ? startInput.value.trim() : savedForm.start || '',
        end: endInput ? endInput.value.trim() : savedForm.end || '',
        duration: durationInput ? durationInput.value.trim() : savedForm.duration || '',
        wait: waitInput ? waitInput.value.trim() : savedForm.wait || '',
        exerciseWait: exerciseWaitInput ? exerciseWaitInput.value.trim() : savedForm.exerciseWait || '',
      });
    }

    [startInput, endInput, durationInput, waitInput, exerciseWaitInput].filter(Boolean).forEach((input) => {
      input.addEventListener('change', persistInputs);
      input.addEventListener('blur', persistInputs);
    });

    const lockButtons = [
      currentButton,
      rangeButton,
      useProbedAnswersButton,
      parseAnswersButton,
      fillPageAnswersButton,
      loadExercisesButton,
      probeExercisesButton,
      copyAnswersButton,
      clearButton,
    ].filter(Boolean);

    const withLock = async (fn) => {
      lockButtons.forEach((button) => {
        button.disabled = true;
      });
      try {
        await fn();
      } finally {
        lockButtons.forEach((button) => {
          button.disabled = false;
        });
      }
    };

    function resolveDuration() {
      const value = Number((durationInput && durationInput.value) || (template && template.d) || DEFAULT_DURATION);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error('视频时长必须是正数');
      }
      return Math.floor(value);
    }

    function resolveWait() {
      const value = Number((waitInput && waitInput.value) || DEFAULT_WAIT_MS);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error('间隔毫秒不能小于 0');
      }
      return Math.floor(value);
    }

    function resolveExerciseWait() {
      const value = Number((exerciseWaitInput && exerciseWaitInput.value) || DEFAULT_EXERCISE_WAIT_MS);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error('习题试错间隔毫秒不能小于 0');
      }
      return Math.floor(value);
    }

    if (tabMainButton) {
      tabMainButton.addEventListener('click', () => {
        state.activeView = 'main';
        render();
      });
    }

    if (tabSmallButton) {
      tabSmallButton.addEventListener('click', () => {
        state.activeView = 'trial';
        render();
      });
    }

    async function runRange(startId, endId) {
      if (!state.context) {
        throw new Error('当前页面 URL 还未识别成功');
      }
      if (!state.template) {
        throw new Error('还没抓到 heartbeat 参数，先播放视频几秒');
      }

      const from = Number(startId);
      const hasManualEnd = String(endId || '').trim() !== '';
      const to = hasManualEnd ? Number(endId) : null;
      if (!Number.isInteger(from)) {
        throw new Error('起始视频 ID 必须是整数');
      }
      if (hasManualEnd && !Number.isInteger(to)) {
        throw new Error('结束视频 ID 必须是整数');
      }
      if (hasManualEnd && to < from) {
        throw new Error('结束视频 ID 不能小于起始视频 ID');
      }

      const fallbackDuration = resolveDuration();
      const waitMs = resolveWait();
      persistInputs();

      for (let videoId = from; ; videoId += 1) {
        if (hasManualEnd && videoId > to) {
          break;
        }
        if (!hasManualEnd) {
          const leafInfo = await fetchLeafInfo(state.context, videoId);
          if (!leafInfo) {
            pushLog(`视频 ${videoId} 已获取不到 leaf_info，自动停止连续刷课`);
            break;
          }
        }
        if (await isVideoCompleted(state.context, videoId)) {
          continue;
        }
        const dynamicDuration = await fetchVideoDuration(state.context, videoId);
        const duration = dynamicDuration || fallbackDuration;
        const templateToUse = { ...state.template, d: duration };
        saveTemplate(templateToUse);
        if (!dynamicDuration) {
          pushLog(`视频 ${videoId} 未动态取到时长，回退使用 ${duration}s`);
        }
        pushLog(`正在提交视频 ${videoId}, duration=${duration}`);
        await postHeartbeat(templateToUse, state.context, videoId, duration);
        pushLog(`视频 ${videoId} 提交成功`);
        if ((!hasManualEnd || videoId < to) && waitMs > 0) {
          await sleep(waitMs);
        }
      }
    }

    if (currentButton) {
      currentButton.addEventListener('click', () => withLock(async () => {
        if (!state.context || !Number.isInteger(state.context.videoId)) {
          throw new Error('当前不是 video 页面，无法直接刷当前视频');
        }
        await runRange(state.context && state.context.videoId, state.context && state.context.videoId);
      }).catch((error) => {
        state.lastError = error.message;
        pushLog(`失败: ${error.message}`);
      }));
    }

    if (rangeButton && startInput && endInput) {
      rangeButton.addEventListener('click', () => withLock(async () => {
        await runRange(startInput.value.trim(), endInput.value.trim());
      }).catch((error) => {
        state.lastError = error.message;
        pushLog(`失败: ${error.message}`);
      }));
    }

    if (importAnswersTextarea) {
      importAnswersTextarea.addEventListener('change', () => {
        state.importedAnswersRaw = importAnswersTextarea.value;
        saveImportedAnswersRaw(state.importedAnswersRaw);
      });
      importAnswersTextarea.addEventListener('blur', () => {
        state.importedAnswersRaw = importAnswersTextarea.value;
        saveImportedAnswersRaw(state.importedAnswersRaw);
      });
    }

    if (pickAnswersFileButton && importAnswersFileInput) {
      pickAnswersFileButton.addEventListener('click', () => {
        if (typeof importAnswersFileInput.showPicker === 'function') {
          importAnswersFileInput.showPicker();
          return;
        }
        importAnswersFileInput.click();
      });
    }

    if (importAnswersFileInput) {
      importAnswersFileInput.addEventListener('change', () => {
        withLock(async () => {
          const [file] = Array.from(importAnswersFileInput.files || []);
          if (!file) {
            return;
          }
          await importAnswersFile(file);
        }).catch((error) => {
          state.lastError = error.message;
          pushLog(`载入答案文件失败: ${error.message}`);
        }).finally(() => {
          importAnswersFileInput.value = '';
        });
      });
    }

    if (answersDropzone) {
      const activateDropzone = (active) => {
        answersDropzone.classList.toggle('is-dragover', active);
      };
      ['dragenter', 'dragover'].forEach((eventName) => {
        answersDropzone.addEventListener(eventName, (event) => {
          event.preventDefault();
          activateDropzone(true);
        });
      });
      ['dragleave', 'dragend'].forEach((eventName) => {
        answersDropzone.addEventListener(eventName, () => {
          activateDropzone(false);
        });
      });
      answersDropzone.addEventListener('drop', (event) => {
        event.preventDefault();
        activateDropzone(false);
        const [file] = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
        withLock(async () => {
          if (!file) {
            throw new Error('未检测到拖入的 JSON 文件');
          }
          await importAnswersFile(file);
        }).catch((error) => {
          state.lastError = error.message;
          pushLog(`拖拽载入答案文件失败: ${error.message}`);
        });
      });
    }

    if (useProbedAnswersButton && importAnswersTextarea) {
      useProbedAnswersButton.addEventListener('click', () => withLock(async () => {
        if (!state.exerciseAnswersText) {
          throw new Error('当前还没有可载入的小号结果 JSON');
        }
        importAnswersTextarea.value = state.exerciseAnswersText;
        syncImportedAnswers(importAnswersTextarea.value);
        pushLog('已载入当前小号试错生成的答案 JSON');
        render();
      }).catch((error) => {
        state.lastError = error.message;
        pushLog(`载入答案 JSON 失败: ${error.message}`);
      }));
    }

    if (parseAnswersButton && importAnswersTextarea) {
      parseAnswersButton.addEventListener('click', () => withLock(async () => {
        syncImportedAnswers(importAnswersTextarea.value);
        pushLog(`答案 JSON 解析成功，共 ${state.importedAnswersList.length} 组`);
        render();
      }).catch((error) => {
        state.lastError = error.message;
        pushLog(`答案 JSON 解析失败: ${error.message}`);
        render();
      }));
    }

    if (fillPageAnswersButton && importAnswersTextarea) {
      fillPageAnswersButton.addEventListener('click', () => withLock(async () => {
        if (!state.context) {
          throw new Error('当前页面 URL 还未识别成功');
        }
        if (state.context.pageType !== 'exercise') {
          throw new Error(`当前页面类型为 ${state.context.pageType || '未知'}，仅支持在 exercise 页面回填`);
        }
        if (!state.importedAnswersList.length) {
          syncImportedAnswers(importAnswersTextarea.value);
        }
        await ensureExerciseDataLoaded(state.context);
        const currentExercise = findCurrentExerciseByContext(state.context);
        if (!currentExercise) {
          throw new Error(`未在课程练习列表中找到当前页面对应练习，当前ID=${state.context.itemId}`);
        }
        const importedEntry = findImportedAnswersForExercise(currentExercise);
        if (!importedEntry) {
          throw new Error(`answers.json 中未找到当前练习答案，leafId=${currentExercise.leafId}, leafTypeId=${currentExercise.leafTypeId}`);
        }
        state.answerFillRunning = true;
        state.answerFillStatus = `正在回填 ${currentExercise.exerciseName}`;
        render();
        const filledCount = fillAnswersToCurrentPage(currentExercise, importedEntry);
        state.answerFillRunning = false;
        state.answerFillStatus = `已回填 ${filledCount} 题，未自动提交`;
        pushLog(`当前练习答案回填完成，共 ${filledCount} 题，未自动提交`);
        render();
      }).catch((error) => {
        state.answerFillRunning = false;
        state.lastError = error.message;
        state.answerFillStatus = error.message;
        pushLog(`回填答案失败: ${error.message}`);
        render();
      }));
    }

    if (loadExercisesButton) {
      loadExercisesButton.addEventListener('click', () => withLock(async () => {
        if (!state.context) {
          throw new Error('当前页面 URL 还未识别成功');
        }
        state.exercisesLoading = true;
        render();
        const { exercises, errors } = await loadExercisesReadonly(state.context);
        state.exerciseData = exercises;
        state.exercisesLoaded = true;
        rebuildExerciseAnswersText();
        state.exercisesLoading = false;
        if (!exercises.length && errors.length) {
          reportExerciseLoadErrors(errors, '读取习题失败');
          throw new Error(`练习列表读取失败，共 ${errors.length} 项异常`);
        }
        if (errors.length) {
          reportExerciseLoadErrors(errors, `只读习题加载完成，共 ${exercises.length} 组，但有部分失败`);
        } else {
          pushLog(`只读习题加载完成，共 ${exercises.length} 组`);
        }
        render();
      }).catch((error) => {
        state.exercisesLoading = false;
        state.lastError = error.message;
        pushLog(`读取习题失败: ${error.message}`);
        render();
      }));
    }

    if (probeExercisesButton) {
      probeExercisesButton.addEventListener('click', () => withLock(async () => {
        if (!state.context) {
          throw new Error('当前页面 URL 还未识别成功');
        }
        if (!confirmSmallAccountTrial()) {
          throw new Error('已取消小号试错，请确认当前登录账号确实是小号后再操作');
        }
        const exerciseWaitMs = resolveExerciseWait();
        persistInputs();
        if (!state.exerciseData.length) {
          state.exercisesLoading = true;
          render();
          const { exercises, errors } = await loadExercisesReadonly(state.context);
          state.exerciseData = exercises;
          state.exercisesLoaded = true;
          state.exercisesLoading = false;
          rebuildExerciseAnswersText();
          if (!state.exerciseData.length && errors.length) {
            reportExerciseLoadErrors(errors, '试错前读取习题失败');
            throw new Error(`试错前读取练习失败，共 ${errors.length} 项异常`);
          }
          if (errors.length) {
            reportExerciseLoadErrors(errors, `试错前自动读取习题完成，共 ${state.exerciseData.length} 组，但有部分失败`);
          } else {
            pushLog(`试错前自动读取习题完成，共 ${state.exerciseData.length} 组`);
          }
        }
        state.exerciseTrialRunning = true;
        rebuildExerciseAnswersText();
        render();
        await probeExerciseAnswers(state.context, state.exerciseData, exerciseWaitMs);
        state.exerciseTrialRunning = false;
        rebuildExerciseAnswersText();
        if (!state.exerciseAnswersText) {
          throw new Error('小号试错结束后未生成答案 JSON');
        }
        const filename = buildAnswersFilename(state.context);
        triggerTextDownload(filename, state.exerciseAnswersText);
        pushLog(`小号试错完成，答案 JSON 已生成并自动下载: ${filename}`);
        render();
      }).catch((error) => {
        state.exercisesLoading = false;
        state.exerciseTrialRunning = false;
        state.lastError = error.message;
        pushLog(`试错拿答案失败: ${error.message}`);
        render();
      }));
    }

    if (copyAnswersButton) {
      copyAnswersButton.addEventListener('click', () => withLock(async () => {
        if (!state.exerciseAnswersText) {
          throw new Error('当前还没有可复制的答案 JSON');
        }
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          throw new Error('当前页面不支持剪贴板写入');
        }
        await navigator.clipboard.writeText(state.exerciseAnswersText);
        pushLog('答案 JSON 已复制到剪贴板');
      }).catch((error) => {
        state.lastError = error.message;
        pushLog(`复制失败: ${error.message}`);
      }));
    }

    if (clearButton) {
      clearButton.addEventListener('click', () => {
        GM_setValue(TEMPLATE_STORAGE_KEY, '');
        state.template = null;
        pushLog('已清空自动模板，请重新播放视频抓取');
        render();
      });
    }

    if (fillCurrentButton && startInput && endInput) {
      fillCurrentButton.addEventListener('click', () => {
        if (!state.context || !Number.isInteger(state.context.videoId)) {
          pushLog('当前页面不是视频页，无法填入当前视频 ID');
          return;
        }
        startInput.value = String(state.context.videoId);
        endInput.value = '';
        persistInputs();
      });
    }

    if (fillPlus5Button && startInput && endInput) {
      fillPlus5Button.addEventListener('click', () => {
        if (!state.context || !Number.isInteger(state.context.videoId)) {
          pushLog('当前页面不是视频页，无法按当前视频 ID 填充区间');
          return;
        }
        startInput.value = String(state.context.videoId);
        endInput.value = String(state.context.videoId + 5);
        persistInputs();
      });
    }

    if (clearEndButton && endInput) {
      clearEndButton.addEventListener('click', () => {
        endInput.value = '';
        persistInputs();
      });
    }

    toggleButton.addEventListener('click', () => {
      state.panelCollapsed = !state.panelCollapsed;
      render();
    });

    closeButton.addEventListener('click', () => {
      state.panelClosed = true;
      render();
    });

    dragHandle.addEventListener('pointerdown', (event) => {
      if (event.target instanceof HTMLElement && event.target.closest('button')) {
        return;
      }
      const rect = panel.getBoundingClientRect();
      state.panelPosition = state.panelPosition || { left: rect.left, top: rect.top };
      state.dragging = {
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
      };
      dragHandle.setPointerCapture(event.pointerId);
    });

    dragHandle.addEventListener('pointermove', (event) => {
      if (!state.dragging) {
        return;
      }
      state.panelPosition = clampPanelPosition(
        event.clientX - state.dragging.offsetX,
        event.clientY - state.dragging.offsetY,
      );
      panel.setAttribute('style', getPanelStyle());
    });

    const stopDragging = (event) => {
      if (!state.dragging) {
        return;
      }
      state.dragging = null;
      try {
        dragHandle.releasePointerCapture(event.pointerId);
      } catch (error) {
        // ignore
      }
    };

    dragHandle.addEventListener('pointerup', stopDragging);
    dragHandle.addEventListener('pointercancel', stopDragging);
  }

  function mount() {
    updateContextFromUrl(window.location.href, { silent: true });
    state.template = loadTemplate();
    state.importedAnswersRaw = loadImportedAnswersRaw();
    if (state.importedAnswersRaw) {
      try {
        syncImportedAnswers(state.importedAnswersRaw);
      } catch (error) {
        pushLog(`已加载答案 JSON，但解析失败: ${error.message}`);
      }
    }
    addStyles();

    const panel = document.createElement('div');
    panel.id = 'xtzx-helper-panel';
    document.body.appendChild(panel);

    if (state.context) {
      pushLog(`页面 URL 解析成功: pageType=${state.context.pageType}, itemId=${state.context.itemId}`);
    } else {
      pushLog('页面 URL 解析失败，当前可能不是 learn 页面');
    }
    if (state.template) {
      pushLog('已加载上次自动保存的 heartbeat 模板');
    } else {
      pushLog('等待自动捕获 heartbeat 参数');
    }
    render();
  }

  updateContextFromUrl(window.location.href, { silent: true });
  hookFetch();
  hookXhr();
  hookHistory();
  pushLog('已安装 fetch/XHR 监听');

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }

  window.addEventListener('resize', () => {
    ensurePanelInViewport();
    render();
  });
  window.addEventListener('popstate', handleLocationMaybeChanged);
  window.addEventListener('hashchange', handleLocationMaybeChanged);
})();
